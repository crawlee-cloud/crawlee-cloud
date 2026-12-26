import { randomBytes } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateBucketSelfTest, type BucketSelfTest } from '@crawlee-cloud/runner-protocol';
import { BucketClient } from '../src/bucket/client.js';
import { BucketHealth, runBucketSelfTest, type SelfTestClient } from '../src/bucket/selfTest.js';
import { BucketCredentials, loadConfig, type BucketConfig } from '../src/config.js';
import { RunnerConnection } from '../src/connection.js';
import { loadOrEnroll } from '../src/identity.js';
import type { RunManager } from '../src/runManager.js';
import { TEST_KEY_ID, TEST_SECRET } from './bucketSecrets.js';
import { startFakeApi, type FakeApi } from './fakeApi.js';

// ---- a small in-memory S3 ----
interface Seen {
  method: string;
  url: string;
  headers: http.IncomingHttpHeaders;
}
let server: http.Server;
let port: number;
let seen: Seen[];
let objects: Map<string, Buffer>;
/** Overrides, per method, of what the store answers. */
let fail: Partial<Record<string, (req: http.IncomingMessage, res: http.ServerResponse) => void>>;
const clients: BucketClient[] = [];

beforeEach(async () => {
  seen = [];
  objects = new Map();
  fail = {};
  server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method ?? '', url: req.url ?? '', headers: req.headers });
      const over = fail[req.method ?? ''];
      if (over) return over(req, res);
      const key = (req.url ?? '').split('?')[0];
      if (req.method === 'PUT') {
        objects.set(key, Buffer.concat(chunks));
        return void res.writeHead(200).end();
      }
      if (req.method === 'DELETE') {
        objects.delete(key);
        return void res.writeHead(204).end();
      }
      const body = objects.get(key);
      if (!body)
        return void res
          .writeHead(404, { 'content-type': 'application/xml' })
          .end('<Error><Code>NoSuchKey</Code></Error>');
      const m = /^bytes=(\d+)-(\d+)$/.exec(String(req.headers.range ?? ''));
      if (m) {
        const a = Number(m[1]);
        const b = Math.min(Number(m[2]), body.length - 1);
        return void res
          .writeHead(206, { 'content-range': `bytes ${a}-${b}/${body.length}` })
          .end(body.subarray(a, b + 1));
      }
      res.writeHead(200).end(body);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  port = (server.address() as AddressInfo).port;
});
afterEach(async () => {
  clients.splice(0).forEach((c) => c.destroy());
  server.closeAllConnections();
  await new Promise((r) => server.close(r));
});

const bucketCfg = (over: Partial<BucketConfig> = {}): BucketConfig => ({
  endpoint: `http://127.0.0.1:${port}`,
  bucket: 'my-bucket',
  region: 'eu-west-1',
  pathStyle: true,
  credentials: new BucketCredentials(TEST_KEY_ID, TEST_SECRET),
  ...over,
});
const make = (over: Partial<BucketConfig> = {}) => {
  const c = new BucketClient(bucketCfg(over), { timeoutMs: 3000 });
  clients.push(c);
  return c;
};
const ids = { workspaceId: 'ws_test', runnerId: 'r1' };

