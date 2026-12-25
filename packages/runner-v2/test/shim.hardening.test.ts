/** The shim's request framing, isolation and limits, over loopback against a fake API. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import net, { type AddressInfo } from 'node:net';
import { brotliCompressSync } from 'node:zlib';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiShim, type ShimOptions } from '../src/shim/server.js';

interface Seen {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
  port: number;
}
const servers: Server[] = [];
const shims: ApiShim[] = [];
const socks: net.Socket[] = [];
afterEach(async () => {
  for (const s of socks.splice(0)) s.destroy();
  for (const s of shims.splice(0)) await s.close();
  for (const s of servers.splice(0)) {
    s.closeAllConnections();
    await new Promise((r) => s.close(r));
  }
});

interface Api {
  url: string;
  seen: Seen[];
  hang: boolean;
  aborted: number;
  /** Body bytes received, finished or not. */
  bytes: number;
  setCookie: boolean;
  location?: string;
}
async function api(): Promise<Api> {
  const a: Api = { url: '', seen: [], hang: false, aborted: 0, bytes: 0, setCookie: true };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('aborted', () => a.aborted++);
    req.on('data', (c: Buffer) => {
      a.bytes += c.length;
      chunks.push(c);
    });
    req.on('end', () => {
      a.seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
        port: req.socket.remotePort ?? 0,
      });
      if (a.hang) return;
      if (a.setCookie) {
        res.setHeader('set-cookie', ['CF_Authorization=jwt.secret; Path=/', 'CF_AppSession=s1']);
      }
      if (a.location) {
        res.statusCode = 302;
        res.setHeader('location', a.location);
        return void res.end();
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ respFor: req.url }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  a.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  servers.push(server);
  return a;
}

async function shim(a: Api, o: Partial<ShimOptions> = {}, _id = 'T') {
  const s = new ApiShim({ host: '127.0.0.1', upstream: a.url, ...o });
  shims.push(s);
  const addr = await s.start();
  s.allowSubnet('127.0.0.0/8', []);
  return { s, port: addr.port, base: `http://127.0.0.1:${addr.port}` };
}

function raw(port: number, data: string, waitMs = 600): Promise<string> {
  return new Promise((resolve) => {
    const c = net.connect(port, '127.0.0.1');
    socks.push(c);
    let out = '';
    c.on('data', (d: Buffer) => (out += d.toString()));
    c.on('error', () => undefined);
    c.write(data);
    setTimeout(() => {
      c.destroy();
      resolve(out);
    }, waitMs);
  });
}
const status = (r: string) => Number(/^HTTP\/1\.1 (\d{3})/.exec(r)?.[1] ?? 0);
const smug = 'GET /v2/smuggled?token=T HTTP/1.1\r\nHost: x\r\nX-Smuggled: 1\r\n\r\n';
const chunked = `${smug.length.toString(16)}\r\n${smug}\r\n0\r\n\r\n`;

