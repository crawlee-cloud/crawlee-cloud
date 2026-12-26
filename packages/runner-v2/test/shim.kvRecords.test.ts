/** The shim serves a private run's default-store records and key listing from the bucket. */
import { Agent, createServer, request, type IncomingMessage, type Server } from 'node:http';
import { EventEmitter } from 'node:events';
import { connect, type AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { ApifyClient } from 'apify-client';
import { afterEach, describe, expect, it } from 'vitest';
import { BucketClient, BucketError } from '../src/bucket/client.js';
import { BucketCredentials } from '../src/config.js';
import { HeldBytes, dropBody } from '../src/shim/datasetPush.js';
import { KvRecordsInterceptor, type KvRecordsOptions } from '../src/shim/kvRecords.js';
import { ApiShim } from '../src/shim/server.js';
import { startFakeS3, type FakeS3 } from './fakeS3.js';
import { findLeak } from './bucketSecrets.js';

const TOKEN = 'cpr_run_one';
const WS = 'ws1';
const KVS = 'kvs1';
const PREFIX = `${WS}/key-value-stores/${KVS}/records/`;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function fakeApi(): Promise<{ url: string; seen: string[]; server: Server }> {
  const seen: string[] = [];
  const server = createServer((req: IncomingMessage, res) => {
    req.resume();
    req.on('end', () => {
      seen.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: { forwarded: true } }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, seen, server };
}

interface Rig {
  s3: FakeS3;
  api: { url: string; seen: string[] };
  base: string;
  client: ApifyClient;
  bucket: BucketClient;
  permanent: string[];
  kv: KvRecordsInterceptor;
  close: () => Promise<void>;
}

async function rig(o: Partial<KvRecordsOptions> = {}): Promise<Rig> {
  const s3 = await startFakeS3('my-bucket');
  cleanup.push(() => s3.close());
  const api = await fakeApi();
  const bucket = new BucketClient({
    endpoint: s3.endpoint,
    bucket: 'my-bucket',
    region: 'auto',
    pathStyle: true,
    credentials: new BucketCredentials('fake-key-id', 'fake-secret-for-tests-only'),
  });
  cleanup.push(() => bucket.destroy());
  const permanent: string[] = [];
  const kv = new KvRecordsInterceptor({
    storeId: KVS,
    runId: 'run1',
    workspaceId: WS,
    token: TOKEN,
    store: bucket,
    onPermanent: (c) => permanent.push(c),
    ...o,
  });
  const shim = new ApiShim({ host: '127.0.0.1', upstream: api.url, interceptors: [kv] });
  const a = await shim.start();
  shim.allowSubnet('127.0.0.0/8', []);
  cleanup.push(() => shim.close());
  const base = `http://127.0.0.1:${a.port}`;
  return {
    s3,
    api,
    base,
    client: new ApifyClient({ baseUrl: base, token: TOKEN, maxRetries: 0 }),
    bucket,
    permanent,
    kv,
    close: () => shim.close(),
  };
}

/** A request whose path is sent exactly as given (fetch would resolve `..` and `.`). */
const exact = (r: Rig, method: string, path: string, body?: string) =>
  new Promise<number>((resolve, reject) => {
    const u = new URL(r.base);
    const req = request(
      {
        host: u.hostname,
        port: u.port,
        method,
        path,
        headers: {
          authorization: `Bearer ${TOKEN}`,
          ...(body ? { 'content-length': String(body.length) } : {}),
        },
      },
      (res) => {
        res.resume();
        res.on('end', () => resolve(res.statusCode ?? 0));
      }
    );
    req.on('error', reject);
    req.end(body);
  });

const raw = (r: Rig, method: string, path: string, init: RequestInit = {}) =>
  fetch(`${r.base}${path}`, {
    method,
    ...init,
    headers: { authorization: `Bearer ${TOKEN}`, ...(init.headers as Record<string, string>) },
  });

describe('records of the default store', () => {
  it('round-trips a JSON record with its content type', async () => {
    const r = await rig();
    const kv = r.client.keyValueStore(KVS);
    await kv.setRecord({ key: 'OUTPUT', value: { a: 1 }, contentType: 'application/json' });
    expect([...r.s3.objects.keys()]).toEqual([`${PREFIX}OUTPUT`]);
    expect(r.s3.types.get(`${PREFIX}OUTPUT`)).toMatch(/^application\/json/);
    const got = await kv.getRecord('OUTPUT');
    expect(got?.value).toEqual({ a: 1 });
    expect(got?.contentType).toMatch(/^application\/json/);
    expect(r.api.seen).toEqual([]);
  });

  it('stores a gzip-encoded body decoded, with no content-encoding on the bucket PUT', async () => {
    const r = await rig();
    const res = await raw(r, 'PUT', `/v2/key-value-stores/${KVS}/records/ZIPPED`, {
      body: gzipSync(Buffer.from('{"z":2}')),
      headers: { 'content-type': 'application/json', 'content-encoding': 'gzip' },
    });
    expect(res.status).toBe(201);
    expect(r.s3.objects.get(`${PREFIX}ZIPPED`)?.toString()).toBe('{"z":2}');
    const put = r.s3.puts().at(-1);
    expect(put.headers['content-encoding']).toBeUndefined();
  });

  it('answers 413 for a record over 9 MiB, and stores nothing', async () => {
    const r = await rig();
    const body = Buffer.alloc(9 * 1024 * 1024 + 1, 1);
    const res = await raw(r, 'PUT', `/v2/key-value-stores/${KVS}/records/BIG`, {
      body,
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(res.status).toBe(413);
    expect(r.s3.puts()).toHaveLength(0);
  });

  it('stores a record of exactly 9 MiB', async () => {
    const r = await rig();
    const body = Buffer.alloc(9 * 1024 * 1024, 1);
    const res = await raw(r, 'PUT', `/v2/key-value-stores/${KVS}/records/EDGE`, {
      body,
      headers: { 'content-type': 'application/octet-stream' },
    });
    expect(res.status).toBe(201);
    expect(r.s3.objects.get(`${PREFIX}EDGE`)?.length).toBe(9 * 1024 * 1024);
  });

  it('refuses a key outside the rule with 400 and never reaches the bucket', async () => {
    const r = await rig();
    for (const key of ['a%2Fb', 'a%20b', 'x'.repeat(257), '%00', 'a%5Cb', '..', '.']) {
      for (const method of ['GET', 'PUT', 'DELETE', 'HEAD']) {
        const status = await exact(
          r,
          method,
          `/v2/key-value-stores/${KVS}/records/${key}`,
          method === 'PUT' ? 'x' : undefined
        );
        expect([method, key, status]).toEqual([method, key, 400]);
      }
    }
    expect(r.s3.seen).toHaveLength(0);
    expect(r.api.seen).toEqual([]);
  });

  it('accepts a 256 character key and the punctuation the rule allows', async () => {
    const r = await rig();
    for (const key of ['k'.repeat(256), "a!b-c_d.e'f(g)"]) {
      const res = await raw(
        r,
        'PUT',
        `/v2/key-value-stores/${KVS}/records/${encodeURIComponent(key)}`,
        {
          body: 'v',
          headers: { 'content-type': 'text/plain' },
        }
      );
      expect(res.status).toBe(201);
      expect(r.s3.objects.has(PREFIX + key)).toBe(true);
    }
  });

  it('answers 404 record-not-found for a missing record', async () => {
    const r = await rig();
    const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/NOPE`);
    expect(res.status).toBe(404);
    const j = (await res.json()) as { error: { type: string; message: string } };
    expect(j.error.type).toBe('record-not-found');
    expect(j.error.message).toBe('Record was not found');
    expect(await r.client.keyValueStore(KVS).getRecord('NOPE')).toBeUndefined();
  });

  it('answers HEAD with the type and size, and 404 with no body when missing', async () => {
    const r = await rig();
    await r.client
      .keyValueStore(KVS)
      .setRecord({ key: 'H', value: 'hello', contentType: 'text/plain' });
    const ok = await raw(r, 'HEAD', `/v2/key-value-stores/${KVS}/records/H`);
    expect(ok.status).toBe(200);
    expect(ok.headers.get('content-type')).toMatch(/^text\/plain/);
    expect(ok.headers.get('content-length')).toBe('5');
    const no = await raw(r, 'HEAD', `/v2/key-value-stores/${KVS}/records/ABSENT`);
    expect(no.status).toBe(404);
  });

  it('deletes a record, then answers 404', async () => {
    const r = await rig();
    const kv = r.client.keyValueStore(KVS);
    await kv.setRecord({ key: 'D', value: 'x', contentType: 'text/plain' });
    await kv.deleteRecord('D');
    expect(r.s3.objects.size).toBe(0);
    expect(await kv.getRecord('D')).toBeUndefined();
    // deleting what is not there is a 404, as on the API
    const again = await raw(r, 'DELETE', `/v2/key-value-stores/${KVS}/records/D`);
    expect(again.status).toBe(404);
    expect(((await again.json()) as { error: { type: string } }).error.type).toBe(
      'record-not-found'
    );
    expect(r.api.seen).toEqual([]);
  });

  it('paginates listKeys with exclusiveStartKey', async () => {
    const r = await rig();
    const kv = r.client.keyValueStore(KVS);
    for (const k of ['a', 'b', 'c', 'd', 'e'])
      await kv.setRecord({ key: k, value: k, contentType: 'text/plain' });
    // another store's objects are never listed
    r.s3.objects.set(`${WS}/key-value-stores/other/records/zz`, Buffer.from('x'));
    const p1 = await kv.listKeys({ limit: 2 });
    expect(p1.items.map((i) => i.key)).toEqual(['a', 'b']);
    expect(p1.items[0]?.size).toBe(1);
    expect(p1.isTruncated).toBe(true);
    expect(p1.nextExclusiveStartKey).toBe('b');
    const p2 = await kv.listKeys({ limit: 2, exclusiveStartKey: p1.nextExclusiveStartKey });
    expect(p2.items.map((i) => i.key)).toEqual(['c', 'd']);
    expect(p2.exclusiveStartKey).toBe('b');
    const p3 = await kv.listKeys({ exclusiveStartKey: 'd' });
    expect(p3.items.map((i) => i.key)).toEqual(['e']);
    expect(p3.isTruncated).toBe(false);
    expect(p3.count).toBe(1);
  });

  it('listKeys honours prefix, with pagination inside it', async () => {
    const r = await rig();
    const kv = r.client.keyValueStore(KVS);
    for (const k of ['img-1', 'img-2', 'img-3', 'doc-1', 'zeta'])
      await kv.setRecord({ key: k, value: k, contentType: 'text/plain' });
    const all = await kv.listKeys({ prefix: 'img-' });
    expect(all.items.map((i) => i.key)).toEqual(['img-1', 'img-2', 'img-3']);
    const p1 = await kv.listKeys({ prefix: 'img-', limit: 2 });
    expect(p1.items.map((i) => i.key)).toEqual(['img-1', 'img-2']);
    expect(p1.isTruncated).toBe(true);
    const p2 = await kv.listKeys({ prefix: 'img-', exclusiveStartKey: p1.nextExclusiveStartKey });
    expect(p2.items.map((i) => i.key)).toEqual(['img-3']);
    expect(p2.isTruncated).toBe(false);
    expect((await kv.listKeys({ prefix: 'nothing' })).items).toEqual([]);
    expect((await kv.listKeys({ prefix: '' })).count).toBe(5);
  });

  it('refuses a prefix outside the record key charset with 400', async () => {
    const r = await rig();
    for (const q of ['prefix=a%2Fb', 'prefix=a%20b', 'prefix=..%2F', `prefix=${'a'.repeat(257)}`]) {
      const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/keys?${q}`);
      expect([q.slice(0, 20), res.status]).toEqual([q.slice(0, 20), 400]);
    }
    expect(r.s3.seen).toHaveLength(0);
  });

  it('continues after the last raw listed key when the page ends in a key failing the rule', async () => {
    const r = await rig();
    for (const k of ['a', 'b']) r.s3.objects.set(`${PREFIX}${k}`, Buffer.from(k));
    // keys that no record route can serve (outside the charset), sorted after the good ones
    r.s3.objects.set(`${PREFIX}c b`, Buffer.from('x'));
    r.s3.objects.set(`${PREFIX}c c`, Buffer.from('x'));
    const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/keys?limit=3`);
    const d = ((await res.json()) as { data: Record<string, unknown> }).data;
    expect((d.items as { key: string }[]).map((i) => i.key)).toEqual(['a', 'b']);
    expect(d.isTruncated).toBe(true);
    expect(d.nextExclusiveStartKey).toBe('c b');
  });

  it('refuses a bad limit or exclusiveStartKey with 400', async () => {
    const r = await rig();
    for (const q of ['limit=0', 'limit=abc', 'exclusiveStartKey=a%00b']) {
      const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/keys?${q}`);
      expect([q, res.status]).toEqual([q, 400]);
    }
    expect(r.s3.seen).toHaveLength(0);
  });

  it('serves the run sub-resource forms of its own run', async () => {
    const r = await rig();
    const put = await raw(r, 'PUT', '/v2/actor-runs/run1/key-value-store/records/RR', {
      body: '{"r":1}',
      headers: { 'content-type': 'application/json' },
    });
    expect(put.status).toBe(201);
    expect(r.s3.objects.has(`${PREFIX}RR`)).toBe(true);
    const get = await raw(r, 'GET', '/v2/actor-runs/run1/key-value-store/records/RR');
    expect(await get.json()).toEqual({ r: 1 });
    const keys = await raw(r, 'GET', '/v2/actor-runs/run1/key-value-store/keys');
    expect(((await keys.json()) as { data: { items: unknown[] } }).data.items).toHaveLength(1);
    expect(r.api.seen).toEqual([]);
  });

  it('answers 503 for the acts and actor-tasks run forms and never forwards them', async () => {
    const r = await rig();
    for (const p of [
      '/v2/acts/a1/runs/last/key-value-store/records/OUTPUT',
      '/v2/acts/a1/runs/run1/key-value-store/records/OUTPUT',
      '/v2/actor-tasks/t1/runs/last/key-value-store/records/OUTPUT',
      '/v2/actor-tasks/t1/runs/last/key-value-store/keys',
    ]) {
      for (const method of ['GET', 'PUT', 'DELETE']) {
        const res = await raw(r, method, p, method === 'PUT' ? { body: 'x' } : {});
        expect([method, p, res.status]).toEqual([method, p, 503]);
      }
    }
    expect(r.api.seen).toEqual([]);
    expect(r.s3.seen).toHaveLength(0);
  });

  it('answers 503 and never forwards a record request without the run token', async () => {
    const r = await rig();
    for (const headers of [{}, { authorization: 'Bearer someone_else' }]) {
      const res = await fetch(`${r.base}/v2/key-value-stores/${KVS}/records/OUTPUT`, { headers });
      expect(res.status).toBe(503);
    }
    expect(r.api.seen).toEqual([]);
    expect(r.s3.seen).toHaveLength(0);
  });

  it('answers 405 to a method it does not serve, without forwarding', async () => {
    const r = await rig();
    const res = await raw(r, 'POST', `/v2/key-value-stores/${KVS}/records/OUTPUT`, { body: 'x' });
    expect(res.status).toBe(405);
    const keys = await raw(r, 'DELETE', `/v2/key-value-stores/${KVS}/keys`);
    expect(keys.status).toBe(405);
    expect(r.api.seen).toEqual([]);
  });

  it('answers 503 locally to record routes of another store or run, and forwards metadata routes', async () => {
    const r = await rig();
    for (const method of ['GET', 'HEAD', 'PUT', 'POST', 'DELETE']) {
      for (const p of [
        '/v2/key-value-stores/other/records/OUTPUT',
        '/v2/key-value-stores/other/records/a%2Fb',
        '/v2/actor-runs/run2/key-value-store/records/OUTPUT',
        '/v2/acts/a1/runs/run2/key-value-store/records/OUTPUT',
        '/v2/actor-tasks/t1/runs/last/key-value-store/records/OUTPUT',
        '/v2/key-value-stores/other/records/OUTPUT/',
      ]) {
        const res = await raw(r, method, p, ['PUT', 'POST'].includes(method) ? { body: 'x' } : {});
        expect([method, p, res.status]).toEqual([method, p, 503]);
      }
    }
    // even without the run's token
    const noToken = await fetch(`${r.base}/v2/key-value-stores/other/records/OUTPUT`, {
      method: 'PUT',
      body: 'x',
    });
    expect(noToken.status).toBe(503);
    expect(r.api.seen).toEqual([]);
    expect(r.s3.seen).toHaveLength(0);
    for (const [method, p] of [
      ['GET', '/v2/key-value-stores/other/keys'],
      ['GET', `/v2/key-value-stores/${KVS}`],
      ['GET', `/v2/key-value-stores/${KVS}/records`],
    ] as const) {
      const res = await raw(r, method, p);
      expect([p, res.status]).toEqual([p, 200]);
    }
    expect(r.api.seen).toHaveLength(3);
    expect(r.s3.seen).toHaveLength(0);
  });

  it('answers 403 storage-refused when the bucket refuses a write, and asks for a retest', async () => {
    const r = await rig();
    r.s3.always = 403;
    const res = await raw(r, 'PUT', `/v2/key-value-stores/${KVS}/records/OUTPUT`, {
      body: 'x',
      headers: { 'content-type': 'text/plain' },
    });
    expect(res.status).toBe(403);
    const j = (await res.json()) as { error: { type: string; message: string } };
    expect(j.error.type).toBe('storage-refused');
    expect(j.error.message).toContain('(access_denied)');
    expect(r.permanent).toEqual(['access_denied']);
    expect(r.api.seen).toEqual([]);
  });

  it('answers 503 and asks for a retest when the bucket endpoint is bad', async () => {
    const bad = new BucketError('bad_endpoint', 'put', null);
    const store = {
      put: () => Promise.reject(bad),
      getObject: () => Promise.reject(bad),
      head: () => Promise.reject(bad),
      delete: () => Promise.reject(bad),
      listPage: () => Promise.reject(bad),
    };
    const r = await rig({ store });
    const res = await raw(r, 'PUT', `/v2/key-value-stores/${KVS}/records/OUTPUT`, { body: 'x' });
    expect(res.status).toBe(503);
    expect(r.permanent).toEqual(['bad_endpoint']);
  });

  it('answers 503 for a bucket that fails to answer reads', async () => {
    const r = await rig();
    r.s3.readAlways = 500;
    const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/OUTPUT`);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBeTruthy();
  });

  it('answers 503 for every record and key route of a blocked run', async () => {
    const r = await rig({ blockAll: true, store: undefined });
    for (const p of [
      `/v2/key-value-stores/${KVS}/records/OUTPUT`,
      `/v2/key-value-stores/${KVS}/keys`,
      '/v2/actor-runs/run1/key-value-store/records/OUTPUT',
    ]) {
      const res = await raw(r, 'GET', p);
      expect([p, res.status]).toEqual([p, 503]);
    }
    expect(r.api.seen).toEqual([]);
  });

  it('answers 503 for a run with no bucket store', async () => {
    const r = await rig({ store: undefined });
    const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/OUTPUT`);
    expect(res.status).toBe(503);
  });

  it('serves a store named <name>~<id> from the same objects', async () => {
    const r = await rig();
    await r.client
      .keyValueStore(KVS)
      .setRecord({ key: 'N', value: 'n', contentType: 'text/plain' });
    const res = await raw(r, 'GET', `/v2/key-value-stores/mine~${KVS}/records/N`);
    expect(await res.text()).toBe('n');
    expect(r.api.seen).toEqual([]);
  });

  it('puts no credential, signed URL or object key in any answer', async () => {
    const r = await rig();
    const bodies: string[] = [];
    const note = async (res: Response) => {
      bodies.push(`${[...res.headers].join('\n')}\n${await res.text()}`);
    };
    const base = `/v2/key-value-stores/${KVS}`;
    await note(
      await raw(r, 'PUT', `${base}/records/K`, {
        body: 'x',
        headers: { 'content-type': 'text/plain' },
      })
    );
    await note(await raw(r, 'GET', `${base}/records/K`));
    await note(await raw(r, 'GET', `${base}/records/MISSING`));
    await note(await raw(r, 'GET', `${base}/keys`));
    r.s3.always = 403;
    await note(await raw(r, 'PUT', `${base}/records/K`, { body: 'x' }));
    r.s3.always = null;
    r.s3.readAlways = 403;
    await note(await raw(r, 'GET', `${base}/records/K`));
    r.s3.readAlways = 500;
    await note(await raw(r, 'GET', `${base}/records/K`));
    await note(await raw(r, 'GET', `${base}/records/a%2Fb`));
    const all = bodies.join('\n');
    expect(findLeak([[all]])).toBeNull();
    for (const secret of ['my-bucket', PREFIX, WS, 'X-Amz', r.s3.endpoint, '127.0.0.1:'])
      if (secret !== '127.0.0.1:') expect(all).not.toContain(secret);
  });

  it('holds the bytes of a write while it is read, and releases them', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held } });
    await raw(r, 'PUT', `/v2/key-value-stores/${KVS}/records/H`, { body: 'x' });
    expect(held.used).toBe(0);
    expect(held.peak).toBeGreaterThan(0);
  });

  it('charges a record read to the held budgets: concurrent 9 MiB GETs past the budget answer 503, then it is 0', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held } });
    const big = Buffer.alloc(9 * 1024 * 1024, 1);
    await r.bucket.put(`${PREFIX}BIG`, big, 'application/octet-stream');
    const res = await Promise.all(
      Array.from({ length: 6 }, () => raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/BIG`))
    );
    const codes = res.map((x) => x.status).sort();
    expect(codes.filter((c) => c === 200).length).toBeLessThanOrEqual(2);
    expect(codes.filter((c) => c === 503).length).toBeGreaterThanOrEqual(4);
    for (const x of res)
      if (x.status === 200) expect((await x.arrayBuffer()).byteLength).toBe(big.length);
    for (let i = 0; i < 50 && held.used !== 0; i++) await new Promise((o) => setTimeout(o, 20));
    expect(held.used).toBe(0);
    expect(held.peak).toBeLessThanOrEqual(2 * (big.length + 64));
  });

  it('answers 503 for a read past the process-wide budget, and releases when the client disconnects', async () => {
    const held = new HeldBytes(10 * 1024 * 1024);
    const r = await rig({ testing: { held } });
    await r.bucket.put(`${PREFIX}BIG`, Buffer.alloc(9 * 1024 * 1024, 1), 'text/plain');
    expect(held.tryAdd(5 * 1024 * 1024)).toBe(true);
    const b = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/BIG`);
    expect(b.status).toBe(503);
    expect(held.used).toBe(5 * 1024 * 1024);
    held.sub(5 * 1024 * 1024);
    const u = new URL(r.base);
    await new Promise<void>((resolve) => {
      const req = request(
        {
          host: u.hostname,
          port: u.port,
          path: `/v2/key-value-stores/${KVS}/records/BIG`,
          headers: { authorization: `Bearer ${TOKEN}` },
        },
        (res) => {
          res.destroy();
          resolve();
        }
      );
      req.on('error', () => resolve());
      req.end();
    });
    for (let i = 0; i < 50 && held.used !== 0; i++) await new Promise((o) => setTimeout(o, 20));
    expect(held.used).toBe(0);
  });

  it('answers 503 past the concurrent record read cap', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held, maxReads: 0 } });
    await r.bucket.put(`${PREFIX}K`, Buffer.from('x'), 'text/plain');
    const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/K`);
    expect(res.status).toBe(503);
    expect(held.used).toBe(0);
  });

  it('releases the held bytes after a failed read', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held } });
    const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/MISSING`);
    expect(res.status).toBe(404);
    expect(held.used).toBe(0);
    await r.bucket.put(`${PREFIX}K`, Buffer.from('hello'), 'text/plain');
    const ok = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/K`);
    expect(await ok.text()).toBe('hello');
    for (let i = 0; i < 50 && held.used !== 0; i++) await new Promise((o) => setTimeout(o, 20));
    expect(held.used).toBe(0);
  });

  it('gives the read slot and the charge back after over-budget and oversize refusals', async () => {
    const held = new HeldBytes(1024 * 1024);
    const r = await rig({ testing: { held, maxRecordBytes: 3 * 1024 * 1024 } });
    await r.bucket.put(`${PREFIX}BIG`, Buffer.alloc(2 * 1024 * 1024, 1), 'text/plain');
    await r.bucket.put(`${PREFIX}HUGE`, Buffer.alloc(4 * 1024 * 1024, 1), 'text/plain');
    await r.bucket.put(`${PREFIX}ONE`, Buffer.from('x'), 'text/plain');
    for (let i = 0; i < 8; i++) {
      const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/BIG`);
      expect(res.status).toBe(503);
      await res.text();
    }
    const huge = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/HUGE`);
    expect(huge.status).toBe(500);
    await huge.text();
    const one = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/ONE`);
    expect(one.status).toBe(200);
    expect(await one.text()).toBe('x');
    for (let i = 0; i < 50 && held.used !== 0; i++) await new Promise((o) => setTimeout(o, 20));
    expect(held.used).toBe(0);
  });

  it('keeps the budget and the read slot while the client has not read the body, until it disconnects', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held, maxReads: 1 } });
    await r.bucket.put(`${PREFIX}BIG`, Buffer.alloc(9 * 1024 * 1024, 1), 'text/plain');
    await r.bucket.put(`${PREFIX}ONE`, Buffer.from('x'), 'text/plain');
    const u = new URL(r.base);
    let stalled: IncomingMessage | undefined;
    const req = request({
      host: u.hostname,
      port: u.port,
      path: `/v2/key-value-stores/${KVS}/records/BIG`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    req.on('error', () => undefined);
    await new Promise<void>((resolve) => {
      req.on('response', (res) => {
        res.pause();
        stalled = res;
        resolve();
      });
      req.end();
    });
    await new Promise((o) => setTimeout(o, 300));
    expect(held.used).toBeGreaterThan(0);
    const blocked = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/ONE`);
    expect(blocked.status).toBe(503);
    await blocked.text();
    stalled?.destroy();
    req.destroy();
    for (let i = 0; i < 100 && held.used !== 0; i++) await new Promise((o) => setTimeout(o, 20));
    expect(held.used).toBe(0);
    const ok = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/ONE`);
    expect(ok.status).toBe(200);
    await ok.text();
  });

  it('gives everything back when a connection with pipelined reads is dropped', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held, maxReads: 2 } });
    await r.bucket.put(`${PREFIX}BIG`, Buffer.alloc(9 * 1024 * 1024, 1), 'text/plain');
    await r.bucket.put(`${PREFIX}BIG2`, Buffer.alloc(9 * 1024 * 1024, 2), 'text/plain');
    await r.bucket.put(`${PREFIX}ONE`, Buffer.from('x'), 'text/plain');
    const u = new URL(r.base);
    const sock = connect(Number(u.port), u.hostname);
    sock.on('error', () => undefined);
    await new Promise<void>((ok) => sock.once('connect', ok));
    sock.pause();
    const g = (k: string) =>
      `GET /v2/key-value-stores/${KVS}/records/${k} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${TOKEN}\r\n\r\n`;
    sock.write(g('BIG') + g('BIG2'));
    for (let i = 0; i < 100 && held.used === 0; i++) await new Promise((o) => setTimeout(o, 20));
    await new Promise((o) => setTimeout(o, 500));
    // the second answer is queued behind the unread first one and still holds its charge and slot
    expect(held.used).toBeGreaterThanOrEqual(2 * 9 * 1024 * 1024);
    expect((r.kv as any).reads).toBe(2);
    sock.destroy();
    for (let i = 0; i < 100 && held.used !== 0; i++) await new Promise((o) => setTimeout(o, 20));
    expect(held.used).toBe(0);
    expect((r.kv as any).reads).toBe(0);
    const two = await Promise.all([
      raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/ONE`),
      raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/ONE`),
    ]);
    expect(two.map((x) => x.status)).toEqual([200, 200]);
    await Promise.all(two.map((x) => x.text()));
  });

  it('releases an unfinished read when the shim closes', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held, maxReads: 1 } });
    await r.bucket.put(`${PREFIX}BIG`, Buffer.alloc(9 * 1024 * 1024, 1), 'text/plain');
    const u = new URL(r.base);
    const req = request({
      host: u.hostname,
      port: u.port,
      path: `/v2/key-value-stores/${KVS}/records/BIG`,
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    req.on('error', () => undefined);
    let status = 0;
    await new Promise<void>((resolve) => {
      req.on('response', (res) => {
        status = res.statusCode ?? 0;
        res.pause();
        resolve();
      });
      req.end();
    });
    await new Promise((o) => setTimeout(o, 200));
    expect(status).toBe(200);
    expect(held.used).toBeGreaterThan(0);
    await r.close();
    expect(held.used).toBe(0);
    req.destroy();
  });

  it('releases the budget and the read slot once a full read has finished', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held, maxReads: 1 } });
    await r.bucket.put(`${PREFIX}K`, Buffer.alloc(100_000, 2), 'text/plain');
    for (let i = 0; i < 3; i++) {
      const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/K`);
      expect(res.status).toBe(200);
      expect((await res.arrayBuffer()).byteLength).toBe(100_000);
      for (let j = 0; j < 50 && held.used !== 0; j++) await new Promise((o) => setTimeout(o, 20));
      expect(held.used).toBe(0);
    }
  });

  it('answers 503 with retry-after for a record that grew between HEAD and GET', async () => {
    const r0 = await rig();
    await r0.bucket.put(`${PREFIX}G`, Buffer.alloc(100, 1), 'text/plain');
    const r = await rig({
      store: {
        put: (k, b, c) => r0.bucket.put(k, b, c),
        getObject: (k, o) => r0.bucket.getObject(k, o),
        head: async (k) => ({ ...(await r0.bucket.head(k)), size: 10 }),
        delete: (k) => r0.bucket.delete(k),
        listPage: (p, o) => r0.bucket.listPage(p, o),
      },
    });
    const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/G`);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).not.toBeNull();
  });

  it('continues from a start key that is not a record key (a stray key listed by the bucket)', async () => {
    const r = await rig();
    for (const k of ['a', 'c b', 'd'])
      await r.bucket.put(`${PREFIX}${k}`, Buffer.from('x'), 'text/plain');
    const base = `/v2/key-value-stores/${KVS}/keys`;
    const p1 = await (await raw(r, 'GET', `${base}?limit=2`)).json();
    expect(p1.data.items.map((i: any) => i.key)).toEqual(['a']);
    expect(p1.data.nextExclusiveStartKey).toBe('c b');
    const p2 = await raw(
      r,
      'GET',
      `${base}?exclusiveStartKey=${encodeURIComponent(p1.data.nextExclusiveStartKey)}`
    );
    expect(p2.status).toBe(200);
    expect((await p2.json()).data.items.map((i: any) => i.key)).toEqual(['d']);
    for (const bad of ['a%00b', 'a%5Cb', '%2Fa'])
      expect((await raw(r, 'GET', `${base}?exclusiveStartKey=${bad}`)).status).toBe(400);
  });

  for (const stage of ['head', 'getObject'] as const) {
    it(`charges nothing when the shim closes while a read's ${stage} is pending`, async () => {
      const held = new HeldBytes();
      const r0 = await rig();
      await r0.bucket.put(`${PREFIX}P`, Buffer.alloc(1_000_000, 1), 'text/plain');
      let open!: () => void;
      const gate = new Promise<void>((ok) => (open = ok));
      let pending!: () => void;
      const reached = new Promise<void>((ok) => (pending = ok));
      let after = 0;
      let closed = false;
      const r = await rig({
        testing: { held },
        store: {
          put: (k, b, c) => r0.bucket.put(k, b, c),
          getObject: async (k, o) => {
            if (closed) after++;
            if (stage === 'getObject') {
              pending();
              await gate;
            }
            return r0.bucket.getObject(k, o);
          },
          head: async (k) => {
            if (stage === 'head') {
              pending();
              await gate;
            }
            return r0.bucket.head(k);
          },
          delete: (k) => r0.bucket.delete(k),
          listPage: (p, o) => r0.bucket.listPage(p, o),
        },
      });
      const p = raw(r, 'GET', `/v2/key-value-stores/${KVS}/records/P`).catch(() => undefined);
      await reached;
      await r.close();
      closed = true;
      open();
      await p;
      await new Promise((o) => setTimeout(o, 200));
      expect(held.used).toBe(0);
      expect((r.kv as any).reads).toBe(0);
      expect((r.kv as any).run.used).toBe(0);
      expect(after).toBe(0);
    });
  }

  it('pages past a stray object whose key the client refuses', async () => {
    const r = await rig();
    await r.bucket.put(`${PREFIX}a`, Buffer.from('x'), 'text/plain');
    await r.bucket.put(`${PREFIX}b`, Buffer.from('x'), 'text/plain');
    r.s3.objects.set(`${PREFIX}x/`, Buffer.from('x'));
    r.s3.objects.set(`${PREFIX}y`, Buffer.from('x'));
    const base = `/v2/key-value-stores/${KVS}/keys`;
    const seen: string[] = [];
    let start = '';
    for (let i = 0; i < 10; i++) {
      const res = await raw(
        r,
        'GET',
        `${base}?limit=3${start ? `&exclusiveStartKey=${encodeURIComponent(start)}` : ''}`
      );
      expect(res.status).toBe(200);
      const j = await res.json();
      seen.push(...j.data.items.map((x: any) => x.key));
      if (!j.data.nextExclusiveStartKey) break;
      expect(j.data.nextExclusiveStartKey).not.toBe('x/');
      start = j.data.nextExclusiveStartKey;
    }
    expect(seen).toEqual(['a', 'b', 'y']);
  });

  it('keeps listing past a truncated page of stray keys only', async () => {
    const r = await rig();
    await r.bucket.put(`${PREFIX}a`, Buffer.from('x'), 'text/plain');
    await r.bucket.put(`${PREFIX}b`, Buffer.from('x'), 'text/plain');
    r.s3.objects.set(`${PREFIX}x/`, Buffer.from('x'));
    r.s3.objects.set(`${PREFIX}y`, Buffer.from('x'));
    const base = `/v2/key-value-stores/${KVS}/keys`;
    const seen: string[] = [];
    let start = '';
    for (let i = 0; i < 10; i++) {
      const res = await raw(
        r,
        'GET',
        `${base}?limit=1${start ? `&exclusiveStartKey=${encodeURIComponent(start)}` : ''}`
      );
      expect(res.status).toBe(200);
      const j = await res.json();
      seen.push(...j.data.items.map((x: any) => x.key));
      if (!j.data.nextExclusiveStartKey) break;
      start = j.data.nextExclusiveStartKey;
    }
    expect(seen).toEqual(['a', 'b', 'y']);
  });

  it('answers 503, not a short listing, past a run of stray keys longer than the bound', async () => {
    const r = await rig();
    await r.bucket.put(`${PREFIX}a`, Buffer.from('x'), 'text/plain');
    for (let i = 0; i < 12; i++)
      r.s3.objects.set(`${PREFIX}s${String(i).padStart(2, '0')}/`, Buffer.from('x'));
    r.s3.objects.set(`${PREFIX}z`, Buffer.from('x'));
    const res = await raw(r, 'GET', `/v2/key-value-stores/${KVS}/keys?limit=1&exclusiveStartKey=a`);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBeTruthy();
  });

  it('answers 503 past the in-flight write cap', async () => {
    const r = await rig({ testing: { maxWrites: 0 } });
    const res = await raw(r, 'PUT', `/v2/key-value-stores/${KVS}/records/H`, { body: 'x' });
    expect(res.status).toBe(503);
    expect(r.s3.seen).toHaveLength(0);
  });
});

