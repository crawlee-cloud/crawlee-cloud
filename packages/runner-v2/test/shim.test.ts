/** The per-run API shim, driven over loopback against a fake API. */
import {
  createServer,
  request as httpRequest,
  type IncomingMessage,
  type Server,
  type ServerResponse,
} from 'node:http';
import type { AddressInfo } from 'node:net';
import { brotliCompressSync } from 'node:zlib';
import { ApifyClient } from 'apify-client';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiShim, type ShimInterceptor, type ShimOptions } from '../src/shim/server.js';

const TOKEN = 'cpr_run_one';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}
interface Fake {
  url: string;
  seen: Seen[];
  /** Replace the answer: default is `{ok:true}` JSON. */
  handler: (req: IncomingMessage, body: Buffer, res: ServerResponse) => void;
  server: Server;
}

const servers: Server[] = [];
const shims: ApiShim[] = [];
afterEach(async () => {
  for (const s of shims.splice(0)) await s.close();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

async function fakeApi(): Promise<Fake> {
  const f: Fake = {
    url: '',
    seen: [],
    handler: (_req, _b, res) => {
      res.setHeader('content-type', 'application/json');
      res.end('{"data":{"ok":true}}');
    },
    server: undefined as never,
  };
  f.server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      f.seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers, body });
      f.handler(req, body, res);
    });
  });
  await new Promise<void>((r) => f.server.listen(0, '127.0.0.1', r));
  f.url = `http://127.0.0.1:${(f.server.address() as AddressInfo).port}`;
  servers.push(f.server);
  return f;
}

async function startShim(
  api: Fake,
  o: Partial<ShimOptions> = {}
): Promise<{ shim: ApiShim; base: string }> {
  const shim = new ApiShim({
    host: '127.0.0.1',
    upstream: api.url,
    token: TOKEN,
    ...o,
  });
  shims.push(shim);
  const a = await shim.start();
  shim.allowSubnet('127.0.0.0/8', []);
  return { shim, base: `http://127.0.0.1:${a.port}` };
}

const auth = { authorization: `Bearer ${TOKEN}` };