describe('shim: request framing', () => {
  it('a GET with a chunked body is refused 400 and nothing is forwarded', async () => {
    const a = await api();
    const { port } = await shim(a);
    const r = await raw(
      port,
      `GET /v2/a?token=T HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`
    );
    expect(status(r)).toBe(400);
    expect(a.seen).toEqual([]);
  });

  it('a DELETE with a body and `Connection: content-length` is refused 400', async () => {
    const a = await api();
    const { port } = await shim(a);
    const r = await raw(
      port,
      `DELETE /v2/a?token=T HTTP/1.1\r\nHost: x\r\nConnection: content-length\r\nContent-Length: ${smug.length}\r\n\r\n${smug}`
    );
    expect(status(r)).toBe(400);
    expect(a.seen).toEqual([]);
  });

  it.each(['HEAD', 'OPTIONS', 'TRACE'])('%s with a body is refused 400', async (m) => {
    const a = await api();
    const { port } = await shim(a);
    const r = await raw(
      port,
      `${m} /v2/a?token=T HTTP/1.1\r\nHost: x\r\nContent-Length: 4\r\n\r\nabcd`
    );
    expect(status(r)).toBe(400);
    expect(a.seen).toEqual([]);
  });

  it('a POST with a chunked body that holds a request arrives as one request with that exact body', async () => {
    const a = await api();
    const { port } = await shim(a);
    const r = await raw(
      port,
      `POST /v2/a?token=T HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${chunked}`
    );
    expect(status(r)).toBe(200);
    expect(a.seen).toHaveLength(1);
    expect(a.seen[0]?.body.toString()).toBe(smug);
    expect(a.seen[0]?.headers['x-smuggled']).toBeUndefined();
  });

  it('Connection tokens cannot remove content-length, authorization, host or transfer-encoding', async () => {
    const a = await api();
    const { port } = await shim(a);
    const r = await raw(
      port,
      `POST /v2/a HTTP/1.1\r\nHost: x\r\nAuthorization: Bearer T\r\nConnection: content-length, authorization, host, transfer-encoding\r\nContent-Length: 5\r\n\r\nhello`
    );
    expect(status(r)).toBe(200);
    expect(a.seen).toHaveLength(1);
    const h = a.seen[0]?.headers;
    expect(a.seen[0]?.body.toString()).toBe('hello');
    expect(h?.['content-length']).toBe('5');
    expect(h?.authorization).toBe('Bearer T');
  });

  it('a decoded brotli body is sent chunked, never unframed', async () => {
    const a = await api();
    const { port } = await shim(a);
    const body = brotliCompressSync(Buffer.from('plain text'));
    const head = `POST /v2/a?token=T HTTP/1.1\r\nHost: x\r\nContent-Encoding: br\r\nContent-Length: ${body.length}\r\n\r\n`;
    const c = net.connect(port, '127.0.0.1');
    socks.push(c);
    c.write(Buffer.concat([Buffer.from(head), body]));
    await new Promise((r) => setTimeout(r, 300));
    expect(a.seen).toHaveLength(1);
    expect(a.seen[0]?.body.toString()).toBe('plain text');
    expect(a.seen[0]?.headers['transfer-encoding']).toBe('chunked');
    expect(a.seen[0]?.headers['content-length']).toBeUndefined();
  });
});

describe('shim: runs share nothing upstream', () => {
  it('two shims on one upstream never share an upstream connection', async () => {
    const a = await api();
    const A = await shim(a, {}, 'TA');
    const B = await shim(a, {}, 'TB');
    for (let i = 0; i < 3; i++) {
      await fetch(`${A.base}/v2/a${i}?token=TA`).then((r) => r.text());
      await fetch(`${B.base}/v2/b${i}?token=TB`).then((r) => r.text());
    }
    const portsA = new Set(a.seen.filter((s) => s.url.startsWith('/v2/a')).map((s) => s.port));
    const portsB = new Set(a.seen.filter((s) => s.url.startsWith('/v2/b')).map((s) => s.port));
    expect(portsA.size).toBeGreaterThan(0);
    expect(portsB.size).toBeGreaterThan(0);
    for (const p of portsA) expect(portsB.has(p)).toBe(false);
  });

  it('B never receives a response meant for A after A tries to smuggle', async () => {
    const a = await api();
    const A = await shim(a, {}, 'TA');
    const B = await shim(a, {}, 'TB');
    await raw(
      A.port,
      `POST /v2/a?token=TA HTTP/1.1\r\nHost: x\r\nTransfer-Encoding: chunked\r\n\r\n${chunked.replace('T HTTP', 'TA HTTP')}`
    );
    const r = await fetch(`${B.base}/v2/b?token=TB`);
    expect(await r.json()).toEqual({ respFor: '/v2/b?token=TB' });
  });
});

describe('shim: cookies', () => {
  it('set-cookie never reaches the container and its cookie never reaches the API', async () => {
    const a = await api();
    const { base } = await shim(a);
    const r = await fetch(`${base}/v2/a?token=T`, {
      headers: { cookie: 'mine=1', 'set-cookie': 'x=y' },
    });
    await r.text();
    expect(r.headers.get('set-cookie')).toBeNull();
    expect(a.seen[0]?.headers.cookie).toBeUndefined();
  });
});

