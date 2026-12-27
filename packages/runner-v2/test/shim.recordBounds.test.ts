/** Bounds of the record interceptor: key listings, the run's shared counter, abort on close, the body copy. */
import { createServer, request, type IncomingMessage, type Server } from 'node:http';
import { connect, createServer as netServer, type AddressInfo, type Socket } from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { BucketClient } from '../src/bucket/client.js';
import { BucketCredentials } from '../src/config.js';
import { DatasetPushInterceptor, HeldBytes, RunHeld } from '../src/shim/datasetPush.js';
import {
  KvRecordsInterceptor,
  type KvRecordsOptions,
  type RecordStore,
} from '../src/shim/kvRecords.js';
import { ApiShim, type ShimInterceptor } from '../src/shim/server.js';
import { onSocketClose } from '../src/shim/socketClose.js';
import { startFakeS3 } from './fakeS3.js';

const TOKEN = 'cpr_run_one';
const WS = 'ws1';
const KVS = 'kvs1';
const PREFIX = `${WS}/key-value-stores/${KVS}/records/`;

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(f: () => boolean, ms = 3000): Promise<void> {
  for (let i = 0; i < ms / 10 && !f(); i++) await sleep(10);
}

async function rig(
  o: Partial<KvRecordsOptions> = {},
  wrap: (b: BucketClient) => RecordStore = (b) => b,
  extra: () => ShimInterceptor[] = () => []
) {
  const s3 = await startFakeS3('my-bucket');
  cleanup.push(() => s3.close());
  const api: Server = createServer((req: IncomingMessage, res) => {
    req.resume();
    res.end('{}');
  });
  await new Promise<void>((r) => api.listen(0, '127.0.0.1', r));
  cleanup.push(async () => {
    api.closeAllConnections();
    await new Promise((r) => api.close(r));
  });
  const bucket = new BucketClient({
    endpoint: s3.endpoint,
    bucket: 'my-bucket',
    region: 'auto',
    pathStyle: true,
    credentials: new BucketCredentials('fake-key-id', 'fake-secret-for-tests-only'),
  });
  cleanup.push(() => bucket.destroy());
  const kv = new KvRecordsInterceptor({
    storeId: KVS,
    runId: 'run1',
    workspaceId: WS,
    token: TOKEN,
    store: wrap(bucket),
    ...o,
  });
  const shim = new ApiShim({
    host: '127.0.0.1',
    upstream: `http://127.0.0.1:${(api.address() as AddressInfo).port}`,
    interceptors: [...extra(), kv],
  });
  const a = await shim.start();
  shim.allowSubnet('127.0.0.0/8', []);
  cleanup.push(() => shim.close());
  return { bucket, kv, s3, base: `http://127.0.0.1:${a.port}`, shim };
}

const call = (base: string, method: string, path: string, body?: string | Buffer) =>
  fetch(`${base}${path}`, {
    method,
    headers: { authorization: `Bearer ${TOKEN}` },
    ...(body ? { body } : {}),
  });