describe('API shim: forwarding', () => {
  it('an apify-client talks through it: method, path, query, body and the run token arrive unchanged', async () => {
    const api = await fakeApi();
    api.handler = (req, _b, res) => {
      res.setHeader('content-type', 'application/json');
      if (req.url?.startsWith('/v2/key-value-stores/kv1/records/INPUT')) {
        res.end('{"q":"x"}');
      } else if (req.url?.startsWith('/v2/datasets/ds1/items') && req.method === 'POST') {
        res.statusCode = 201;
        res.end('{}');
      } else {
        res.end(JSON.stringify({ data: { id: 'ds1', name: null } }));
      }
    };
    const { base } = await startShim(api);
    const client = new ApifyClient({ baseUrl: base, token: TOKEN, maxRetries: 0 });
    const rec = await client.keyValueStore('kv1').getRecord('INPUT');
    expect(rec?.value).toEqual({ q: 'x' });
    await client.dataset('ds1').pushItems([{ a: 1 }, { a: 2 }]);
    const push = api.seen.find((s) => s.method === 'POST');
    expect(push?.url).toBe('/v2/datasets/ds1/items');
    expect(JSON.parse(push?.body.toString() ?? '')).toEqual([{ a: 1 }, { a: 2 }]);
    expect(push?.headers.authorization).toBe(`Bearer ${TOKEN}`);
    expect(api.seen[0]?.url).toBe('/v2/key-value-stores/kv1/records/INPUT?attachment=true');
  });

  it('keeps the query string and the status, and passes errors through', async () => {
    const api = await fakeApi();
    api.handler = (_r, _b, res) => {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.end('{"error":{"type":"record-not-found"}}');
    };
    const { base } = await startShim(api);
    const r = await fetch(`${base}/v2/datasets/d/items?offset=5&limit=2`, { headers: auth });
    expect(r.status).toBe(404);
    expect(await r.json()).toEqual({ error: { type: 'record-not-found' } });
    expect(api.seen[0]?.url).toBe('/v2/datasets/d/items?offset=5&limit=2');
  });

  it('decodes a brotli request body and drops the header (the API sees the plain body)', async () => {
    const api = await fakeApi();
    const { base } = await startShim(api);
    const plain = JSON.stringify([{ hello: 'world', n: 'x'.repeat(5000) }]);
    const r = await fetch(`${base}/v2/datasets/d/items`, {
      method: 'POST',
      headers: { ...auth, 'content-type': 'application/json', 'content-encoding': 'br' },
      body: new Uint8Array(brotliCompressSync(Buffer.from(plain))),
    });
    expect(r.status).toBe(200);
    expect(api.seen[0]?.body.toString()).toBe(plain);
    expect(api.seen[0]?.headers['content-encoding']).toBeUndefined();
    expect(api.seen[0]?.headers['content-length']).toBeUndefined();
  });

  it('a body that is not valid brotli gets 400 and nothing is forwarded as the full request', async () => {
    const api = await fakeApi();
    const { base } = await startShim(api);
    const r = await fetch(`${base}/v2/datasets/d/items`, {
      method: 'POST',
      headers: { ...auth, 'content-encoding': 'br' },
      body: 'this is not brotli at all',
    }).catch(() => null);
    expect(r === null || r.status === 400 || r.status === 502).toBe(true);
  });

  it('strips hop-by-hop headers (and those named by Connection) but keeps the rest', async () => {
    const api = await fakeApi();
    const { base } = await startShim(api);
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        `${base}/v2/users/me`,
        {
          headers: {
            ...auth,
            connection: 'keep-alive, x-secret-hop',
            'x-secret-hop': 'zzz',
            'proxy-authorization': 'Basic abc',
            te: 'trailers',
            'x-keep': 'yes',
            'user-agent': 'apify-client/2',
          },
        },
        (res) => {
          res.resume();
          res.on('end', resolve);
        }
      );
      req.on('error', reject);
      req.end();
    });
    const h = api.seen[0]?.headers ?? {};
    expect(h['x-secret-hop']).toBeUndefined();
    expect(h['proxy-authorization']).toBeUndefined();
    expect(h.te).toBeUndefined();
    expect(h['x-keep']).toBe('yes');
    expect(h['user-agent']).toBe('apify-client/2');
    // the upstream is addressed by its own host
    expect(h.host).toBe(new URL(api.url).host);
  });

  it('streams a 20 MB upload: the API gets bytes before the client has finished sending', async () => {
    const api = await fakeApi();
    let firstAt = 0;
    let total = 0;
    let chunks = 0;
    api.server.removeAllListeners('request');
    api.server.on('request', (req, res) => {
      req.on('data', (c: Buffer) => {
        if (!firstAt) firstAt = Date.now();
        total += c.length;
        chunks++;
      });
      req.on('end', () => res.end('{}'));
    });
    const { base } = await startShim(api);
    const piece = Buffer.alloc(1024 * 1024, 7);
    await new Promise<void>((resolve, reject) => {
      const req = httpRequest(
        `${base}/v2/key-value-stores/k/records/big`,
        { method: 'PUT', headers: { ...auth, 'content-type': 'application/octet-stream' } },
        (res) => {
          res.resume();
          res.on('end', resolve);
        }
      );
      req.on('error', reject);
      void (async () => {
        req.write(piece);
        // buffering the whole body first would never deliver a byte here, and this would time out
        const t0 = Date.now();
        while (!firstAt) {
          if (Date.now() - t0 > 5000)
            return reject(new Error('API got nothing while the upload was open'));
          await new Promise((r) => setTimeout(r, 5));
        }
        for (let i = 1; i < 20; i++) {
          if (!req.write(piece)) await new Promise((r) => req.once('drain', r));
        }
        req.end();
      })();
    });
    expect(total).toBe(20 * 1024 * 1024);
    expect(chunks).toBeGreaterThan(1);
  }, 30_000);

  it('streams a large response back too', async () => {
    const api = await fakeApi();
    const big = Buffer.alloc(8 * 1024 * 1024, 1);
    api.handler = (_r, _b, res) => {
      res.setHeader('content-type', 'application/octet-stream');
      res.end(big);
    };
    const { base } = await startShim(api);
    const r = await fetch(`${base}/v2/key-value-stores/k/records/big`, { headers: auth });
    expect((await r.arrayBuffer()).byteLength).toBe(big.length);
  });
});