describe('shim: limits', () => {
  it('the 65th connection is closed', async () => {
    const a = await api();
    const { port } = await shim(a);
    const open: net.Socket[] = [];
    for (let i = 0; i < 64; i++) {
      const c = net.connect(port, '127.0.0.1');
      c.on('error', () => undefined);
      socks.push(c);
      open.push(c);
    }
    await new Promise((r) => setTimeout(r, 200));
    const extra = net.connect(port, '127.0.0.1');
    socks.push(extra);
    extra.on('error', () => undefined);
    const closed = await new Promise<boolean>((res) => {
      extra.on('close', () => res(true));
      setTimeout(() => res(false), 500);
    });
    expect(closed).toBe(true);
    expect(open.every((c) => !c.destroyed)).toBe(true);
  });

  it('the 33rd in-flight request gets 503', async () => {
    const a = await api();
    a.hang = true;
    const { base } = await shim(a);
    const ctl = new AbortController();
    const first = Array.from({ length: 32 }, (_, i) =>
      fetch(`${base}/v2/h${i}?token=T`, { signal: ctl.signal }).catch(() => undefined)
    );
    await new Promise((r) => setTimeout(r, 300));
    const r = await fetch(`${base}/v2/over?token=T`);
    expect(r.status).toBe(503);
    ctl.abort();
    await Promise.all(first);
  });

  it('a body that trickles is cut after the idle timeout', async () => {
    const a = await api();
    const { port } = await shim(a, { bodyIdleMs: 200 });
    const c = net.connect(port, '127.0.0.1');
    socks.push(c);
    let out = '';
    c.on('data', (d: Buffer) => (out += d.toString()));
    c.on('error', () => undefined);
    c.write('POST /v2/a?token=T HTTP/1.1\r\nHost: x\r\nContent-Length: 100\r\n\r\nabc');
    const closed = await new Promise<boolean>((res) => {
      c.on('close', () => res(true));
      setTimeout(() => res(false), 1500);
    });
    expect(closed).toBe(true);
    expect(a.seen).toEqual([]);
    expect(status(out)).toBe(408);
  });

  it('decoded brotli bytes are capped: 413 and the upstream request is aborted', async () => {
    const a = await api();
    const { base } = await shim(a, { maxDecodedBytes: 1 << 20 });
    const bomb = brotliCompressSync(Buffer.alloc(8 << 20));
    const r = await fetch(`${base}/v2/a?token=T`, {
      method: 'POST',
      body: bomb,
      headers: { 'content-encoding': 'br' },
    });
    expect(r.status).toBe(413);
    await new Promise((x) => setTimeout(x, 200));
    expect(a.seen.every((s) => s.body.length <= (1 << 20) + 65536)).toBe(true);
    expect(a.seen).toEqual([]);
  });
});