describe('the key guard on identity-derived parts', () => {
  // the object key is built from the run's own workspace and store; a bad value is refused before any request
  const bad = ['..', '.', '', '/lead', 'a//b', 'a\u0000b', 'a/../b', 'a\\b'];

  it.each(bad)('refuses workspace %j for every operation', async (ws) => {
    const r = await rig({ workspaceId: ws });
    const base = `/v2/key-value-stores/${KVS}`;
    for (const [method, p] of [
      ['PUT', `${base}/records/K`],
      ['GET', `${base}/records/K`],
      ['HEAD', `${base}/records/K`],
      ['DELETE', `${base}/records/K`],
      ['GET', `${base}/keys`],
    ] as const) {
      const res = await raw(r, method, p, method === 'PUT' ? { body: 'x' } : {});
      expect([ws, method, res.status < 500 ? res.status : 5]).toEqual([ws, method, 400]);
    }
    expect(r.s3.seen).toHaveLength(0);
  });

  it.each(['..', '.', 'a//b', 'a\u0000b'])(
    'refuses store id %j for every operation',
    async (id) => {
      const r = await rig({ storeId: id });
      // the bucket client's guard sees the key; the route itself is addressed by the id
      const base = `/v2/key-value-stores/${encodeURIComponent(id)}`;
      for (const [method, p] of [
        ['PUT', `${base}/records/K`],
        ['GET', `${base}/records/K`],
        ['HEAD', `${base}/records/K`],
        ['DELETE', `${base}/records/K`],
        ['GET', `${base}/keys`],
        ['GET', '/v2/actor-runs/run1/key-value-store/records/K'],
      ] as const) {
        const status = await exact(r, method, p, method === 'PUT' ? 'x' : undefined);
        // a dot-segment route may be resolved away by the shim's own path rules and go to the API; the bucket sees nothing
        if (/\/keys$/.test(p) && (id === '.' || id === '..')) continue;
        expect([id, method, p, [200, 201, 204].includes(status)]).toEqual([id, method, p, false]);
      }
      expect(r.s3.seen).toHaveLength(0);
    }
  );
});

