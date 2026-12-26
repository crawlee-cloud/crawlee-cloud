import { createHash, randomBytes } from 'node:crypto';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BucketClient, BucketError, timeoutFor } from '../src/bucket/client.js';
import type { BucketConfig } from '../src/config.js';

import { BucketCredentials } from '../src/config.js';
import { inspect } from 'node:util';
import {
  TEST_KEY_ID as KEY_ID,
  TEST_SECRET as SECRET,
  clearRecorded,
  findLeak,
  recorded,
} from './bucketSecrets.js';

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
  credentials: new BucketCredentials(KEY_ID, SECRET),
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

describe('bucket client: ambient credentials', () => {
  it('refuses to be built without explicit credentials, whatever AWS_* holds', () => {
    const saved = { ...process.env };
    process.env.AWS_ACCESS_KEY_ID = 'AMBIENTKEYID';
    process.env.AWS_SECRET_ACCESS_KEY = 'ambient-secret';
    try {
      expect(() => new BucketClient(cfg({ credentials: new BucketCredentials('', '') }))).toThrow(
        /credentials/
      );
      expect(() => new BucketClient(cfg({ credentials: undefined }))).toThrow(/credentials/);
    } finally {
      process.env = saved;
    }
  });
  it('signs with the configured key even when AWS_* variables are set', async () => {
    const saved = { ...process.env };
    process.env.AWS_ACCESS_KEY_ID = 'AMBIENTKEYID';
    process.env.AWS_SECRET_ACCESS_KEY = 'ambient-secret';
    process.env.AWS_PROFILE = 'ambient';
    try {
      await make().put('k', Buffer.from('x'));
    } finally {
      process.env = saved;
    }
    expect(seen[0].headers.authorization).toContain(`Credential=${KEY_ID}/`);
    expect(seen[0].headers.authorization).not.toContain('AMBIENTKEYID');
  });
});