describe('shim: a cap hit while the body still streams', () => {
  it('answers 413 to a client that keeps sending, and never calls the API', async () => {
    const a = await api();
    const { port } = await shim(a, { maxDecodedBytes: 1 << 20 });
    const bomb = brotliCompressSync(Buffer.alloc(8 << 20));
    for (let round = 0; round < 3; round++) {
      const c = net.connect(port, '127.0.0.1');
      socks.push(c);
      let out = '';
      c.on('data', (d: Buffer) => (out += d.toString()));
      c.on('error', () => undefined);
      c.write(
        'POST /v2/a?token=T HTTP/1.1\r\nHost: x\r\nContent-Encoding: br\r\nTransfer-Encoding: chunked\r\n\r\n'
      );
      c.write(`${bomb.length.toString(16)}\r\n`);
      c.write(bomb);
      c.write('\r\n');
      // the body never ends: more chunks keep coming
      const iv = setInterval(() => {
        if (!c.destroyed) c.write(`10000\r\n${'x'.repeat(65536)}\r\n`);
      }, 2);
      await new Promise((r) => setTimeout(r, 600));
      clearInterval(iv);
      c.destroy();
      expect(status(out), `round ${round}`).toBe(413);
    }
    expect(a.seen).toEqual([]);
    // the upstream request is never fed past the cap (and a request that was opened is aborted, not finished)
    expect(a.bytes).toBeLessThanOrEqual(3 * ((1 << 20) + 65536));
  });

  it('a body that already arrived complete: 413 with Connection: close, no keep-alive socket left to cut later', async () => {
    const a = await api();
    const { port } = await shim(a, { maxDecodedBytes: 1 << 20 });
    const bomb = brotliCompressSync(Buffer.alloc(8 << 20));
    const c = net.connect(port, '127.0.0.1');
    socks.push(c);
    let out = '';
    const t0 = Date.now();
    let closedAt = 0;
    c.on('data', (d: Buffer) => (out += d.toString()));
    c.on('error', () => undefined);
    c.on('close', () => (closedAt = Date.now() - t0));
    c.write(
      `POST /v2/a?token=T HTTP/1.1\r\nHost: x\r\nContent-Encoding: br\r\nContent-Length: ${bomb.length}\r\n\r\n`
    );
    c.write(bomb);
    await new Promise((r) => setTimeout(r, 2500));
    expect(status(out)).toBe(413);
    expect(out.toLowerCase()).toContain('connection: close');
    expect(closedAt).toBeGreaterThan(0);
    expect(closedAt).toBeLessThan(2_000);
    expect(a.seen).toEqual([]);
  });

  it('cuts the connection when the drain window ends, even if the client keeps streaming', async () => {
    const a = await api();
    const { port } = await shim(a, { maxDecodedBytes: 1 << 20 });
    const bomb = brotliCompressSync(Buffer.alloc(8 << 20));
    const c = net.connect(port, '127.0.0.1');
    socks.push(c);
    let out = '';
    let at413 = 0;
    let closedAt = 0;
    let sent = 0;
    c.on('data', (d: Buffer) => {
      out += d.toString();
      if (!at413 && status(out) === 413) at413 = Date.now();
    });
    c.on('error', () => (closedAt ||= Date.now()));
    c.on('close', () => (closedAt ||= Date.now()));
    c.write(
      'POST /v2/a?token=T HTTP/1.1\r\nHost: x\r\nContent-Encoding: br\r\nTransfer-Encoding: chunked\r\n\r\n'
    );
    c.write(`${bomb.length.toString(16)}\r\n`);
    c.write(bomb);
    c.write('\r\n');
    const iv = setInterval(() => {
      if (c.destroyed) return;
      sent += 65536;
      c.write(`10000\r\n${'x'.repeat(65536)}\r\n`);
    }, 2);
    await new Promise((r) => setTimeout(r, 2200));
    clearInterval(iv);
    expect(at413).toBeGreaterThan(0);
    expect(closedAt).toBeGreaterThan(0);
    expect(closedAt - at413).toBeLessThan(300 + 500);
    expect(a.bytes).toBeLessThanOrEqual((1 << 20) + 65536);
    expect(sent).toBeGreaterThan(0);
  });
});

describe('shim: lifecycle', () => {
  it('close() while start() is pending leaves no listener', async () => {
    const a = await api();
    const s = new ApiShim({ host: '127.0.0.1', upstream: a.url });
    shims.push(s);
    const started = s.start();
    const closed = s.close();
    await started.catch(() => undefined);
    await closed;
    const port = s.address?.port ?? 0;
    expect(port).toBeGreaterThan(0);
    const refused = await new Promise<boolean>((res) => {
      const c = net.connect(port, '127.0.0.1');
      c.on('connect', () => {
        c.destroy();
        res(false);
      });
      c.on('error', () => res(true));
    });
    expect(refused).toBe(true);
  });
});

