/** The shim takes over the Actor's pushes to its default dataset and sends them as segments. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { brotliCompressSync, gzipSync } from 'node:zlib';
import { ApifyClient } from 'apify-client';
import { afterEach, describe, expect, it } from 'vitest';
import { putSegment } from '../src/segments/put.js';
import { SeqStore, type SeqStoreOps } from '../src/segments/seqStore.js';
import { SegmentUploader, type UploadOutcome } from '../src/segments/uploader.js';
import { DatasetPushInterceptor, nestsTooDeep } from '../src/shim/datasetPush.js';
import { ApiShim } from '../src/shim/server.js';
import { startFakeUploadHost, type FakeUploadHost } from './fakeApi.js';

const TOKEN = 'cpr_run_one';
const DS = 'ds1';

function memOps(): SeqStoreOps {
  const files = new Map<string, string>();
  return {
    mkdir: async () => {},
    readFile: async (f) => files.get(f) ?? null,
    writeFile: async (f, d) => void files.set(f, d),
    fsync: async () => {},
    fsyncDir: async () => {},
    rename: async (a, b) => {
      files.set(b, files.get(a));
      files.delete(a);
    },
    rm: async (f) => void files.delete(f),
  };
}

interface Api {
  url: string;
  seen: Array<{ method: string; url: string }>;
  server: Server;
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c();
});

async function fakeApi(): Promise<Api> {
  const a: Api = { url: '', seen: [], server: undefined as never };
  a.server = createServer((req: IncomingMessage, res) => {
    req.resume();
    req.on('end', () => {
      a.seen.push({ method: req.method ?? '', url: req.url ?? '' });
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: { items: [], count: 0 } }));
    });
  });
  await new Promise<void>((r) => a.server.listen(0, '127.0.0.1', r));
  a.url = `http://127.0.0.1:${(a.server.address() as AddressInfo).port}`;
  cleanup.push(async () => {
    a.server.closeAllConnections();
    await new Promise((r) => a.server.close(r));
  });
  return a;
}

interface Rig {
  api: Api;
  host: FakeUploadHost;
  base: string;
  client: ApifyClient;
  canSend: { v: boolean };
  sent: Array<Record<string, unknown>>;
  uploader: SegmentUploader;
  push: DatasetPushInterceptor;
}

async function rig(
  o: {
    uploader?: { upload(s: never): Promise<UploadOutcome> };
    push?: Partial<ConstructorParameters<typeof DatasetPushInterceptor>[0]>;
  } = {}
): Promise<Rig> {
  const api = await fakeApi();
  const host = await startFakeUploadHost(() => Date.now());
  cleanup.push(() => host.close());
  const canSend = { v: true };
  const sent: Array<Record<string, unknown>> = [];
  const uploader: SegmentUploader = new SegmentUploader({
    runId: 'run1',
    epoch: 1,
    datasetId: DS,
    store: new SeqStore('/data', 'run1', 1, memOps()),
    allowLoopbackHttp: true,
    send: (f) => {
      sent.push(f);
      host.handle(f);
      return true;
    },
    canSend: () => canSend.v,
    put: (r) => putSegment(r, { allowLoopbackHttp: true, timeoutMs: 5_000 }),
    now: () => Date.now(),
    sleep: (ms, signal) =>
      new Promise((r) => {
        const t = setTimeout(r, Math.min(ms, 20));
        signal?.addEventListener('abort', () => (clearTimeout(t), r(undefined)), { once: true });
      }),
  });
  host.reply = (m) => uploader.onFrame(m);
  cleanup.push(async () => uploader.close());
  const push = new DatasetPushInterceptor({
    datasetId: DS,
    uploader: o.uploader ?? uploader,
    canSend: () => canSend.v,
    ...o.push,
  });
  const shim = new ApiShim({ host: '127.0.0.1', upstream: api.url, interceptors: [push] });
  const a = await shim.start();
  shim.allowSubnet('127.0.0.0/8', []);
  cleanup.push(() => shim.close());
  const base = `http://127.0.0.1:${a.port}`;
  return {
    api,
    host,
    base,
    client: new ApifyClient({ baseUrl: base, token: TOKEN, maxRetries: 0 }),
    canSend,
    sent,
    uploader,
    push,
  };
}

const post = (r: Rig, body: BodyInit, headers: Record<string, string> = {}, ds = DS, q = '') =>
  fetch(`${r.base}/v2/datasets/${ds}/items${q}`, {
    method: 'POST',
    headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers },
    body,
  });
const posts = (r: Rig) => r.api.seen.filter((s) => s.method === 'POST');
const reports = (r: Rig) => r.sent.filter((f) => f.type === 'segment_report');
const uploads = (r: Rig) => r.sent.filter((f) => f.type === 'segment_upload');
const bytesOf = (s: string) => new Uint8Array(Buffer.from(s));

describe('dataset push interception', () => {
  it('apify-client pushItems becomes one segment; nothing reaches the API', async () => {
    const r = await rig();
    await r.client.dataset(DS).pushItems([{ a: 1 }, { a: 2 }]);
    expect(uploads(r)).toHaveLength(1);
    expect(reports(r)).toHaveLength(1);
    expect(reports(r)[0]).toMatchObject({ itemCount: 2 });
    expect(posts(r)).toHaveLength(0);
  });

  it('a single object is one item; an empty array is 201 with no frames', async () => {
    const r = await rig();
    const one = await post(r, '{"a":1}');
    expect(one.status).toBe(201);
    expect(await one.text()).toBe('');
    expect(one.headers.get('cache-control')).toBe('no-store');
    expect(reports(r)[0]).toMatchObject({ itemCount: 1 });
    const none = await post(r, '[]');
    expect(none.status).toBe(201);
    expect(r.sent).toHaveLength(2);
  });

  it('decodes br and gzip, and refuses zstd with 415', async () => {
    const r = await rig();
    const plain = JSON.stringify([{ a: 'x'.repeat(2000) }]);
    const br = await post(r, new Uint8Array(brotliCompressSync(Buffer.from(plain))), {
      'content-encoding': 'br',
    });
    expect(br.status).toBe(201);
    const gz = await post(r, new Uint8Array(gzipSync(Buffer.from(plain))), {
      'content-encoding': 'gzip',
    });
    expect(gz.status).toBe(201);
    expect(reports(r)).toHaveLength(2);
    const z = await post(r, bytesOf(plain), { 'content-encoding': 'zstd' });
    expect(z.status).toBe(415);
    expect(reports(r)).toHaveLength(2);
    expect(posts(r)).toHaveLength(0);
  });

  it('a body decoding past 9 MiB is 413, and a plain one over it too', async () => {
    const r = await rig();
    const big = Buffer.from('["' + 'a'.repeat(10 * 1024 * 1024) + '"]');
    const gz = await post(r, new Uint8Array(gzipSync(big)), { 'content-encoding': 'gzip' });
    expect(gz.status).toBe(413);
    const plain = await post(r, new Uint8Array(big));
    expect(plain.status).toBe(413);
    expect(r.sent).toHaveLength(0);
  });

  it('refuses bad bodies with 400 invalid-input', async () => {
    const r = await rig();
    const many = '[' + Array.from({ length: 100_001 }, () => '{}').join(',') + ']';
    const bad: Array<[string, string]> = [
      ['too many items', many],
      ['numbers', '[1,2]'],
      ['null', '[null]'],
      ['a bare string', '"x"'],
      ['deep', '[{"a":' + '['.repeat(65) + ']'.repeat(65) + '}]'],
      ['invalid json', '[{"a":'],
    ];
    for (const [name, body] of bad) {
      const res = await post(r, bytesOf(body));
      expect(res.status, name).toBe(400);
      expect(((await res.json()) as { error: { type: string } }).error.type).toBe('invalid-input');
    }
    expect(r.sent).toHaveLength(0);
  });

  it('64 levels are allowed, strings with brackets do not count, an unbalanced closer is refused', () => {
    expect(nestsTooDeep(Buffer.from('['.repeat(64) + ']'.repeat(64)))).toBe(false);
    expect(nestsTooDeep(Buffer.from('['.repeat(65) + ']'.repeat(65)))).toBe(true);
    expect(nestsTooDeep(Buffer.from('["' + '['.repeat(100) + '\\"[" ]'))).toBe(false);
    expect(nestsTooDeep(Buffer.from('[]]'))).toBe(true);
  });

  it('an 8.9 MiB push of incompressible strings is split in order, all reported before the 201', async () => {
    const r = await rig({ push: { encodeLimits: { maxBlocks: 10 } } });
    const items = Array.from({ length: 92 }, (_, i) => ({
      i,
      s: randomBytes(75_000).toString('base64'),
    }));
    const body = JSON.stringify(items);
    expect(body.length).toBeLessThan(9 * 1024 * 1024);
    expect(body.length).toBeGreaterThan(8.5 * 1024 * 1024);
    const res = await post(r, bytesOf(body));
    expect(res.status).toBe(201);
    const reps = reports(r);
    expect(reps.length).toBeGreaterThan(1);
    expect(reps.reduce((n, f) => n + (f.itemCount as number), 0)).toBe(92);
    const seqs = reps.map((f) => f.seq as number);
    expect(seqs).toEqual([...seqs].sort((a, b) => a - b));
    // the stored segments hold the items in push order
    const keys = reps.map((f) => f.key as string);
    const got: number[] = [];
    for (const k of keys) {
      const { gunzipSync } = await import('node:zlib');
      const text = gunzipSync(r.host.stored.get(k)).toString();
      for (const line of text.trim().split('\n')) got.push((JSON.parse(line) as { i: number }).i);
    }
    expect(got).toEqual(items.map((x) => x.i));
  });

  it('forwards other datasets, reads, and a push with a query unchanged in path matching', async () => {
    const r = await rig();
    expect((await post(r, '[{"a":1}]', {}, 'other')).status).toBe(200);
    const get = await fetch(`${r.base}/v2/datasets/${DS}/items`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(get.status).toBe(200);
    const runDs = await fetch(`${r.base}/v2/actor-runs/run1/dataset/items`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '[{"a":1}]',
    });
    expect(runDs.status).toBe(200);
    expect(r.sent).toHaveLength(0);
    expect(posts(r).map((p) => p.url)).toEqual([
      '/v2/datasets/other/items',
      '/v2/actor-runs/run1/dataset/items',
    ]);
    const q = await post(r, '[{"a":1}]', {}, DS, '?foo=bar');
    expect(q.status).toBe(201);
    expect(reports(r)).toHaveLength(1);
  });

  it('read-your-writes: a list after the push is forwarded after the report', async () => {
    const r = await rig();
    await r.client.dataset(DS).pushItems([{ a: 1 }]);
    await r.client.dataset(DS).listItems();
    expect(reports(r)).toHaveLength(1);
    expect(r.api.seen.map((s) => s.method)).toEqual(['GET']);
  });

  it('when not in segment mode the request is forwarded', async () => {
    const r = await rig({ push: { active: () => false } });
    expect((await post(r, '[{"a":1}]')).status).toBe(200);
    expect(r.sent).toHaveLength(0);
    expect(posts(r)).toHaveLength(1);
  });

  it('feature lost mid-run: waits, then 503 retry-after 5; never forwarded', async () => {
    const r = await rig({ push: { featureWaitMs: 60 } });
    r.canSend.v = false;
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(r.sent).toHaveLength(0);
    expect(posts(r)).toHaveLength(0);
  });

  it('a connection that returns within the wait lets the push through', async () => {
    const r = await rig({ push: { featureWaitMs: 5_000 } });
    r.canSend.v = false;
    const p = post(r, '[{"a":1}]');
    setTimeout(() => (r.canSend.v = true), 150);
    expect((await p).status).toBe(201);
  });

  it('3 concurrent pushes are reported in arrival order with increasing seqs', async () => {
    const r = await rig();
    const ps: Array<Promise<Response>> = [];
    for (const n of [1, 2, 3]) {
      ps.push(post(r, JSON.stringify(Array.from({ length: n }, () => ({ k: n })))));
      await new Promise((x) => setTimeout(x, 25));
    }
    expect((await Promise.all(ps)).map((x) => x.status)).toEqual([201, 201, 201]);
    expect(reports(r).map((f) => f.itemCount)).toEqual([1, 2, 3]);
    const seqs = reports(r).map((f) => f.seq as number);
    expect(seqs[0]).toBeLessThan(seqs[1]);
    expect(seqs[1]).toBeLessThan(seqs[2]);
  });

  it('the 33rd queued request is 503 retry-after 1', async () => {
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const stub = {
      upload: async (): Promise<UploadOutcome> => {
        await gate;
        return { ok: true, seq: 1, key: 'k', firstItem: 0, itemCount: 1, created: true };
      },
    };
    const r = await rig({ uploader: stub });
    const ps: Array<Promise<Response>> = [];
    for (let i = 0; i < 33; i++) {
      ps.push(post(r, '[{"a":1}]'));
      await new Promise((x) => setTimeout(x, 5));
    }
    const last = await ps[32];
    expect(last?.status).toBe(503);
    expect(last?.headers.get('retry-after')).toBe('1');
    release();
    const rest = await Promise.all(ps.slice(0, 32));
    expect(rest.every((x) => x.status === 201)).toBe(true);
  });

  it('storage_limit: 403 naming the code, not the key or URL', async () => {
    const r = await rig();
    r.host.storageLimit = true;
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(403);
    const text = await res.text();
    expect(JSON.parse(text)).toEqual({
      error: {
        type: 'storage-refused',
        message: 'dataset items could not be stored (storage_limit)',
      },
    });
    expect(text).not.toContain(r.host.url);
    expect(posts(r)).toHaveLength(0);
  });

  it('not_lease_holder: 503', async () => {
    const r = await rig();
    r.host.leaseEpoch = 2;
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(503);
    expect(posts(r)).toHaveLength(0);
  });

  it('no request to the grant URL carries content-encoding, whatever the Actor sent', async () => {
    const r = await rig();
    const res = await post(r, new Uint8Array(gzipSync(Buffer.from('[{"a":1}]'))), {
      'content-encoding': 'gzip',
    });
    expect(res.status).toBe(201);
    expect(r.host.hits.length).toBeGreaterThan(0);
    for (const h of r.host.hits)
      expect(h.rawHeaders.map((x) => x.toLowerCase())).not.toContain('content-encoding');
  });
});