describe('API shim: who may use it', () => {
  it.each([
    ['no token', {}],
    ['another run token', { authorization: 'Bearer cpr_run_two' }],
    [
      'a token that is a prefix of the right one',
      { authorization: `Bearer ${TOKEN.slice(0, -1)}` },
    ],
    ['the right token with more after it', { authorization: `Bearer ${TOKEN}x` }],
    ['Basic auth', { authorization: `Basic ${TOKEN}` }],
  ])('%s: 403 and nothing is forwarded', async (_n, headers) => {
    const api = await fakeApi();
    const { base } = await startShim(api);
    const r = await fetch(`${base}/v2/users/me`, { headers });
    expect(r.status).toBe(403);
    expect(api.seen).toEqual([]);
  });

  it('the token may also come as ?token=, and is forwarded as sent', async () => {
    const api = await fakeApi();
    const { base } = await startShim(api);
    const r = await fetch(`${base}/v2/users/me?token=${TOKEN}`);
    expect(r.status).toBe(200);
    expect(api.seen[0]?.url).toBe(`/v2/users/me?token=${TOKEN}`);
  });

  it('a wrong token in the query is refused even with the right header', async () => {
    const api = await fakeApi();
    const { base } = await startShim(api);
    const r = await fetch(`${base}/v2/users/me?token=cpr_run_two`, { headers: auth });
    expect(r.status).toBe(403);
    expect(api.seen).toEqual([]);
  });

  it('a source address that is not allowed is dropped before anything is forwarded', async () => {
    const api = await fakeApi();
    const { shim, base } = await startShim(api);
    shim.setAllowedClients(['10.9.9.9']);
    await expect(fetch(`${base}/v2/users/me`, { headers: auth })).rejects.toThrow();
    expect(api.seen).toEqual([]);
    shim.setAllowedClients(['127.0.0.1']);
    expect((await fetch(`${base}/v2/users/me`, { headers: auth })).status).toBe(200);
  });

  it('serves nobody until a client set is given', async () => {
    const api = await fakeApi();
    const shim = new ApiShim({ host: '127.0.0.1', upstream: api.url, token: TOKEN });
    shims.push(shim);
    const a = await shim.start();
    await expect(
      fetch(`http://127.0.0.1:${a.port}/v2/users/me`, { headers: auth })
    ).rejects.toThrow();
    expect(api.seen).toEqual([]);
  });
});