describe('shim: request target', () => {
  it.each([
    ['a fragment', '/v2/a?token=T#&token=OTHER'],
    ['a backslash', '/\\evil.example/v2?token=T'],
    ['a control character', '/v2/a\u0001?token=T'],
  ])('%s is refused 400 before authorising', async (_n, target) => {
    const a = await api();
    const { port } = await shim(a);
    const r = await raw(port, `GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
    expect(status(r)).toBe(400);
    expect(a.seen).toEqual([]);
  });

  it('the normalised path is what is forwarded and what an interceptor sees', async () => {
    const a = await api();
    const urls: string[] = [];
    const { base } = await shim(a, {
      interceptors: [
        {
          beforeForward: (q) => {
            urls.push(q.url);
            return undefined;
          },
        },
      ],
    });
    const r = await raw(
      Number(new URL(base).port),
      'GET /v2/x/../b?token=T HTTP/1.1\r\nHost: x\r\n\r\n'
    );
    expect(status(r)).toBe(200);
    expect(a.seen[0]?.url).toBe('/v2/b?token=T');
    expect(urls).toEqual(['/v2/b?token=T']);
  });
});

describe('shim: redirects', () => {
  it('a same-origin absolute Location is rewritten to the shim', async () => {
    const a = await api();
    const { base } = await shim(a);
    a.location = `${a.url}/v2/next?x=1`;
    const r = await fetch(`${base}/v2/a?token=T`, { redirect: 'manual' });
    expect(r.status).toBe(302);
    expect(r.headers.get('location')).toBe(`${base}/v2/next?x=1`);
  });

  it('a relative Location is passed as it is', async () => {
    const a = await api();
    const { base } = await shim(a);
    a.location = '/v2/next';
    const r = await fetch(`${base}/v2/a?token=T`, { redirect: 'manual' });
    expect(r.headers.get('location')).toBe('/v2/next');
  });
});

describe('shim: fix round', () => {
  // I2: whatever the decompress stage fails with is the container's error, not the API's
  it('a truncated brotli body is 400 and is not counted as an upstream failure', async () => {
    const a = await api();
    const { s, port } = await shim(a);
    const whole = brotliCompressSync(Buffer.alloc(1 << 20, 'abcdefgh'));
    const body = whole.subarray(0, Math.floor(whole.length / 2));
    const head = `POST /v2/a HTTP/1.1\r\nHost: x\r\nContent-Encoding: br\r\nContent-Length: ${body.length}\r\n\r\n`;
    const out = await raw(port, Buffer.concat([Buffer.from(head), body]) as unknown as string, 400);
    expect(status(out)).toBe(400);
    expect(out).toContain('bad_request');
    expect(s.stats.failed).toBe(0);
  });

  // I4: a body held back by a slow upstream is not a stalled container
  it('a slow-reading upstream does not trip the body idle timer while the container is still sending', async () => {
    const got: number[] = [];
    const server = createServer((req, res) => {
      // reads nothing for longer than the idle timer, then everything
      setTimeout(() => {
        let n = 0;
        req.on('data', (c: Buffer) => (n += c.length));
        req.on('end', () => {
          got.push(n);
          res.end('ok');
        });
      }, 700);
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    servers.push(server);
    const a = await api();
    a.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const { port } = await shim(a, { bodyIdleMs: 300 });
    const total = 48 << 20;
    const out = await new Promise<string>((resolve) => {
      const c = net.connect(port, '127.0.0.1');
      socks.push(c);
      let o = '';
      c.on('data', (d: Buffer) => {
        o += d.toString();
        if (/\r\n\r\n(ok)?$/.test(o) && status(o) === 408) resolve(o);
        if (o.endsWith('ok')) resolve(o);
      });
      c.on('error', () => resolve(o));
      c.on('close', () => resolve(o));
      c.write(`POST /v2/a HTTP/1.1\r\nHost: x\r\nContent-Length: ${total}\r\n\r\n`);
      const chunk = Buffer.alloc(1 << 20, 1);
      let sent = 0;
      const pump = () => {
        while (sent < total) {
          sent += chunk.length;
          if (!c.write(chunk)) return void c.once('drain', pump);
        }
      };
      pump();
    });
    expect(status(out)).toBe(200);
    expect(got).toEqual([total]);
  }, 20_000);

  // M-1: the container's own request stream failing is the container's problem
  it('a container that drops its connection mid-body is not an API failure and gets no 502 attempt', async () => {
    const a = await api();
    const { s, port } = await shim(a);
    const answers: string[] = [];
    await new Promise<void>((resolve) => {
      const c = net.connect(port, '127.0.0.1');
      socks.push(c);
      c.on('data', (d: Buffer) => answers.push(d.toString()));
      c.on('close', () => resolve());
      c.write('POST /v2/a HTTP/1.1\r\nHost: x\r\nContent-Length: 1000\r\n\r\nabc');
      setTimeout(() => c.destroy(), 50);
    });
    await new Promise((r) => setTimeout(r, 200));
    expect(s.stats.failed).toBe(0);
    expect(answers.join('')).not.toContain('502');
    expect(a.seen).toEqual([]);
  });

  // M-2: only the API's own prefix is forwarded
  it('forwards paths under /v2/ and answers 404 not_found to every other path, without asking the API', async () => {
    const a = await api();
    const { port } = await shim(a);
    for (const target of [
      '/',
      '/v2',
      '/admin',
      '/cdn-cgi/access/logout',
      '/v2/../admin',
      '/V2/a',
      '/v3/a',
      '/%2e%2e/x',
    ]) {
      const out = await raw(port, `GET ${target} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(status(out), target).toBe(404);
      expect(out, target).toContain('not_found');
    }
    expect(a.seen).toEqual([]);
    const ok = await raw(port, 'GET /v2/acts?x=1 HTTP/1.1\r\nHost: x\r\n\r\n');
    expect(status(ok)).toBe(200);
    expect(a.seen.map((x) => x.url)).toEqual(['/v2/acts?x=1']);
  });

  // M-3: nothing that names the container's side of a proxy or an edge is passed on
  it('strips forwarding and Cf-* request headers from the container; the runner adds its own', async () => {
    const a = await api();
    const { port } = await shim(a, {
      extraHeaders: {
        'CF-Access-Client-Id': 'runner-id',
        'CF-Access-Client-Secret': 'runner-secret',
      },
    });
    const out = await raw(
      port,
      [
        'GET /v2/a HTTP/1.1',
        'Host: x',
        'X-Forwarded-For: 1.2.3.4',
        'Forwarded: for=1.2.3.4',
        'X-Real-IP: 1.2.3.4',
        'True-Client-IP: 1.2.3.4',
        'X-Original-URL: /admin',
        'X-Rewrite-URL: /admin',
        'X-Client-IP: 1.2.3.4',
        'X-Cluster-Client-IP: 1.2.3.4',
        'Via: 1.1 proxy',
        'X-Forwarded-Host: evil.example',
        'X-Forwarded-Proto: https',
        'CF-Connecting-IP: 1.2.3.4',
        'Cf-Ray: abc',
        'cf-access-jwt-assertion: forged',
        'CF-Access-Client-Id: container-id',
        'User-Agent: actor/1',
        'X-Custom: kept',
        '',
        '',
      ].join('\r\n')
    );
    expect(status(out)).toBe(200);
    const h = a.seen[0].headers;
    for (const name of [
      'x-forwarded-for',
      'forwarded',
      'x-real-ip',
      'x-forwarded-host',
      'x-forwarded-proto',
      'cf-connecting-ip',
      'cf-ray',
      'cf-access-jwt-assertion',
      'true-client-ip',
      'x-original-url',
      'x-rewrite-url',
      'x-client-ip',
      'x-cluster-client-ip',
    ])
      expect(h[name], name).toBeUndefined();
    expect(h['cf-access-client-id']).toBe('runner-id');
    expect(h['cf-access-client-secret']).toBe('runner-secret');
    expect(h['user-agent']).toBe('actor/1');
    expect(h['x-custom']).toBe('kept');
    expect(h['via']).toBe('1.1 proxy');
  });

  it('refuses an encoded path separator before forwarding', async () => {
    const a = await api();
    const { port } = await shim(a);
    for (const t of ['/v2/..%2fadmin', '/v2/a%5C..%5Cb', '/v2/%2F', '/v2/x%5c']) {
      const out = await raw(port, `GET ${t} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(status(out), t).toBe(400);
      expect(out).toContain('bad_request');
    }
    expect(a.seen).toEqual([]);
    const ok = await raw(
      port,
      'GET /v2/key-value-stores/x/records/a%20b HTTP/1.1\r\nHost: x\r\n\r\n'
    );
    expect(status(ok)).toBe(200);
    expect(a.seen.map((x) => x.url)).toEqual(['/v2/key-value-stores/x/records/a%20b']);
  });

  it('forwards an encoded separator inside a record key exactly as received', async () => {
    const a = await api();
    const { port } = await shim(a);
    const g = await raw(
      port,
      'GET /v2/key-value-stores/s/records/a%2Fb?token=T HTTP/1.1\r\nHost: x\r\n\r\n'
    );
    expect(status(g)).toBe(200);
    const p = await raw(
      port,
      'PUT /v2/key-value-stores/s/records/a%5Cb%2fc HTTP/1.1\r\nHost: x\r\nContent-Length: 2\r\n\r\nhi'
    );
    expect(status(p)).toBe(200);
    expect(a.seen.map((x) => `${x.method} ${x.url}`)).toEqual([
      'GET /v2/key-value-stores/s/records/a%2Fb?token=T',
      'PUT /v2/key-value-stores/s/records/a%5Cb%2fc',
    ]);
  });

  it('a record path with an encoded key is judged on its resolved path and forwarded from it', async () => {
    const a = await api();
    const { port } = await shim(a);
    for (const t of [
      '/v2/key-value-stores/../records/a%2Fb',
      '/%2E%2E/records/a%2Fb',
      '/./records/a%2Fb',
      '/v2/key-value-stores/%2e%2e/records/a%2Fb',
      '/v2/actor-runs/../key-value-store/records/a%2Fb',
    ]) {
      const out = await raw(port, `GET ${t} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect([400, 404], t).toContain(status(out));
    }
    expect(a.seen).toEqual([]);
    const ok = await raw(
      port,
      'GET /v2/key-value-stores/s/records/a%2Fb%22x HTTP/1.1\r\nHost: x\r\n\r\n'
    );
    expect(status(ok)).toBe(200);
    const ok2 = await raw(
      port,
      'GET /v2/key-value-stores/s/records/a%2Fb"x HTTP/1.1\r\nHost: x\r\n\r\n'
    );
    expect(status(ok2)).toBe(200);
    expect(a.seen.map((x) => x.url)).toEqual([
      '/v2/key-value-stores/s/records/a%2Fb%22x',
      '/v2/key-value-stores/s/records/a%2Fb%22x',
    ]);
  });

  it('the run-scoped record path takes an encoded key too, with the same refusals', async () => {
    const a = await api();
    const { port } = await shim(a);
    const base = '/v2/actor-runs/r1/key-value-store/records';
    for (const t of [
      `${base}/%2E%2E`,
      `${base}/a%00b`,
      `${base}/%2F..%2F`,
      `${base}/a%2Fb/extra`,
      '/v2/actor-runs/r%2F1/key-value-store/records/a',
      '/v2/actor-runs/r1/other/records/a%2Fb',
    ]) {
      const out = await raw(port, `GET ${t} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(status(out), t).toBe(400);
    }
    expect(a.seen).toEqual([]);
    const g = await raw(port, `GET ${base}/a%2Fb?token=T HTTP/1.1\r\nHost: x\r\n\r\n`);
    expect(status(g)).toBe(200);
    expect(a.seen.map((x) => x.url)).toEqual([`${base}/a%2Fb?token=T`]);
  });

  it('still refuses encoded separators outside the key, and dot or NUL keys', async () => {
    const a = await api();
    const { port } = await shim(a);
    for (const t of [
      '/v2/key-value-stores/s/records/%2E%2E',
      '/v2/key-value-stores/s/records/%2e',
      '/v2/key-value-stores/s/records/a%00b',
      '/v2/key-value-stores/s/records/%2F..%2F',
      '/v2/key-value-stores/s/records/a%2Fb/extra',
      '/v2/key-value-stores/s%2Fx/records/a',
      '/v2/%2F..',
      '/v2/datasets/a%2Fb/items',
      '/v2/datasets/a%5cb/items',
    ]) {
      const out = await raw(port, `GET ${t} HTTP/1.1\r\nHost: x\r\n\r\n`);
      expect(status(out), t).toBe(400);
    }
    expect(a.seen).toEqual([]);
  });
});