describe('bucket self-test', () => {
  it('a healthy store: ok, the object is gone, and the frame names the endpoint and no key', async () => {
    const f = await runBucketSelfTest(make(), ids);
    expect(f).toMatchObject({
      type: 'bucket_self_test',
      ok: true,
      configured: true,
      endpoint: `http://127.0.0.1:${port}`,
      bucket: 'my-bucket',
      region: 'eu-west-1',
      pathStyle: true,
    });
    expect(f.step).toBeUndefined();
    expect(f.code).toBeUndefined();
    expect(validateBucketSelfTest(f).ok).toBe(true);
    expect(seen.map((s) => s.method)).toEqual(['PUT', 'GET', 'GET', 'DELETE']);
    expect(objects.size).toBe(0);
    const text = JSON.stringify(f);
    expect(text).not.toContain(TEST_KEY_ID);
    expect(text).not.toContain(TEST_SECRET);
    expect(text).not.toMatch(/signature|credential|X-Amz/i);
  });

  it('writes 64 bytes under <workspace>/runners/<runner>/self-test/<uuid>, plain, then reads bytes 8-15', async () => {
    await runBucketSelfTest(make(), ids);
    const put = { ...seen[0], url: seen[0].url.split('?')[0] };
    expect(put.url).toMatch(
      /^\/my-bucket\/ws_test\/runners\/r1\/self-test\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    );
    expect(put.headers['content-length']).toBe('64');
    expect(put.headers['content-encoding']).toBeUndefined();
    expect(seen[1].headers.range).toBeUndefined();
    expect(seen[2].headers.range).toBe('bytes=8-15');
    expect(new Set(seen.map((s) => s.url.split('?')[0])).size).toBe(1);
  });

  it('two runs use two different keys', async () => {
    await runBucketSelfTest(make(), ids);
    await runBucketSelfTest(make(), ids);
    expect(new Set(seen.map((s) => s.url.split('?')[0])).size).toBe(2);
  });

  it('PUT 403: step put, access_denied, status 403', async () => {
    fail.PUT = (_q, res) => void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
    expect(await runBucketSelfTest(make(), ids)).toMatchObject({
      ok: false,
      configured: true,
      step: 'put',
      code: 'access_denied',
      status: 403,
    });
    expect(seen.map((s) => s.method)).toEqual(['PUT']);
  });

  it('a GET body that differs: step get, content_mismatch, and the object is still removed', async () => {
    fail.GET = (_q, res) => void res.writeHead(200).end(randomBytes(64));
    const f = await runBucketSelfTest(make(), ids);
    expect(f).toMatchObject({ ok: false, step: 'get', code: 'content_mismatch' });
    expect(seen.at(-1)?.method).toBe('DELETE');
    expect(objects.size).toBe(0);
  });

  it('a GET answered with content-encoding: gzip: step get, content_encoded', async () => {
    fail.GET = (_q, res) =>
      void res.writeHead(200, { 'content-encoding': 'gzip' }).end(randomBytes(64));
    expect(await runBucketSelfTest(make(), ids)).toMatchObject({
      ok: false,
      step: 'get',
      code: 'content_encoded',
    });
  });

  it('a range answered 200 with the whole body: step range, range_ignored', async () => {
    fail.GET = (req, res) => {
      const key = (req.url ?? '').split('?')[0];
      res.writeHead(200).end(objects.get(key));
    };
    expect(await runBucketSelfTest(make(), ids)).toMatchObject({
      ok: false,
      step: 'range',
      code: 'range_ignored',
    });
  });

  it('a 206 with the wrong bytes: step range, content_mismatch', async () => {
    fail.GET = (req, res) => {
      const key = (req.url ?? '').split('?')[0];
      if (req.headers.range)
        return void res
          .writeHead(206, { 'content-range': 'bytes 8-15/64' })
          .end(Buffer.alloc(8, 7));
      res.writeHead(200).end(objects.get(key));
    };
    expect(await runBucketSelfTest(make(), ids)).toMatchObject({
      ok: false,
      step: 'range',
      code: 'content_mismatch',
    });
  });

  it('DELETE 500 after the rest passed: ok false, step delete, delete_failed', async () => {
    fail.DELETE = (_q, res) => void res.writeHead(500).end();
    expect(await runBucketSelfTest(make(), ids)).toMatchObject({
      ok: false,
      configured: true,
      step: 'delete',
      code: 'delete_failed',
      status: 500,
    });
  });

  it('DELETE 403 is also delete_failed', async () => {
    fail.DELETE = (_q, res) => void res.writeHead(403).end();
    expect(await runBucketSelfTest(make(), ids)).toMatchObject({
      ok: false,
      step: 'delete',
      code: 'delete_failed',
      status: 403,
    });
  });

  it('DNS failure: step put, network_error, no status', async () => {
    const f = await runBucketSelfTest(make({ endpoint: 'http://no-such-host.invalid:9' }), ids);
    expect(f).toMatchObject({ ok: false, step: 'put', code: 'network_error' });
    expect(f.status ?? null).toBeNull();
    expect(validateBucketSelfTest(f).ok).toBe(true);
  });

  it('a failing frame never carries a key, a secret or a signature', async () => {
    fail.PUT = (_q, res) => void res.writeHead(500).end('boom');
    const text = JSON.stringify(await runBucketSelfTest(make(), ids));
    expect(text).not.toContain(TEST_KEY_ID);
    expect(text).not.toContain(TEST_SECRET);
  });

  it.each(['timeout', 'network_error'])(
    'a PUT that ended in %s still gets a DELETE attempt, and the result stays the PUT failure',
    async (code) => {
      const calls: string[] = [];
      const c: SelfTestClient = {
        endpoint: 'http://127.0.0.1:1',
        bucket: 'b-x',
        region: 'r',
        pathStyle: true,
        put: () => {
          calls.push('put');
          return Promise.reject(Object.assign(new Error('x'), { name: 'BucketError', code }));
        },
        get: () => Promise.reject(new Error('x')),
        getRange: () => Promise.reject(new Error('x')),
        delete: () => {
          calls.push('delete');
          return Promise.reject(new Error('gone'));
        },
      };
      const f = await runBucketSelfTest(c, ids);
      expect(calls).toEqual(['put', 'delete']);
      expect(f).toMatchObject({ ok: false, step: 'put', code });
    }
  );

  it('a PUT refused outright (403) gets no DELETE', async () => {
    fail.PUT = (_q, res) => void res.writeHead(403).end('<Error><Code>AccessDenied</Code></Error>');
    await runBucketSelfTest(make(), ids);
    expect(seen.map((s) => s.method)).toEqual(['PUT']);
  });

  it('a client that throws something odd is reported as network_error, never rethrown', async () => {
    const odd: SelfTestClient = {
      endpoint: 'http://127.0.0.1:1',
      bucket: 'b-x',
      region: 'r',
      pathStyle: true,
      put: () => Promise.reject(new Error(`secret ${TEST_SECRET}`)),
      get: () => Promise.reject(new Error('x')),
      getRange: () => Promise.reject(new Error('x')),
      delete: () => Promise.resolve(),
    };
    const f = await runBucketSelfTest(odd, ids);
    expect(f).toMatchObject({ ok: false, step: 'put', code: 'network_error' });
    expect(JSON.stringify(f)).not.toContain(TEST_SECRET);
  });
});