describe('key listing is charged like a record read', () => {
  it('answers 503 past the read slots, and the slot comes back after the answer', async () => {
    const held = new HeldBytes();
    let unblock: () => void = () => {};
    const gate = new Promise<void>((r) => (unblock = r));
    const r = await rig({ testing: { held, maxReads: 1 } }, (b) => ({
      put: (k, body, t, o) => b.put(k, body, t, o),
      getObject: (k, o) => b.getObject(k, o),
      head: (k, o) => b.head(k, o),
      delete: (k, o) => b.delete(k, o),
      listPage: async (p, o) => {
        await gate;
        return b.listPage(p, o);
      },
    }));
    const first = call(r.base, 'GET', `/v2/key-value-stores/${KVS}/keys`);
    await until(() => held.used > 0);
    expect(held.used).toBe(1000 * 1024 + 64 * 1024);
    const second = await call(r.base, 'GET', `/v2/key-value-stores/${KVS}/keys`);
    expect(second.status).toBe(503);
    unblock();
    expect((await first).status).toBe(200);
    await until(() => held.used === 0);
    expect(held.used).toBe(0);
    expect((await call(r.base, 'GET', `/v2/key-value-stores/${KVS}/keys`)).status).toBe(200);
  });

  it('answers 503 past the held budget, and holds nothing then', async () => {
    const held = new HeldBytes(512 * 1024);
    const r = await rig({ testing: { held } });
    const res = await call(r.base, 'GET', `/v2/key-value-stores/${KVS}/keys`);
    expect(res.status).toBe(503);
    expect(held.used).toBe(0);
    // a small limit fits
    const ok = await call(r.base, 'GET', `/v2/key-value-stores/${KVS}/keys?limit=10`);
    expect(ok.status).toBe(200);
    await ok.arrayBuffer();
    await until(() => held.used === 0);
    expect(held.used).toBe(0);
  });

  it('gives the charge back when the client is gone before the answer', async () => {
    const held = new HeldBytes();
    let unblock: () => void = () => {};
    const gate = new Promise<void>((r) => (unblock = r));
    const r = await rig({ testing: { held } }, (b) => ({
      put: (k, body, t, o) => b.put(k, body, t, o),
      getObject: (k, o) => b.getObject(k, o),
      head: (k, o) => b.head(k, o),
      delete: (k, o) => b.delete(k, o),
      listPage: async (p, o) => {
        await gate;
        return b.listPage(p, o);
      },
    }));
    const ctl = new AbortController();
    const p = fetch(`${r.base}/v2/key-value-stores/${KVS}/keys`, {
      headers: { authorization: `Bearer ${TOKEN}` },
      signal: ctl.signal,
    }).catch(() => undefined);
    await until(() => held.used > 0);
    ctl.abort();
    await p;
    unblock();
    await until(() => held.used === 0);
    expect(held.used).toBe(0);
  });

  it('answers 503, not a complete listing, for a truncated page with no items', async () => {
    const r = await rig({}, (b) => ({
      put: (k, body, t, o) => b.put(k, body, t, o),
      getObject: (k, o) => b.getObject(k, o),
      head: (k, o) => b.head(k, o),
      delete: (k, o) => b.delete(k, o),
      listPage: () => Promise.resolve({ items: [], truncated: true }),
    }));
    const res = await call(r.base, 'GET', `/v2/key-value-stores/${KVS}/keys`);
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBeTruthy();
  });
});

describe('the run counter is shared with its dataset pushes', () => {
  it('20 MiB of pushes in flight make a record read answer 503', async () => {
    const runHeld = new RunHeld();
    const held = new HeldBytes();
    const never = new Promise<never>(() => {});
    const push = new DatasetPushInterceptor({
      datasetId: 'ds1',
      runId: 'run1',
      token: TOKEN,
      uploader: { upload: () => never },
      canSend: () => true,
      runHeld,
      testing: { held, deadlineMs: 20_000 },
    });
    const r = await rig(
      { runHeld, testing: { held } },
      (b) => b,
      () => [push]
    );
    await r.bucket.put(`${PREFIX}SMALL`, Buffer.alloc(9 * 1024 * 1024, 1), 'text/plain');
    const first = await call(r.base, 'GET', `/v2/key-value-stores/${KVS}/records/SMALL`);
    expect(first.status).toBe(200);
    await first.arrayBuffer();
    await until(() => held.used === 0);
    const item = JSON.stringify([{ a: 'x'.repeat(6 * 1024 * 1024) }]);
    const sent = [0, 1].map(() =>
      call(r.base, 'POST', '/v2/datasets/ds1/items', item)
        .then(() => undefined)
        .catch(() => undefined)
    );
    await until(() => runHeld.used > 11 * 1024 * 1024);
    expect(runHeld.used).toBeGreaterThan(11 * 1024 * 1024);
    const res = await call(r.base, 'GET', `/v2/key-value-stores/${KVS}/records/SMALL`);
    expect(res.status).toBe(503);
    void sent;
  }, 20_000);
});