describe('the body drain on a keep-alive connection', () => {
  it('leaves at most one close listener on the socket after 20 sequential requests', async () => {
    const counts: number[] = [];
    const server = createServer((req, res) => {
      dropBody(req);
      req.on('end', () => {
        counts.push(req.socket.listenerCount('close'));
        res.end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(async () => {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
    });
    const port = (server.address() as AddressInfo).port;
    const agent = new Agent({ keepAlive: true, maxSockets: 1 });
    cleanup.push(() => agent.destroy());
    for (let i = 0; i < 20; i++)
      await new Promise<void>((resolve, reject) => {
        const req = request({ host: '127.0.0.1', port, method: 'POST', agent }, (res) => {
          res.resume();
          res.on('end', resolve);
        });
        req.on('error', reject);
        req.write('a');
        setTimeout(() => req.end('b'), 5);
      });
    expect(counts).toHaveLength(20);
    expect(counts[19] - counts[0]).toBeLessThanOrEqual(1);
    expect(Math.max(...counts)).toBeLessThanOrEqual(counts[0] + 1);
  });
});

describe('pipelined requests share one close listener per socket', () => {
  async function pipelined(path: string, n: number) {
    const up = createServer(() => {});
    await new Promise<void>((r) => up.listen(0, '127.0.0.1', r));
    cleanup.push(async () => {
      up.closeAllConnections();
      await new Promise((r) => up.close(r));
    });
    const store = {
      put: async () => {},
      delete: async () => {},
      head: async () => ({ size: 5 }),
      getObject: async () => ({ body: Buffer.alloc(5, 1), contentType: 'text/plain' }),
      listPage: async () => ({ items: [], truncated: false }),
    };
    const kv = new KvRecordsInterceptor({
      storeId: KVS,
      runId: 'run1',
      workspaceId: WS,
      token: TOKEN,
      store,
    });
    const shim = new ApiShim({
      host: '127.0.0.1',
      upstream: `http://127.0.0.1:${(up.address() as AddressInfo).port}`,
      interceptors: [kv],
    });
    const a = await shim.start();
    shim.allowSubnet('127.0.0.0/8', []);
    cleanup.push(() => shim.close());
    const warnings: string[] = [];
    const onWarn = (w: Error) => warnings.push(w.name);
    process.on('warning', onWarn);
    cleanup.push(() => void process.off('warning', onWarn));
    const g = (p: string) =>
      `GET ${p} HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${TOKEN}\r\n\r\n`;
    const s = connect(a.port, '127.0.0.1');
    s.on('error', () => {});
    cleanup.push(() => void s.destroy());
    await new Promise((o) => s.once('connect', o));
    s.pause();
    s.write(g('/v2/actor-runs/run1?waitForFinish=60') + g(path).repeat(n));
    await new Promise((o) => setTimeout(o, 400));
    const counts = [...(shim as any).sockets].map((x: any) => x.listenerCount('close') as number);
    await new Promise((o) => setTimeout(o, 50));
    return { warnings, counts };
  }

  it('8 queued record reads add no MaxListenersExceededWarning and at most one listener', async () => {
    const base = await pipelined('/v2/key-value-stores/kvs1/records/K', 0);
    const many = await pipelined('/v2/key-value-stores/kvs1/records/K', 8);
    expect(many.warnings).not.toContain('MaxListenersExceededWarning');
    expect(Math.max(...many.counts) - Math.max(...base.counts)).toBeLessThanOrEqual(1);
  });

  it('30 queued record reads and 30 queued key listings stay under the limit', async () => {
    for (const p of ['/v2/key-value-stores/kvs1/records/K', '/v2/key-value-stores/kvs1/keys']) {
      const r = await pipelined(p, 30);
      expect(r.warnings).not.toContain('MaxListenersExceededWarning');
      expect(Math.max(...r.counts)).toBeLessThanOrEqual(10);
    }
  });

  it('dropBody on 30 requests of one socket leaves one close listener and no warning', async () => {
    const sock = new EventEmitter() as EventEmitter & { destroy(): void; destroyed: boolean };
    sock.destroy = () => void sock.emit('close');
    sock.destroyed = false;
    const warnings: string[] = [];
    const onWarn = (w: Error) => warnings.push(w.name);
    process.on('warning', onWarn);
    cleanup.push(() => void process.off('warning', onWarn));
    const reqs = Array.from({ length: 30 }, () => {
      const q = new EventEmitter() as any;
      q.complete = false;
      q.destroyed = false;
      q.socket = sock;
      q.resume = () => q;
      return q;
    });
    for (const q of reqs) dropBody(q);
    await new Promise((o) => setTimeout(o, 20));
    expect(sock.listenerCount('close')).toBe(1);
    expect(warnings).not.toContain('MaxListenersExceededWarning');
    for (const q of reqs) q.emit('end');
    expect(sock.listenerCount('close')).toBe(0);
  });
});