// ---- the health keeper ----
/** A client whose steps pass or fail on demand. */
function toggleClient(state: { fail: boolean }): SelfTestClient {
  const store = new Map<string, Buffer>();
  return {
    endpoint: 'http://127.0.0.1:1',
    bucket: 'b-x',
    region: 'r',
    pathStyle: true,
    put: (k, b) => {
      if (state.fail)
        return Promise.reject(Object.assign(new Error('x'), { code: 'access_denied' }));
      store.set(k, b);
      return Promise.resolve();
    },
    get: (k) => Promise.resolve(store.get(k) ?? Buffer.alloc(0)),
    getRange: (k, a, b) => Promise.resolve((store.get(k) ?? Buffer.alloc(0)).subarray(a, b + 1)),
    delete: (k) => {
      store.delete(k);
      return Promise.resolve();
    },
  };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await wait(5);
  }
};

describe('bucket health', () => {
  it('no bucket: configured false at once, never ok', () => {
    const h = new BucketHealth(null, ids);
    expect(h.latest()).toMatchObject({ type: 'bucket_self_test', ok: false, configured: false });
    expect(validateBucketSelfTest(h.latest()).ok).toBe(true);
    expect(h.ok()).toBe(false);
    h.start();
    h.stop();
  });

  it('nothing finished yet: no result and not ok', () => {
    const h = new BucketHealth(toggleClient({ fail: false }), ids);
    expect(h.latest()).toBeNull();
    expect(h.ok()).toBe(false);
  });

  it('runs at start, retests every failingMs while failing and healthyMs once healthy', async () => {
    const st = { fail: true };
    const h = new BucketHealth(toggleClient(st), ids, { healthyMs: 10_000, failingMs: 25 });
    const got: BucketSelfTest[] = [];
    h.onResult((r) => got.push(r));
    h.start();
    await until(() => got.length >= 2);
    expect(got.every((r) => !r.ok)).toBe(true);
    expect(h.ok()).toBe(false);
    st.fail = false;
    await until(() => h.ok());
    const n = got.length;
    await wait(120); // healthy: the long interval, so no more runs
    expect(got.length).toBe(n);
    h.stop();
  });

  it('a healthy runner turning bad is retested on the short interval', async () => {
    const st = { fail: false };
    const h = new BucketHealth(toggleClient(st), ids, { healthyMs: 30, failingMs: 10_000 });
    h.start();
    await until(() => h.ok());
    st.fail = true;
    await until(() => !h.ok());
    h.stop();
  });

  it('retest while one is running joins it: one run, one result for both callers', async () => {
    let puts = 0;
    const base = toggleClient({ fail: false });
    const slow: SelfTestClient = {
      ...base,
      put: async (k, b) => {
        puts += 1;
        await wait(40);
        return base.put(k, b);
      },
    };
    const h = new BucketHealth(slow, ids, { healthyMs: 10_000, failingMs: 10_000 });
    const got: BucketSelfTest[] = [];
    h.onResult((r) => got.push(r));
    const [a, b] = [h.retest(), h.retest()];
    expect(await a).toBe(await b);
    expect(puts).toBe(1);
    expect(got).toHaveLength(1);
    h.stop();
  });

  it('retest after a failure replaces the pending timer: the next scheduled run is counted from it', async () => {
    const st = { fail: true };
    const h = new BucketHealth(toggleClient(st), ids, { healthyMs: 10_000, failingMs: 60 });
    await h.retest();
    expect(h.ok()).toBe(false);
    st.fail = false;
    expect((await h.retest()).ok).toBe(true);
    expect(h.ok()).toBe(true);
    const got: BucketSelfTest[] = [];
    h.onResult((r) => got.push(r));
    await wait(150); // the 60 ms failing timer was replaced by the 10 s healthy one
    expect(got).toHaveLength(0);
    h.stop();
  });

  it('settled resolves when the first result is in, or after the bound', async () => {
    const h = new BucketHealth(toggleClient({ fail: false }), ids);
    expect(h.pending()).toBe(true);
    const t0 = Date.now();
    await h.settled(30);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(25);
    const first = h.settled(5000);
    h.start();
    await first;
    expect(h.pending()).toBe(false);
    h.stop();
    expect(new BucketHealth(null, ids).pending()).toBe(false);
  });

  it('stop ends the timer and a late result is dropped', async () => {
    const st = { fail: false };
    const h = new BucketHealth(toggleClient(st), ids, { healthyMs: 10, failingMs: 10 });
    const got: BucketSelfTest[] = [];
    h.onResult((r) => got.push(r));
    h.start();
    await until(() => got.length >= 1);
    h.stop();
    const n = got.length;
    await wait(80);
    expect(got.length).toBe(n);
  });

  it('retest() runs one test now and resolves with the result', async () => {
    const h = new BucketHealth(toggleClient({ fail: false }), ids, {
      healthyMs: 10_000,
      failingMs: 10_000,
    });
    const r = await h.retest();
    expect(r.ok).toBe(true);
    expect(h.latest()).toEqual(r);
  });
});