describe('close() aborts what is in flight', () => {
  it('an in-flight PUT is aborted and no object lands', async () => {
    let seen: AbortSignal | undefined;
    const r = await rig({}, (b) => ({
      put: (_k, _b, _t, o) =>
        new Promise<void>((_res, rej) => {
          seen = o?.signal;
          o?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        }),
      getObject: (k, o) => b.getObject(k, o),
      head: (k, o) => b.head(k, o),
      delete: (k, o) => b.delete(k, o),
      listPage: (p, o) => b.listPage(p, o),
    }));
    const p = call(r.base, 'PUT', `/v2/key-value-stores/${KVS}/records/K`, 'hello').catch(
      () => undefined
    );
    await until(() => seen !== undefined);
    expect(seen).toBeDefined();
    expect(seen.aborted).toBe(false);
    r.kv.close();
    expect(seen.aborted).toBe(true);
    await p;
    await expect(r.bucket.head(`${PREFIX}K`)).rejects.toMatchObject({ code: 'not_found' });
  });

  it('an in-flight object read is aborted', async () => {
    let seen: AbortSignal | undefined;
    const held = new HeldBytes();
    const r = await rig({ testing: { held } }, (b) => ({
      put: (k, body, t, o) => b.put(k, body, t, o),
      getObject: (_k, o) =>
        new Promise((_res, rej) => {
          seen = o?.signal;
          o?.signal?.addEventListener('abort', () => rej(new Error('aborted')), { once: true });
        }),
      head: () => Promise.resolve({ size: 5 }),
      delete: (k, o) => b.delete(k, o),
      listPage: (p, o) => b.listPage(p, o),
    }));
    const p = call(r.base, 'GET', `/v2/key-value-stores/${KVS}/records/K`).catch(() => undefined);
    await until(() => seen !== undefined);
    r.kv.close();
    expect(seen.aborted).toBe(true);
    await p;
    await until(() => held.used === 0);
    expect(held.used).toBe(0);
  });
});

describe('the real bucket client honours the abort signal on a read', () => {
  it('aborting mid-body rejects at once and nothing more is read', async () => {
    const r = await rig();
    r.s3.objects.set(`${PREFIX}SLOW`, Buffer.alloc(200_000, 7));
    r.s3.slowGet = { chunk: 1000, gapMs: 20 };
    const ctl = new AbortController();
    const t0 = Date.now();
    const p = r.bucket.getObject(`${PREFIX}SLOW`, { maxBytes: 200_000, signal: ctl.signal });
    const settled = p.then(
      () => 'ok',
      () => 'rejected'
    );
    await until(() => r.s3.sent >= 3000);
    ctl.abort();
    expect(await settled).toBe('rejected');
    expect(Date.now() - t0).toBeLessThan(2000);
    const at = r.s3.sent;
    await sleep(150);
    expect(r.s3.sent - at).toBeLessThanOrEqual(2000);
    expect(r.s3.sent).toBeLessThan(200_000);
  });

  it('closing the interceptor mid-GET aborts the request', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held } });
    r.s3.objects.set(`${PREFIX}SLOW`, Buffer.alloc(200_000, 7));
    r.s3.slowGet = { chunk: 1000, gapMs: 20 };
    const p = call(r.base, 'GET', `/v2/key-value-stores/${KVS}/records/SLOW`).catch(
      () => undefined
    );
    await until(() => r.s3.sent >= 3000);
    r.kv.close();
    await sleep(100);
    const at = r.s3.sent;
    await sleep(150);
    expect(r.s3.sent - at).toBeLessThanOrEqual(2000);
    expect(r.s3.sent).toBeLessThan(200_000);
    await p;
    await until(() => held.used === 0);
    expect(held.used).toBe(0);
  });
});

