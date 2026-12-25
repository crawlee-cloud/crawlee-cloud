import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BucketClient, BucketError } from '../src/bucket/client.js';
import type { BucketConfig } from '../src/config.js';

const SECRET = 'fake-secret-for-tests-only';
const KEY_ID = 'fake-key-id';

interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
}
type Handler = (req: Seen, res: http.ServerResponse) => void;

let server: http.Server;
let port: number;
let seen: Seen[];
let handler: Handler;
let clients: BucketClient[];

beforeEach(async () => {
  seen = [];
  clients = [];
  handler = (_r, res) => {
    res.writeHead(200).end();
  };
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const s = {
        method: req.method ?? '',
        url: req.url ?? '',
        headers: req.headers,
        body: Buffer.concat(chunks),
      };
      seen.push(s);
      handler(s, res);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  clients.forEach((c) => c.destroy());
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const cfg = (over: Partial<BucketConfig> = {}): BucketConfig => ({
  endpoint: `http://127.0.0.1:${port}`,
  bucket: 'my-bucket',
  region: 'us-east-1',
  pathStyle: true,
  credentials: { accessKeyId: KEY_ID, secretAccessKey: SECRET },
  ...over,
});
const make = (over: Partial<BucketConfig> = {}, opts = {}) => {
  const c = new BucketClient(cfg(over), opts);
  clients.push(c);
  return c;
};
const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

describe('bucket client: PUT', () => {
  it.each([[1234], [16 * 1024 * 1024]])(
    'sends a plain content-length PUT for %i bytes: no content-encoding, no checksum headers',
    async (n) => {
      const body = randomBytes(n);
      await make().put('runs/a/1.seg', body);
      const r = seen[0];
      expect(r.method).toBe('PUT');
      expect(r.url.split('?')[0]).toBe('/my-bucket/runs/a/1.seg');
      expect(r.headers['content-encoding']).toBeUndefined();
      expect(r.headers['transfer-encoding']).toBeUndefined();
      expect(Object.keys(r.headers).filter((h) => h.startsWith('x-amz-checksum'))).toEqual([]);
      expect(r.headers['x-amz-sdk-checksum-algorithm']).toBeUndefined();
      expect(r.headers['content-length']).toBe(String(n));
      expect(r.headers['x-amz-content-sha256']).toBe(sha(body));
      expect(sha(r.body)).toBe(sha(body));
      expect(r.headers.authorization).toMatch(/^AWS4-HMAC-SHA256 /);
    },
    30_000
  );

  it('never sends If-None-Match', async () => {
    await make().put('k', Buffer.from('x'));
    expect(seen[0].headers['if-none-match']).toBeUndefined();
  });

  it('virtual-hosted style sends to <bucket>.<host> with the key as path', async () => {
    const httpAgent = new http.Agent({
      lookup: ((_h: string, o: { all?: boolean }, cb: (...a: unknown[]) => void) =>
        o.all
          ? cb(null, [{ address: '127.0.0.1', family: 4 }])
          : cb(null, '127.0.0.1', 4)) as never,
    });
    const c = make({ endpoint: `http://localhost:${port}`, pathStyle: false }, { httpAgent });
    await c.put('a/b.seg', Buffer.from('x'));
    expect(seen[0].url.split('?')[0]).toBe('/a/b.seg');
    expect(seen[0].headers.host).toBe(`my-bucket.localhost:${port}`);
  });

  it('exposes the normalised origin', () => {
    expect(make({ endpoint: `http://127.0.0.1:${port}/` }).endpoint).toBe(
      `http://127.0.0.1:${port}`
    );
  });
});

describe('bucket client: GET, HEAD, DELETE, list', () => {
  it('GETs a whole object, HEADs it, deletes it and lists a prefix', async () => {
    handler = (r, res) => {
      if (r.method === 'GET' && r.url.includes('list-type=2'))
        res
          .writeHead(200, { 'content-type': 'application/xml' })
          .end(
            '<?xml version="1.0"?><ListBucketResult><Contents><Key>p/1</Key><Size>3</Size></Contents></ListBucketResult>'
          );
      else if (r.method === 'DELETE') res.writeHead(204).end();
      else if (r.method === 'HEAD') res.writeHead(200, { 'content-length': '5' }).end();
      else res.writeHead(200).end('hello');
    };
    const c = make();
    expect((await c.get('k')).toString()).toBe('hello');
    expect(await c.head('k')).toEqual({ size: 5 });
    await c.delete('k');
    expect(await c.list('p/')).toEqual([{ key: 'p/1', size: 3 }]);
    expect(seen.map((s) => s.method)).toEqual(['GET', 'HEAD', 'DELETE', 'GET']);
    expect(seen[3].url).toContain('prefix=p%2F');
    expect(seen.every((s) => s.headers['content-encoding'] === undefined)).toBe(true);
  });

  it('a ranged GET sends range: bytes=a-b and returns the 206 body', async () => {
    handler = (_r, res) => res.writeHead(206, { 'content-range': 'bytes 2-4/10' }).end('llo');
    expect((await make().getRange('k', 2, 4)).toString()).toBe('llo');
    expect(seen[0].headers.range).toBe('bytes=2-4');
  });

  it('a 200 with the whole body at a non-zero offset is range_ignored', async () => {
    handler = (_r, res) => res.writeHead(200).end('0123456789');
    await expect(make().getRange('k', 2, 4)).rejects.toMatchObject({ code: 'range_ignored' });
  });

  it('a 200 with more than asked at offset 0 is range_ignored too', async () => {
    handler = (_r, res) => res.writeHead(200).end('0123456789');
    await expect(make().getRange('k', 0, 4)).rejects.toMatchObject({ code: 'range_ignored' });
  });

  it('a 416 is bad_range', async () => {
    handler = (_r, res) => res.writeHead(416).end();
    await expect(make().getRange('k', 50, 60)).rejects.toMatchObject({ code: 'bad_range' });
  });

  it('a GET answered with content-encoding gzip is content_encoded', async () => {
    handler = (_r, res) => res.writeHead(200, { 'content-encoding': 'gzip' }).end('zz');
    await expect(make().get('k')).rejects.toMatchObject({ code: 'content_encoded' });
  });

  it('identity content-encoding is accepted', async () => {
    handler = (_r, res) => res.writeHead(200, { 'content-encoding': 'identity' }).end('ok');
    expect((await make().get('k')).toString()).toBe('ok');
  });
});

describe('bucket client: errors', () => {
  const noSuchBucket =
    '<?xml version="1.0"?><Error><Code>NoSuchBucket</Code><Message>nope SECRETBODY</Message></Error>';
  it.each([
    [403, undefined, 'access_denied'],
    [404, noSuchBucket, 'no_such_bucket'],
    [404, '<Error><Code>NoSuchKey</Code></Error>', 'not_found'],
    [301, undefined, 'redirect'],
    [307, undefined, 'redirect'],
    [400, undefined, 'bad_request'],
  ])('status %i gives %s', async (status, body, code) => {
    handler = (_r, res) =>
      res
        .writeHead(status, {
          ...(status >= 300 && status < 400
            ? { location: `http://127.0.0.1:${port}/elsewhere` }
            : {}),
          'content-type': 'application/xml',
        })
        .end(body);
    await expect(make().get('k')).rejects.toMatchObject({ code });
    // a redirect is never followed
    expect(seen).toHaveLength(1);
  });

  it('a 500 on PUT is put_failed and on DELETE delete_failed', async () => {
    handler = (_r, res) => res.writeHead(500).end();
    await expect(make().put('k', Buffer.from('x'))).rejects.toMatchObject({ code: 'put_failed' });
    await expect(make().delete('k')).rejects.toMatchObject({ code: 'delete_failed' });
  });

  it('a hang is timeout', async () => {
    handler = () => {};
    const t0 = Date.now();
    await expect(make({}, { timeoutMs: 200 }).get('k')).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('a refused connection is network_error', async () => {
    const s = net.createServer().listen(0, '127.0.0.1');
    await new Promise((r) => s.once('listening', r));
    const p = (s.address() as AddressInfo).port;
    await new Promise((r) => s.close(r));
    await expect(make({ endpoint: `http://127.0.0.1:${p}` }).get('k')).rejects.toMatchObject({
      code: 'network_error',
    });
  });

  it('error text carries no credentials, signature or response body', async () => {
    handler = (_r, res) => res.writeHead(403).end(noSuchBucket);
    const e = (await make()
      .put('k', Buffer.from('x'))
      .catch((x: unknown) => x)) as BucketError;
    expect(e).toBeInstanceOf(BucketError);
    const text = `${e.message} ${e.stack ?? ''} ${JSON.stringify(e)}`;
    expect(text).not.toContain(SECRET);
    expect(text).not.toContain(KEY_ID);
    expect(text).not.toContain('SECRETBODY');
    expect(text).not.toContain('AWS4-HMAC');
  });

  it('writes nothing to the console, credentials included', async () => {
    const spies = (['log', 'info', 'warn', 'error', 'debug'] as const).map((m) =>
      vi.spyOn(console, m).mockImplementation(() => {})
    );
    handler = (_r, res) => res.writeHead(403).end();
    await make()
      .put('k', Buffer.from('x'))
      .catch(() => {});
    const out = JSON.stringify(spies.flatMap((s) => s.mock.calls));
    spies.forEach((s) => s.mockRestore());
    expect(out).not.toContain(SECRET);
    expect(out).not.toContain(KEY_ID);
  });
});