describe('bucket client: object keys', () => {
  it.each([
    ['../x'],
    ['a/../b'],
    ['/x'],
    ['a//b'],
    ['a/./b'],
    [''],
    ['x'.repeat(1025)],
    ['a\nb'],
    ['a\u007fb'],
    ['a\u0000b'],
    ['é'.repeat(513)],
  ])('refuses %j before any request', async (key) => {
    const c = make();
    for (const op of [
      () => c.put(key, Buffer.from('x')),
      () => c.get(key),
      () => c.getRange(key, 0, 1),
      () => c.head(key),
      () => c.delete(key),
    ])
      await expect(op()).rejects.toMatchObject({ code: 'bad_request' });
    expect(seen).toHaveLength(0);
  });
  it('refuses a list prefix with .. or a leading slash but takes an empty one and a trailing slash', async () => {
    handler = (_r, res) => res.writeHead(200).end('<ListBucketResult></ListBucketResult>');
    const c = make();
    await expect(c.list('../')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(c.list('/a/')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(c.list('a//')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(c.list('runs/a/')).resolves.toEqual([]);
    await expect(c.list('')).resolves.toEqual([]);
  });
  it('accepts a normal key of 1024 bytes', async () => {
    await make().put('a/' + 'k'.repeat(1022), Buffer.from('x'));
    expect(seen).toHaveLength(1);
  });
});

type Args = { request: { headers: Record<string, string> } };
type Next = (a: Args) => Promise<unknown>;
/** Adds a middleware at the build step, ahead of the client's own guard. */
function inject(c: BucketClient, mw: (next: Next) => Next): void {
  const stack = (
    c as unknown as { s3: { middlewareStack: { add: (m: unknown, o: unknown) => void } } }
  ).s3.middlewareStack;
  stack.add(mw, { step: 'build', priority: 'high', name: 'testInject' });
}

describe('bucket client: guards', () => {
  it('refuses a request that carries content-encoding, before signing', async () => {
    const c = make();
    inject(c, (next) => (args) => {
      args.request.headers['content-encoding'] = 'aws-chunked';
      return next(args);
    });
    await expect(c.put('k', Buffer.from('x'))).rejects.toMatchObject({ code: 'bad_request' });
    expect(seen).toHaveLength(0);
  });
  it('refuses STREAMING-* payload hashes', async () => {
    const c = make();
    inject(c, (next) => (args) => {
      args.request.headers['x-amz-content-sha256'] = 'STREAMING-AWS4-HMAC-SHA256-PAYLOAD';
      return next(args);
    });
    await expect(c.put('k', Buffer.from('x'))).rejects.toMatchObject({ code: 'bad_request' });
    expect(seen).toHaveLength(0);
  });
  it('a client-side error without a status is bad_endpoint, not network_error', async () => {
    const c = make();
    inject(c, () => () => Promise.reject(new Error('boom')));
    await expect(c.get('k')).rejects.toMatchObject({ code: 'bad_endpoint' });
  });
});

describe('bucket client: refused bodies free the socket', () => {
  it('60 refused GETs on one client never time out', async () => {
    const big = Buffer.alloc(512 * 1024, 1);
    handler = (_r, res) => res.writeHead(200, { 'content-encoding': 'gzip' }).end(big);
    const c = make({}, { timeoutMs: 3000 });
    for (let i = 0; i < 60; i++)
      await expect(c.get('k')).rejects.toMatchObject({ code: 'content_encoded' });
    handler = (_r, res) => res.writeHead(200).end('fine');
    expect((await c.get('k')).toString()).toBe('fine');
  }, 60_000);
  it('60 range_ignored refusals on one client never time out', async () => {
    const big = Buffer.alloc(512 * 1024, 1);
    handler = (_r, res) => res.writeHead(200).end(big);
    const c = make({}, { timeoutMs: 3000 });
    for (let i = 0; i < 60; i++)
      await expect(c.getRange('k', 5, 9)).rejects.toMatchObject({ code: 'range_ignored' });
  }, 60_000);
});

describe('bucket client: Content-Range and size limits', () => {
  it('a 206 whose Content-Range is for another range is range_ignored', async () => {
    handler = (_r, res) => res.writeHead(206, { 'content-range': 'bytes 0-2/10' }).end('abc');
    await expect(make().getRange('k', 2, 4)).rejects.toMatchObject({ code: 'range_ignored' });
  });
  it('a 206 without Content-Range is range_ignored', async () => {
    handler = (_r, res) => res.writeHead(206).end('abc');
    await expect(make().getRange('k', 2, 4)).rejects.toMatchObject({ code: 'range_ignored' });
  });
  it('a store that clamps the end of the range is accepted', async () => {
    handler = (_r, res) => res.writeHead(206, { 'content-range': 'bytes 2-3/4' }).end('ab');
    expect((await make().getRange('k', 2, 9)).toString()).toBe('ab');
  });
  it('maxBytes refuses a larger Content-Length', async () => {
    handler = (_r, res) => res.writeHead(200).end(Buffer.alloc(100));
    await expect(make().get('k', { maxBytes: 50 })).rejects.toMatchObject({ code: 'too_large' });
    expect((await make().get('k', { maxBytes: 100 })).length).toBe(100);
  });
  it('maxBytes also stops a chunked body that grows past it', async () => {
    handler = (_r, res) => {
      res.writeHead(200);
      res.write(Buffer.alloc(40));
      res.write(Buffer.alloc(40));
      res.end(Buffer.alloc(40));
    };
    await expect(make().get('k', { maxBytes: 50 })).rejects.toMatchObject({ code: 'too_large' });
  });
  it('a GET expected over 1 MiB gets the long timeout', async () => {
    // short default would fire at 150 ms; the body takes longer and still arrives
    handler = (_r, res) => {
      res.writeHead(200, { 'content-length': '2' });
      setTimeout(() => res.end('ok'), 300);
    };
    const c = make();
    // the formula is the PUT one: no explicit timeoutMs, so only the size decides (see timeoutFor)
    expect((await c.get('k', { maxBytes: 2 * 1024 * 1024 })).toString()).toBe('ok');
  });
});

describe('bucket client: Content-Range against the body', () => {
  it('a 206 body shorter than its Content-Range span is range_ignored', async () => {
    handler = (_r, res) => res.writeHead(206, { 'content-range': 'bytes 2-9/10' }).end('ab');
    await expect(make().getRange('k', 2, 9)).rejects.toMatchObject({ code: 'range_ignored' });
  });
  it('a clamped end in the middle of the object is range_ignored', async () => {
    handler = (_r, res) => res.writeHead(206, { 'content-range': 'bytes 2-3/100' }).end('ab');
    await expect(make().getRange('k', 2, 9)).rejects.toMatchObject({ code: 'range_ignored' });
  });
  it('an unknown total with a short end is range_ignored', async () => {
    handler = (_r, res) => res.writeHead(206, { 'content-range': 'bytes 2-3/*' }).end('ab');
    await expect(make().getRange('k', 2, 9)).rejects.toMatchObject({ code: 'range_ignored' });
  });
  it('a body longer than the span is range_ignored', async () => {
    handler = (_r, res) => res.writeHead(206, { 'content-range': 'bytes 2-3/4' }).end('abcd');
    await expect(make().getRange('k', 2, 9)).rejects.toMatchObject({ code: 'range_ignored' });
  });
  it('a full-length range with a known total is accepted', async () => {
    handler = (_r, res) => res.writeHead(206, { 'content-range': 'bytes 2-4/100' }).end('abc');
    expect((await make().getRange('k', 2, 4)).toString()).toBe('abc');
  });
});

describe('bucket client: timeouts by size', () => {
  it('timeoutFor is 10 s up to 1 MiB (and unknown) and 120 s above', () => {
    expect(timeoutFor(null)).toBe(10_000);
    expect(timeoutFor(1024 * 1024)).toBe(10_000);
    expect(timeoutFor(1024 * 1024 + 1)).toBe(120_000);
  });
  it('a whole GET with no maxBytes extends its timer from Content-Length', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      handler = (_r, res) => {
        res.writeHead(200, { 'content-length': String(2 * 1024 * 1024) });
        res.write(Buffer.alloc(1024));
      };
      const c = make();
      const p = c.get('k');
      const settled = p.then(
        () => 'ok',
        (e: BucketError) => e.code
      );
      await vi.waitFor(() => expect(seen).toHaveLength(1));
      await vi.advanceTimersByTimeAsync(11_000);
      const early = await Promise.race([settled, Promise.resolve('pending')]);
      expect(early).toBe('pending');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(await settled).toBe('timeout');
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('bucket client: key guard, more', () => {
  it('refuses a backslash and a lone surrogate as bad_request', async () => {
    const c = make();
    for (const k of ['a\\b', 'a\ud800b', 'a\udc00']) {
      await expect(c.put(k, Buffer.from('x'))).rejects.toMatchObject({ code: 'bad_request' });
      await expect(c.get(k)).rejects.toMatchObject({ code: 'bad_request' });
    }
    expect(seen).toHaveLength(0);
    await c.put('a\ud83d\ude00b', Buffer.from('x'));
  });
  it('the pre-signing guard names the real operation', async () => {
    const ops = {
      get: (c: BucketClient) => c.get('k'),
      head: (c: BucketClient) => c.head('k'),
      delete: (c: BucketClient) => c.delete('k'),
      list: (c: BucketClient) => c.list('p/'),
      put: (c: BucketClient) => c.put('k', Buffer.from('x')),
    };
    for (const [op, run] of Object.entries(ops)) {
      const c = make();
      inject(c, (next) => (args) => {
        args.request.headers['content-encoding'] = 'gzip';
        return next(args);
      });
      await expect(run(c)).rejects.toMatchObject({ code: 'bad_request', op });
    }
  });
});

describe('console guard', () => {
  it('catches an Error carrying the secret', () => {
    expect(findLeak([[new Error(SECRET)]])).toBe(SECRET);
  });
  it('catches a circular object containing the secret', () => {
    const o: Record<string, unknown> = { deep: { k: SECRET } };
    o.self = o;
    expect(findLeak([[o]])).toBe(SECRET);
  });
  it('records stdout and stderr writes, and survives a re-spy of console', () => {
    clearRecorded();
    const spy = vi.spyOn(console, 'log');
    console.log({ n: { m: SECRET } });
    spy.mockRestore();
    expect(findLeak(recorded())).toBe(SECRET);
    clearRecorded();
    const w = process.stdout.write.bind(process.stdout);
    expect(typeof w).toBe('function');
    process.stdout.write(`${KEY_ID}\n`);
    expect(findLeak(recorded())).toBe(KEY_ID);
    clearRecorded();
    process.stderr.write(`${SECRET}\n`);
    expect(findLeak(recorded())).toBe(SECRET);
    clearRecorded();
    expect(inspect(1)).toBe('1');
  });
});

describe('console guard (basics)', () => {
  it('finds a guarded value in console calls', () => {
    expect(findLeak([['x', { a: SECRET }]])).toBe(SECRET);
    expect(findLeak([['nothing']])).toBeNull();
  });
});

describe('bucket client: per-call limits on a PUT', () => {
  it('a caller time limit shorter than the client one ends a hung PUT as timeout', async () => {
    handler = () => {};
    const t0 = Date.now();
    await expect(
      make({}, { timeoutMs: 30_000 }).put('k', Buffer.from('x'), 'text/plain', { timeoutMs: 150 })
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('the caller time limit never lengthens the client one', async () => {
    handler = () => {};
    const t0 = Date.now();
    await expect(
      make({}, { timeoutMs: 150 }).put('k', Buffer.from('x'), 'text/plain', { timeoutMs: 60_000 })
    ).rejects.toMatchObject({ code: 'timeout' });
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it('an abort signal ends a hung PUT', async () => {
    handler = () => {};
    const ac = new AbortController();
    const p = make({}, { timeoutMs: 30_000 }).put('k', Buffer.from('x'), 'text/plain', {
      signal: ac.signal,
    });
    const settled = p.then(
      () => 'ok',
      (e: BucketError) => e.code
    );
    await vi.waitFor(() => expect(seen).toHaveLength(1));
    ac.abort();
    expect(['timeout', 'network_error']).toContain(await settled);
  });

  it('a signal that is already aborted sends nothing that succeeds', async () => {
    const ac = new AbortController();
    ac.abort();
    await expect(
      make().put('k', Buffer.from('x'), 'text/plain', { signal: ac.signal })
    ).rejects.toBeInstanceOf(BucketError);
  });

  it('a store answering 400 is bad_request with its status; the local key guard has none', async () => {
    handler = (_r, res) => res.writeHead(400).end();
    await expect(make().put('k', Buffer.from('x'))).rejects.toMatchObject({
      code: 'bad_request',
      status: 400,
    });
    const n = seen.length;
    await expect(make().put('../k', Buffer.from('x'))).rejects.toMatchObject({
      code: 'bad_request',
      status: null,
    });
    expect(seen).toHaveLength(n);
  });
});

describe('bucket client: content type and paged listing', () => {
  it('getObject and head return the stored content type', async () => {
    handler = (r, res) => {
      if (r.method === 'HEAD')
        res.writeHead(200, { 'content-length': '2', 'content-type': 'text/plain' }).end();
      else res.writeHead(200, { 'content-type': 'application/json' }).end('{}');
    };
    const c = make();
    const o = await c.getObject('k');
    expect(o.body.toString()).toBe('{}');
    expect(o.contentType).toBe('application/json');
    expect(await c.head('k')).toEqual({ size: 2, contentType: 'text/plain' });
  });

  it('listPage sends max-keys and start-after and reports truncation', async () => {
    handler = (_r, res) =>
      res
        .writeHead(200, { 'content-type': 'application/xml' })
        .end(
          '<?xml version="1.0"?><ListBucketResult><IsTruncated>true</IsTruncated><Contents><Key>p/a</Key><Size>1</Size></Contents></ListBucketResult>'
        );
    const page = await make().listPage('p/', { limit: 1, startAfter: 'p/0' });
    expect(page).toEqual({ items: [{ key: 'p/a', size: 1 }], truncated: true });
    expect(seen[0].url).toContain('max-keys=1');
    expect(seen[0].url).toContain('start-after=p%2F0');
    expect(seen[0].url).toContain('prefix=p%2F');
  });

  it('listPage takes a start key that ends in a slash, as a listed `x/` object does', async () => {
    handler = (_r, res) => res.writeHead(200).end('<ListBucketResult></ListBucketResult>');
    await make().listPage('p/', { startAfter: 'p/x/' });
    expect(seen[0].url).toContain('start-after=p%2Fx%2F');
  });

  it('listPage clamps the page size to 1..1000', async () => {
    handler = (_r, res) => res.writeHead(200).end('<ListBucketResult></ListBucketResult>');
    await make().listPage('p/', { limit: 5000 });
    await make().listPage('p/', { limit: 0 });
    expect(seen[0].url).toContain('max-keys=1000');
    expect(seen[1].url).toContain('max-keys=1');
  });

  it.each(['../x', 'a/./b', 'a//b', '/lead', 'a\u0000b', 'a\\b', 'a/../b', 'x'.repeat(1025)])(
    'refuses %j for getObject, head, listPage prefix and startAfter before any request',
    async (bad) => {
      const c = make();
      for (const f of [
        () => c.getObject(bad),
        () => c.head(bad),
        () => c.delete(bad),
        () => c.put(bad, Buffer.from('x')),
        () => c.listPage(bad),
        () => c.listPage('p/', { startAfter: bad }),
      ])
        await expect(f()).rejects.toMatchObject({ code: 'bad_request', status: null });
      expect(seen).toHaveLength(0);
    }
  );

  it('refuses an empty object key but takes an empty list prefix', async () => {
    handler = (_r, res) => res.writeHead(200).end('<ListBucketResult></ListBucketResult>');
    const c = make();
    await expect(c.getObject('')).rejects.toMatchObject({ code: 'bad_request' });
    await expect(c.listPage('')).resolves.toEqual({ items: [], truncated: false });
  });
});