describe('the body copy is charged', () => {
  const put = (base: string, parts: Buffer[], gap: number) =>
    new Promise<number>((resolve, reject) => {
      const u = new URL(base);
      const req = request(
        {
          host: u.hostname,
          port: u.port,
          method: 'PUT',
          path: `/v2/key-value-stores/${KVS}/records/C`,
          headers: {
            authorization: `Bearer ${TOKEN}`,
            'content-length': String(parts.reduce((n, p) => n + p.length, 0)),
          },
        },
        (res) => {
          res.resume();
          res.on('end', () => resolve(res.statusCode ?? 0));
        }
      );
      req.on('error', reject);
      void (async () => {
        for (const p of parts) {
          req.write(p);
          await sleep(gap);
        }
        req.end();
      })();
    });

  it('a single chunk is not copied: its bytes are charged once', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held } });
    expect(await put(r.base, [Buffer.alloc(10_000, 1)], 0)).toBe(201);
    expect(held.peak).toBe(10_000 + 64);
    expect(held.used).toBe(0);
  });

  it('several chunks are charged once while they are joined (the copy is not charged), then given back', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held } });
    const parts = [Buffer.alloc(5000, 1), Buffer.alloc(5000, 2)];
    expect(await put(r.base, parts, 80)).toBe(201);
    expect(held.peak).toBeLessThan(2 * 10_000);
    expect(held.used).toBe(0);
    expect((await r.bucket.getObject(`${PREFIX}C`)).body.length).toBe(10_000);
  });

  it('503 when the chunks do not fit, and nothing stays held', async () => {
    const held = new HeldBytes(8_000);
    const r = await rig({ testing: { held } });
    const parts = [Buffer.alloc(5000, 1), Buffer.alloc(5000, 2)];
    expect(await put(r.base, parts, 80)).toBe(503);
    expect(held.used).toBe(0);
  });

  it('two concurrent full 9 MiB dataset pushes both fit the run budget', async () => {
    const runHeld = new RunHeld();
    const held = new HeldBytes();
    const never = new Promise<never>(() => {});
    const push = new DatasetPushInterceptor({
      datasetId: 'ds1',
      runId: 'run1',
      token: TOKEN,
      uploader: { upload: () => never },
      canSend: () => true,
      runHeld,
      testing: { held, deadlineMs: 20_000 },
    });
    const r = await rig(
      { runHeld, testing: { held } },
      (b) => b,
      () => [push]
    );
    const body = Buffer.from(JSON.stringify([{ a: 'x'.repeat(9 * 1024 * 1024 - 100) }]));
    const statuses: number[] = [];
    const send = () =>
      new Promise<void>((resolve) => {
        const u = new URL(r.base);
        const req = request(
          {
            host: u.hostname,
            port: u.port,
            method: 'POST',
            path: '/v2/datasets/ds1/items',
            headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
          },
          (res) => {
            statuses.push(res.statusCode ?? 0);
            res.resume();
            resolve();
          }
        );
        req.on('error', () => resolve());
        void (async () => {
          for (let i = 0; i < body.length; i += 256 * 1024) {
            req.write(body.subarray(i, i + 256 * 1024));
            await sleep(1);
          }
          req.end();
        })();
      });
    void send();
    void send();
    await until(() => runHeld.used > 17 * 1024 * 1024 || statuses.length > 0, 15_000);
    await sleep(300);
    expect(statuses).toEqual([]);
    expect(runHeld.used).toBeGreaterThan(17 * 1024 * 1024);
    expect(runHeld.used).toBeLessThanOrEqual(20 * 1024 * 1024);
  }, 30_000);

  it('a record read holds exactly its size, and the body is intact', async () => {
    const held = new HeldBytes();
    const r = await rig({ testing: { held } });
    const big = Buffer.alloc(3 * 1024 * 1024);
    for (let i = 0; i < big.length; i++) big[i] = i % 251;
    await r.bucket.put(`${PREFIX}R`, big, 'application/octet-stream');
    const res = await call(r.base, 'GET', `/v2/key-value-stores/${KVS}/records/R`);
    expect(res.status).toBe(200);
    expect(Buffer.from(await res.arrayBuffer()).equals(big)).toBe(true);
    await until(() => held.used === 0);
    expect(held.peak).toBe(big.length + 64);
  });
});

describe('onSocketClose', () => {
  async function pair() {
    const server = netServer();
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const accepted = new Promise<Socket>((r) => server.once('connection', r));
    const client = connect((server.address() as AddressInfo).port, '127.0.0.1');
    const sock = await accepted;
    cleanup.push(() => {
      client.destroy();
      sock.destroy();
      server.close();
    });
    return { sock, client };
  }

  it('runs the callback when the socket is already closed', async () => {
    const { sock } = await pair();
    sock.destroy();
    await new Promise((r) => sock.once('close', r));
    let ran = 0;
    onSocketClose(sock, () => ran++);
    await sleep(5);
    expect(ran).toBe(1);
  });

  it('runs a callback added while the close callbacks run', async () => {
    const { sock } = await pair();
    let late = 0;
    onSocketClose(sock, () => {
      onSocketClose(sock, () => late++);
    });
    sock.destroy();
    await until(() => late > 0, 500);
    expect(late).toBe(1);
  });
});