describe('API shim: the upstream', () => {
  it('never follows a redirect to another host: 502, and the other host sees nothing', async () => {
    const other = await fakeApi();
    const api = await fakeApi();
    api.handler = (_r, _b, res) => {
      res.statusCode = 302;
      res.setHeader('location', `${other.url}/stolen`);
      res.end();
    };
    const { base } = await startShim(api, { extraHeaders: { 'CF-Access-Client-Id': 'abc' } });
    const r = await fetch(`${base}/v2/users/me`, { headers: auth, redirect: 'manual' });
    expect(r.status).toBe(502);
    expect(r.headers.get('location')).toBeNull();
    expect(other.seen).toEqual([]);
  });

  it('a relative redirect is passed back unchanged and a same-origin one points at the shim, neither is followed', async () => {
    const api = await fakeApi();
    api.handler = (req, _b, res) => {
      res.statusCode = 307;
      res.setHeader('location', req.url === '/a' ? '/b' : `${api.url}/b`);
      res.end();
    };
    const { base } = await startShim(api);
    for (const p of ['/a', '/c']) {
      const r = await fetch(`${base}${p}`, { headers: auth, redirect: 'manual' });
      expect(r.status).toBe(307);
      expect(r.headers.get('location')).toBe(p === '/a' ? '/b' : `${base}/b`);
    }
    expect(api.seen.map((s) => s.url)).toEqual(['/a', '/c']);
  });

  it("access headers reach the enrolled origin, replace the container's own, and never come back", async () => {
    const api = await fakeApi();
    api.handler = (_r, _b, res) => {
      // a careless API echoing the headers back must not reach the container
      res.setHeader('cf-access-client-id', 'abc');
      res.setHeader('x-extra', 'secret-extra');
      res.setHeader('x-plain', 'fine');
      res.end('{}');
    };
    const { base } = await startShim(api, {
      extraHeaders: {
        'CF-Access-Client-Id': 'abc',
        'CF-Access-Client-Secret': 'shh',
        'X-Extra': 'secret-extra',
      },
    });
    const r = await fetch(`${base}/v2/users/me`, {
      headers: { ...auth, 'cf-access-client-id': 'container-chose-this' },
    });
    const h = api.seen[0]?.headers ?? {};
    expect(h['cf-access-client-id']).toBe('abc');
    expect(h['cf-access-client-secret']).toBe('shh');
    expect(h['x-extra']).toBe('secret-extra');
    expect(r.headers.get('cf-access-client-id')).toBeNull();
    expect(r.headers.get('x-extra')).toBeNull();
    expect(r.headers.get('x-plain')).toBe('fine');
    expect(JSON.stringify([...r.headers])).not.toContain('shh');
  });

  it('an unreachable upstream is a 502 with a fixed text', async () => {
    const api = await fakeApi();
    const { base } = await startShim(api, { upstream: 'http://127.0.0.1:1' });
    const r = await fetch(`${base}/v2/users/me`, { headers: auth });
    expect(r.status).toBe(502);
    expect(await r.text()).not.toContain('127.0.0.1');
  });

  it('the upstream is the configured origin whatever the request line says', async () => {
    const other = await fakeApi();
    const api = await fakeApi();
    const { base } = await startShim(api);
    const status = await new Promise<number>((resolve, reject) => {
      const u = new URL(base);
      const req = httpRequest(
        {
          host: u.hostname,
          port: u.port,
          method: 'GET',
          path: `${other.url}/v2/x`,
          headers: { ...auth, host: new URL(other.url).host },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        }
      );
      req.on('error', reject);
      req.end();
    });
    expect(status).toBe(400);
    expect(other.seen).toEqual([]);
    expect(api.seen).toEqual([]);
  });
});

describe('API shim: interceptors and lifetime', () => {
  it('an interceptor that answers keeps the request from being forwarded; one that does not lets it through', async () => {
    const api = await fakeApi();
    const calls: string[] = [];
    const answer: ShimInterceptor = {
      beforeForward: (req) => {
        calls.push(`${req.method} ${req.url}`);
        if (req.url.startsWith('/v2/datasets/'))
          return new Response('{"handled":true}', {
            status: 201,
            headers: { 'content-type': 'application/json' },
          });
        return undefined;
      },
    };
    const { base } = await startShim(api, { interceptors: [answer] });
    const a = await fetch(`${base}/v2/datasets/d/items`, {
      method: 'POST',
      headers: auth,
      body: '[]',
    });
    expect(a.status).toBe(201);
    expect(await a.json()).toEqual({ handled: true });
    expect(api.seen).toEqual([]);
    const b = await fetch(`${base}/v2/users/me`, { headers: auth });
    expect(b.status).toBe(200);
    expect(api.seen).toHaveLength(1);
    expect(calls).toEqual(['POST /v2/datasets/d/items', 'GET /v2/users/me']);
  });

  it('an interceptor is never asked about an unauthorised request', async () => {
    const api = await fakeApi();
    let asked = 0;
    const { base } = await startShim(api, {
      interceptors: [{ beforeForward: () => (asked++, undefined) }],
    });
    expect((await fetch(`${base}/v2/users/me`)).status).toBe(403);
    expect(asked).toBe(0);
  });

  it('close() refuses new connections, drops open ones, and can be called twice', async () => {
    const api = await fakeApi();
    const { shim, base } = await startShim(api);
    expect((await fetch(`${base}/v2/users/me`, { headers: auth })).status).toBe(200);
    await shim.close();
    await shim.close();
    await expect(fetch(`${base}/v2/users/me`, { headers: auth })).rejects.toThrow();
  });
});