// ---- the frame, through a real connection ----
describe('bucket_self_test frames', () => {
  let api: FakeApi;
  let dir: string;
  const cfg = (extra: Record<string, string> = {}) =>
    loadConfig({
      ...extra,
      RUNNER_API_URL: api.url,
      RUNNER_DATA_DIR: dir,
      RUNNER_ALLOWED_IMAGES: 'crawlee-cloud/actor-*',
      RUNNER_MEMORY_MB: '1024',
    });
  const fast = {
    backoff: { baseMs: 20, maxMs: 50, slowMs: 60 },
    pingMs: 30,
    metricsMs: 40,
    log: () => {},
  };
  const runs = {
    setSender: () => {},
    setLink: () => {},
    setOptionalSender: () => {},
    capacity: () => ({ slots: 1, memoryMb: 1024 }),
    leases: () => [],
    renewed: () => {},
    resync: () => {},
    onLinkDown: () => {},
    onUploadFrame: () => {},
  } as unknown as RunManager;
  const selfFrames = () => api.frames.filter((f) => f.type === 'bucket_self_test');

  beforeEach(async () => {
    api = await startFakeApi();
    dir = await mkdtemp(join(tmpdir(), 'runner-v2-st-'));
  });
  afterEach(async () => api.close());

  const connect = async (health: BucketHealth | null) => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const conn = new RunnerConnection(cfg(), id, {
      ...fast,
      runs,
      ...(health ? { bucket: health } : {}),
    });
    const done = conn.start();
    await until(() => conn.connected);
    return { conn, done };
  };
  const healthy = async () => {
    const h = new BucketHealth(toggleClient({ fail: false }), ids, {
      healthyMs: 10_000,
      failingMs: 10_000,
    });
    await h.retest();
    return h;
  };

  it('a host that did not list the feature never sees the frame', async () => {
    api.welcomeFeatures = ['pull_report'];
    const { conn, done } = await connect(await healthy());
    await wait(100);
    expect(selfFrames()).toEqual([]);
    conn.stop();
    await done;
  });

  it('a host without a features field never sees it', async () => {
    const { conn, done } = await connect(await healthy());
    await wait(100);
    expect(selfFrames()).toEqual([]);
    conn.stop();
    await done;
  });

  it('listed: one frame after the welcome, and one more after each new result', async () => {
    api.welcomeFeatures = ['bucket_self_test'];
    const h = await healthy();
    const { conn, done } = await connect(h);
    await until(() => selfFrames().length === 1);
    expect(selfFrames()[0]).toMatchObject({ ok: true, configured: true });
    await wait(80);
    expect(selfFrames()).toHaveLength(1);
    await h.retest();
    await until(() => selfFrames().length === 2);
    expect(JSON.stringify(selfFrames())).not.toContain(TEST_SECRET);
    conn.stop();
    await done;
  });

  it('a reconnect sends the latest result again', async () => {
    api.welcomeFeatures = ['bucket_self_test'];
    const st = { fail: false };
    const h = new BucketHealth(toggleClient(st), ids, { healthyMs: 10_000, failingMs: 10_000 });
    await h.retest();
    const { conn, done } = await connect(h);
    await until(() => selfFrames().length === 1);
    st.fail = true;
    await h.retest();
    await until(() => selfFrames().length === 2);
    api.sockets[0].close(1012, 'restart');
    await until(() => !conn.connected);
    await until(() => conn.connected);
    await until(() => selfFrames().length === 3);
    expect(selfFrames()[2]).toMatchObject({ ok: false, configured: true });
    expect(selfFrames()[2].ok).toBe(false);
    conn.stop();
    await done;
  });

  it('no bucket: {ok:false, configured:false} once per connection', async () => {
    api.welcomeFeatures = ['bucket_self_test'];
    const { conn, done } = await connect(new BucketHealth(null, ids));
    await until(() => selfFrames().length === 1);
    expect(selfFrames()[0]).toMatchObject({ ok: false, configured: false });
    await wait(100);
    expect(selfFrames()).toHaveLength(1);
    api.sockets[0].close(1012, 'restart');
    await until(() => !conn.connected);
    await until(() => selfFrames().length === 2);
    conn.stop();
    await done;
  });

  it('a result that is not finished yet sends nothing at the welcome, then the result when it lands', async () => {
    api.welcomeFeatures = ['bucket_self_test'];
    const h = new BucketHealth(toggleClient({ fail: false }), ids, {
      healthyMs: 10_000,
      failingMs: 10_000,
    });
    const { conn, done } = await connect(h);
    await wait(60);
    expect(selfFrames()).toEqual([]);
    await h.retest();
    await until(() => selfFrames().length === 1);
    conn.stop();
    await done;
  });
});
