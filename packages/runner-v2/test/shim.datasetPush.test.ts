/** The shim takes over the Actor's pushes to its default dataset and sends them as segments. */
import { createServer, type IncomingMessage, type Server } from 'node:http';
import { connect, type AddressInfo } from 'node:net';
import { randomBytes } from 'node:crypto';
import { brotliCompressSync, constants as zc, gzipSync } from 'node:zlib';
import { ApifyClient } from 'apify-client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { putSegment } from '../src/segments/put.js';
import { SeqStore, type SeqStoreOps } from '../src/segments/seqStore.js';
import { SegmentUploader, type UploadOutcome } from '../src/segments/uploader.js';
import {
  DatasetPushInterceptor,
  HeldBytes,
  scanBody,
  processHeld,
} from '../src/shim/datasetPush.js';
import { RUNNER_FRAME_CAP_BYTES } from '@crawlee-cloud/runner-protocol';
import { ApiShim, sendResponse } from '../src/shim/server.js';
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
    workspaceId: host.workspaceId,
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
    runId: 'run1',
    token: TOKEN,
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
    expect(none.headers.get('cache-control')).toBeNull();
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
    expect(scanBody(Buffer.from('['.repeat(64) + ']'.repeat(64))).tooDeep).toBe(false);
    expect(scanBody(Buffer.from('['.repeat(65) + ']'.repeat(65))).tooDeep).toBe(true);
    expect(scanBody(Buffer.from('["' + '['.repeat(100) + '\\"[" ]')).tooDeep).toBe(false);
    expect(scanBody(Buffer.from('[]]')).tooDeep).toBe(true);
  });

  it('an 8.9 MiB push of incompressible strings is split in order, all reported before the 201', async () => {
    const r = await rig({ push: { testing: { encodeLimits: { maxBlocks: 10 } } } });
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
    const runDs = await fetch(`${r.base}/v2/actor-runs/other-run/dataset/items`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '[{"a":1}]',
    });
    expect(runDs.status).toBe(200);
    expect(r.sent).toHaveLength(0);
    expect(posts(r).map((p) => p.url)).toEqual([
      '/v2/datasets/other/items',
      '/v2/actor-runs/other-run/dataset/items',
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

  it('feature lost mid-run: waits, then 503 retry-after 5; never forwarded', async () => {
    const r = await rig({ push: { testing: { deadlineMs: 200 } } });
    r.canSend.v = false;
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('5');
    expect(((await res.json()) as { error: { type: string } }).error.type).toBe(
      'service-unavailable'
    );
    expect(r.sent).toHaveLength(0);
    expect(posts(r)).toHaveLength(0);
  });

  it('a connection that returns within the wait lets the push through', async () => {
    const r = await rig();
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

  it('storage_limit: 402 plan-limit-reached, not the key or URL', async () => {
    const r = await rig();
    r.host.storageLimit = true;
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(402);
    const text = await res.text();
    const body = JSON.parse(text) as { error: { type: string; message: string } };
    expect(body.error.type).toBe('plan-limit-reached');
    expect(body.error.message).toMatch(/storage/i);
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

const okOutcome = (): UploadOutcome => ({
  ok: true,
  seq: 1,
  key: 'k',
  firstItem: 0,
  itemCount: 1,
  created: true,
});

/** An uploader whose calls wait for `release()`; counts calls and the most that ran at once. */
function gated() {
  let open: () => void = () => {};
  let gate = new Promise<void>((r) => (open = r));
  const st = { calls: 0, running: 0, maxRunning: 0, finished: 0 };
  const stub = {
    upload: async (): Promise<UploadOutcome> => {
      st.calls++;
      st.running++;
      st.maxRunning = Math.max(st.maxRunning, st.running);
      await gate;
      st.running--;
      st.finished++;
      return okOutcome();
    },
  };
  return {
    stub,
    st,
    release: () => open(),
    rearm: () => (gate = new Promise<void>((r) => (open = r))),
  };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe('dataset push: whose request', () => {
  it('a request without the run token, or with another, is forwarded', async () => {
    const r = await rig();
    const none = await fetch(`${r.base}/v2/datasets/${DS}/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[{"a":1}]',
    });
    expect(none.status).toBe(200);
    const other = await post(r, '[{"a":1}]', { authorization: 'Bearer cpr_other' });
    expect(other.status).toBe(200);
    const otherQ = await fetch(`${r.base}/v2/datasets/${DS}/items?token=cpr_other`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[{"a":1}]',
    });
    expect(otherQ.status).toBe(200);
    expect(r.sent).toHaveLength(0);
    expect(posts(r)).toHaveLength(3);
  });

  it('the run token in the header or in ?token= is taken', async () => {
    const r = await rig();
    expect((await post(r, '[{"a":1}]')).status).toBe(201);
    const q = await fetch(`${r.base}/v2/datasets/${DS}/items?token=${TOKEN}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '[{"a":1}]',
    });
    expect(q.status).toBe(201);
    expect(reports(r)).toHaveLength(2);
    expect(posts(r)).toHaveLength(0);
  });

  it('a header with another token wins over ?token= for the run', async () => {
    const r = await rig();
    const res = await post(
      r,
      '[{"a":1}]',
      { authorization: 'Bearer cpr_other' },
      DS,
      `?token=${TOKEN}`
    );
    expect(res.status).toBe(200);
    expect(r.sent).toHaveLength(0);
  });
});

describe('dataset push: order, deadline, close', () => {
  it('a push that fails early does not let the one behind it overtake the one ahead', async () => {
    const g = gated();
    const r = await rig({ uploader: g.stub });
    const z = post(r, '[{"z":1}]');
    await wait(60);
    const a = await post(r, '[{"a":1}]', { 'content-encoding': 'zstd' });
    expect(a.status).toBe(415);
    const b = post(r, '[{"b":1}]');
    await wait(120);
    expect(g.st.calls).toBe(1);
    g.release();
    expect((await z).status).toBe(201);
    expect((await b).status).toBe(201);
    expect(g.st.calls).toBe(2);
    expect(g.st.maxRunning).toBe(1);
  });

  it('a client that went away while queued is never uploaded', async () => {
    const g = gated();
    const r = await rig({ uploader: g.stub });
    const z = post(r, '[{"z":1}]');
    await wait(60);
    const ac = new AbortController();
    const a = fetch(`${r.base}/v2/datasets/${DS}/items`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '[{"a":1}]',
      signal: ac.signal,
    }).catch(() => null);
    await wait(80);
    ac.abort();
    await wait(80);
    g.release();
    expect((await z).status).toBe(201);
    await a;
    await r.push.idle();
    expect(g.st.calls).toBe(1);
  });

  it('a push past its deadline in the queue is 503 retry-after 5 and never uploaded', async () => {
    const g = gated();
    const r = await rig({ uploader: g.stub, push: { testing: { deadlineMs: 150 } } });
    const z = post(r, '[{"z":1}]');
    await wait(60);
    const a = await post(r, '[{"a":1}]');
    expect(a.status).toBe(503);
    expect(a.headers.get('retry-after')).toBe('5');
    g.release();
    await z;
    await r.push.idle();
    expect(g.st.calls).toBe(1);
  });

  it('idle() resolves only when nothing is queued or in flight', async () => {
    const g = gated();
    const r = await rig({ uploader: g.stub });
    await r.push.idle();
    const z = post(r, '[{"z":1}]');
    await wait(60);
    let idle = false;
    void r.push.idle().then(() => (idle = true));
    await wait(80);
    expect(idle).toBe(false);
    g.release();
    await z;
    await r.push.idle();
    expect(idle).toBe(true);
  });

  it('close() answers the queued 503 without uploading, and wakes a feature wait', async () => {
    const g = gated();
    const r = await rig({ uploader: g.stub });
    const z = post(r, '[{"z":1}]');
    await wait(60);
    const a = post(r, '[{"a":1}]');
    await wait(60);
    r.push.close();
    const ares = await a;
    expect(ares.status).toBe(503);
    g.release();
    await z;
    expect(g.st.calls).toBe(1);
    expect((await post(r, '[{"c":1}]')).status).toBe(503);

    const r2 = await rig();
    r2.canSend.v = false;
    const w = post(r2, '[{"a":1}]');
    await wait(80);
    r2.push.close();
    const t0 = Date.now();
    expect((await w).status).toBe(503);
    expect(Date.now() - t0).toBeLessThan(1_000);
    expect(r2.sent).toHaveLength(0);
  });

  it('onLeaseLost is called when the uploader reports the lease gone', async () => {
    const onLeaseLost = vi.fn();
    const r = await rig({
      uploader: { upload: async () => ({ ok: false, leaseLost: true }) },
      push: { onLeaseLost },
    });
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(503);
    expect(onLeaseLost).toHaveBeenCalledTimes(1);
  });
});

describe('dataset push: refusals', () => {
  const refuse = (code: string) => ({
    upload: async (): Promise<UploadOutcome> => ({ ok: false, code }),
  });

  it('runner-side faults are 503 retry-after 30 and reported to onFault', async () => {
    for (const code of ['seq_exhausted', 'refused_address', 'invalid_grant', 'seq_store']) {
      const onFault = vi.fn();
      const r = await rig({ uploader: refuse(code), push: { onFault } });
      const res = await post(r, '[{"a":1}]');
      expect(res.status, code).toBe(503);
      expect(res.headers.get('retry-after'), code).toBe('30');
      expect(onFault).toHaveBeenCalledWith(code);
    }
  });

  it('report_timeout is 503 retry-after 30', async () => {
    const r = await rig({ uploader: refuse('report_timeout') });
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(503);
    expect(res.headers.get('retry-after')).toBe('30');
  });

  it('invalid_upload and frame_too_large are 500 internal-error', async () => {
    for (const code of ['invalid_upload', 'frame_too_large']) {
      const r = await rig({ uploader: refuse(code) });
      const res = await post(r, '[{"a":1}]');
      expect(res.status, code).toBe(500);
      expect(((await res.json()) as { error: { type: string } }).error.type).toBe('internal-error');
    }
  });
});

describe('dataset push: memory', () => {
  it('queued bodies never hold more than the cap; the rest are 503 retry-after 1', async () => {
    const g = gated();
    const held = new HeldBytes(2_500_000);
    const r = await rig({ uploader: g.stub, push: { testing: { held } } });
    const body = JSON.stringify([{ s: 'a'.repeat(1_000_000) }]);
    const ps: Array<Promise<Response>> = [];
    for (let i = 0; i < 6; i++) {
      ps.push(post(r, bytesOf(body)));
      await wait(40);
    }
    await wait(150);
    const early = [];
    for (const p of ps) early.push(await Promise.race([p, wait(1).then(() => null)]));
    const refused = early.filter((x) => x && x.status === 503);
    expect(refused.length).toBeGreaterThan(0);
    for (const x of refused) expect(x?.headers.get('retry-after')).toBe('1');
    g.release();
    await Promise.all(ps);
    expect(held.peak).toBeLessThanOrEqual(2_500_000);
    expect(held.used).toBe(0);
  });

  it('the held count is shared by every interceptor in the process', async () => {
    const g1 = gated();
    const g2 = gated();
    const r1 = await rig({ uploader: g1.stub });
    const r2 = await rig({ uploader: g2.stub });
    const before = processHeld.used;
    const body = bytesOf(JSON.stringify([{ s: 'a'.repeat(1_000_000) }]));
    const p1 = post(r1, body);
    const p2 = post(r2, body);
    await wait(250);
    expect(processHeld.used - before).toBeGreaterThanOrEqual(2_000_000);
    g1.release();
    g2.release();
    await Promise.all([p1, p2]);
    expect(processHeld.used).toBe(before);
  });

  it('a body over the item cap is refused before JSON.parse sees it', async () => {
    const r = await rig();
    const spy = vi.spyOn(JSON, 'parse');
    try {
      const many = '[' + Array.from({ length: 100_001 }, () => '{"z":1}').join(',') + ']';
      const res = await post(r, bytesOf(many));
      expect(res.status).toBe(400);
      expect(
        spy.mock.calls.some((c) => typeof c[0] === 'string' && c[0].startsWith('[{"z":1}'))
      ).toBe(false);
      const ok = '[' + Array.from({ length: 100_000 }, () => '{"z":1}').join(',') + ']';
      expect((await post(r, bytesOf(ok))).status).toBe(201);
    } finally {
      spy.mockRestore();
    }
  });
});

describe("dataset push: the host's push route", () => {
  it('a compressed body over 9 MiB is 413, even when it decodes to less', async () => {
    const r = await rig();
    const raw = randomBytes(9 * 1024 * 1024 - 100);
    const gz = new Uint8Array(gzipSync(raw, { level: 0 }));
    expect(gz.length).toBeGreaterThan(9 * 1024 * 1024);
    const res = await post(r, gz, { 'content-encoding': 'gzip' });
    expect(res.status).toBe(413);
    expect(r.sent).toHaveLength(0);
  });

  it('a brotli window over 2^22 is 413; the default window is taken', async () => {
    const r = await rig();
    const plain = Buffer.from(JSON.stringify([{ a: 'x'.repeat(2000) }]));
    const big = brotliCompressSync(plain, { params: { [zc.BROTLI_PARAM_LGWIN]: 24 } });
    const res = await post(r, new Uint8Array(big), { 'content-encoding': 'br' });
    expect(res.status).toBe(413);
    const small = brotliCompressSync(plain, { params: { [zc.BROTLI_PARAM_LGWIN]: 22 } });
    expect((await post(r, new Uint8Array(small), { 'content-encoding': 'br' })).status).toBe(201);
  });

  it('a UTF-8 byte order mark is stripped', async () => {
    const r = await rig();
    const res = await post(r, new Uint8Array(Buffer.from('﻿[{"a":1}]')));
    expect(res.status).toBe(201);
    expect(reports(r)).toHaveLength(1);
  });

  it('a worst-case 9 MiB push is one segment under the default limits', async () => {
    const r = await rig();
    const strings = Array.from({ length: 118 }, (_, i) => ({
      i,
      s: randomBytes(57_000).toString('base64'),
    }));
    const body = JSON.stringify(strings);
    expect(body.length).toBeGreaterThan(8.5 * 1024 * 1024);
    expect(body.length).toBeLessThanOrEqual(9 * 1024 * 1024);
    expect((await post(r, bytesOf(body))).status).toBe(201);
    expect(reports(r)).toHaveLength(1);
    const nums = Array.from({ length: 300 }, () => ({
      n: Array.from({ length: 1400 }, () => Math.random() * 1e20),
    }));
    const nbody = JSON.stringify(nums);
    expect(nbody.length).toBeLessThanOrEqual(9 * 1024 * 1024);
    expect((await post(r, bytesOf(nbody))).status).toBe(201);
    expect(reports(r)).toHaveLength(2);
  });
});

describe('dataset push: which paths', () => {
  it('other spellings (case, a suffix) are forwarded; an unreserved escape is taken', async () => {
    const r = await rig();
    for (const p of [`/v2/datasets/DS1/items`, `/v2/datasets/${DS};x/items`]) {
      const res = await fetch(`${r.base}${p}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
        body: '[{"a":1}]',
      });
      expect(res.status, p).toBe(200);
    }
    expect(r.sent).toHaveLength(0);
    expect((await post(r, '[{"a":1}]', {}, 'ds%31')).status).toBe(201);
    expect((await post(r, '[{"a":1}]', {}, DS, '?x=1')).status).toBe(201);
    expect((await post(r, '[{"a":1}]', {}, 'ds1%2Fitems')).status).toBe(400);
    expect(reports(r)).toHaveLength(2);
  });
});

describe('sendResponse', () => {
  it('stops at once when the client is gone mid-body', async () => {
    let cancelled = false;
    let pulls = 0;
    const body = new ReadableStream<Uint8Array>({
      pull(c) {
        pulls++;
        c.enqueue(new Uint8Array(1_000_000));
      },
      cancel() {
        cancelled = true;
      },
    });
    const intercept = { beforeForward: () => new Response(body, { status: 200 }) };
    const api = await fakeApi();
    const shim = new ApiShim({ host: '127.0.0.1', upstream: api.url, interceptors: [intercept] });
    const a = await shim.start();
    shim.allowSubnet('127.0.0.0/8', []);
    cleanup.push(() => shim.close());
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${a.port}/v2/x`, { signal: ac.signal });
    const reader = res.body.getReader();
    await reader.read();
    ac.abort();
    await wait(300);
    expect(cancelled).toBe(true);
    expect(pulls).toBeGreaterThan(0);
    expect(typeof sendResponse).toBe('function');
  });
});

describe('dataset push: fix round 2', () => {
  const rawPost = (r: Rig, headers: Record<string, string>, q = '') =>
    fetch(`${r.base}/v2/datasets/${DS}/items${q}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: '[{"a":1}]',
    });

  it('N1: many pushes leave no waiter behind', async () => {
    const r = await rig();
    for (let i = 0; i < 25; i++) expect((await post(r, '[{"a":1}]')).status).toBe(201);
    await r.push.idle();
    expect(r.push.waiting()).toBe(0);
  });

  it('per-run cap: one run cannot take more than its share while another still can', async () => {
    const shared = new HeldBytes(100_000_000);
    const gA = gated();
    const gB = gated();
    const a = await rig({
      uploader: gA.stub,
      push: { testing: { held: shared, maxHeldPerRun: 2_500_000 } },
    });
    const b = await rig({
      uploader: gB.stub,
      push: { testing: { held: shared, maxHeldPerRun: 2_500_000 } },
    });
    const body = bytesOf(JSON.stringify([{ s: 'a'.repeat(1_000_000) }]));
    const pa: Array<Promise<Response>> = [];
    for (let i = 0; i < 3; i++) {
      pa.push(post(a, body));
      await wait(60);
    }
    const third = await Promise.race([pa[2], wait(300).then(() => null)]);
    expect(third?.status).toBe(503);
    expect(third?.headers.get('retry-after')).toBe('1');
    const pb = post(b, body);
    await wait(150);
    expect(gB.st.calls).toBe(1);
    gA.release();
    gB.release();
    expect((await pb).status).toBe(201);
    await Promise.all(pa);
    await a.push.idle();
    expect(shared.used).toBe(0);
  });

  it('a body still trickling at the deadline is cut, its bytes released, and answered 408', async () => {
    const held = new HeldBytes(50_000_000);
    const r = await rig({ push: { testing: { held, deadlineMs: 300, bodyIdleMs: 10_000 } } });
    const port = Number(new URL(r.base).port);
    const sock = connect(port, '127.0.0.1');
    cleanup.push(async () => void sock.destroy());
    let got = '';
    sock.on('data', (d) => (got += String(d)));
    sock.on('error', () => {});
    sock.write(
      `POST /v2/datasets/${DS}/items HTTP/1.1\r\nhost: x\r\nauthorization: Bearer ${TOKEN}\r\n` +
        `content-type: application/json\r\ncontent-length: 1000000\r\n\r\n[`
    );
    const t0 = Date.now();
    const tick = setInterval(() => sock.write(' '), 40);
    cleanup.push(async () => clearInterval(tick));
    await wait(150);
    expect(held.used).toBeGreaterThan(0);
    while (!got.includes('408') && Date.now() - t0 < 3_000) await wait(30);
    clearInterval(tick);
    expect(got).toContain(' 408 ');
    expect(Date.now() - t0).toBeLessThan(2_000);
    await r.push.idle();
    expect(held.used).toBe(0);
  });

  it('N2: a raw header token, an empty header and a Basic header with ?token= are the run token', async () => {
    const r = await rig();
    expect((await rawPost(r, { authorization: TOKEN })).status).toBe(201);
    expect((await rawPost(r, { authorization: '' }, `?token=${TOKEN}`)).status).toBe(201);
    expect((await rawPost(r, { authorization: 'Basic abc' }, `?token=${TOKEN}`)).status).toBe(201);
    expect((await rawPost(r, { authorization: 'bearer ' + TOKEN })).status).toBe(201);
    expect(reports(r)).toHaveLength(4);
    expect(posts(r)).toHaveLength(0);
    expect((await rawPost(r, { authorization: 'cpr_other' })).status).toBe(200);
    expect((await rawPost(r, { authorization: '' }, '?token=cpr_other')).status).toBe(200);
    expect((await rawPost(r, { authorization: 'Basic abc' }, '?token=cpr_other')).status).toBe(200);
    expect((await rawPost(r, { authorization: 'Basic abc' })).status).toBe(200);
    expect(reports(r)).toHaveLength(4);
    expect(posts(r)).toHaveLength(4);
  });

  it('N3: after close() the remaining segments are not uploaded and the push is 503', async () => {
    const g = gated();
    const r = await rig({
      uploader: g.stub,
      push: { testing: { encodeLimits: { maxBlocks: 2 } } },
    });
    const body = JSON.stringify(
      Array.from({ length: 8 }, (_, i) => ({ i, s: 'x'.repeat(200_000) }))
    );
    const p = post(r, bytesOf(body));
    await wait(200);
    expect(g.st.calls).toBe(1);
    r.push.close();
    g.release();
    const res = await p;
    expect(res.status).toBe(503);
    await wait(100);
    expect(g.st.calls).toBe(1);
  });

  it('N4: numbers whose lines re-serialise just over 128 KiB are one segment with a valid frame', async () => {
    const r = await rig();
    const per = Math.ceil((128 * 1024 + 64) / 21);
    const item = '{"a":[' + Array(per).fill('1e20').join(',') + ']}';
    const n = Math.floor((9 * 1024 * 1024 - 2) / (item.length + 1));
    const body = '[' + Array(n).fill(item).join(',') + ']';
    expect(body.length).toBeLessThanOrEqual(9 * 1024 * 1024);
    expect((await post(r, bytesOf(body))).status).toBe(201);
    expect(reports(r)).toHaveLength(1);
    expect(Buffer.byteLength(JSON.stringify(reports(r)[0]))).toBeLessThan(RUNNER_FRAME_CAP_BYTES);
  });

  it('a truncated body is 400 at once, even while an earlier push is in flight', async () => {
    const g = gated();
    const r = await rig({ uploader: g.stub });
    const z = post(r, '[{"z":1}]');
    await wait(60);
    for (const bad of ['[{"a":1},{"b":', '[{"a":"abc', '{"a":[1,2']) {
      const res = await Promise.race([post(r, bad), wait(2_000).then(() => null)]);
      expect(res?.status, bad).toBe(400);
    }
    g.release();
    expect((await z).status).toBe(201);
    expect(g.st.calls).toBe(1);
  });
});

describe('dataset push: the other push routes of a run', () => {
  const asRun = (r: Rig, p: string, headers: Record<string, string> = {}, body = '[{"a":1}]') =>
    fetch(`${r.base}${p}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json', ...headers },
      body,
    });

  it('POST /v2/actor-runs/<own run id>/dataset/items is taken as a segment, never forwarded', async () => {
    const r = await rig();
    const res = await asRun(r, '/v2/actor-runs/run1/dataset/items?x=1');
    expect(res.status).toBe(201);
    expect(reports(r)).toHaveLength(1);
    // an escaped unreserved character names the same run
    expect((await asRun(r, '/v2/actor-runs/%72un1/dataset/items')).status).toBe(201);
    expect(reports(r)).toHaveLength(2);
    expect(posts(r)).toHaveLength(0);
  });

  it('apify-client run(id).dataset().pushItems() becomes a segment', async () => {
    const r = await rig();
    await r.client
      .run('run1')
      .dataset()
      .pushItems([{ a: 1 }, { a: 2 }]);
    expect(reports(r)).toHaveLength(1);
    expect(reports(r)[0]).toMatchObject({ itemCount: 2 });
    expect(posts(r)).toHaveLength(0);
  });

  it('another run id, or another token, is forwarded unchanged', async () => {
    const r = await rig();
    expect((await asRun(r, '/v2/actor-runs/run2/dataset/items')).status).toBe(200);
    const other = await asRun(r, '/v2/actor-runs/run1/dataset/items', {
      authorization: 'Bearer nope',
    });
    expect(other.status).toBe(200);
    const last = await asRun(r, '/v2/acts/a~b/runs/last/dataset/items', {
      authorization: 'Bearer nope',
    });
    expect(last.status).toBe(200);
    expect(r.sent).toHaveLength(0);
    expect(posts(r)).toHaveLength(3);
  });

  it('the "last run" forms with the own token are 503 and never forwarded', async () => {
    const r = await rig();
    for (const p of [
      '/v2/acts/user~actor/runs/last/dataset/items',
      '/v2/acts/abc123/runs/last/dataset/items?status=SUCCEEDED',
      '/v2/actor-tasks/user~task/runs/last/dataset/items',
      '/v2/actor-tasks/%74ask/runs/last/dataset/items',
    ]) {
      const res = await asRun(r, p);
      expect(res.status, p).toBe(503);
      expect(res.headers.get('retry-after'), p).toBe('30');
      expect(((await res.json()) as { error: { type: string } }).error.type).toBe(
        'service-unavailable'
      );
    }
    expect(r.sent).toHaveLength(0);
    expect(posts(r)).toHaveLength(0);
  });

  it('a blocked interceptor answers every push path 503, whatever the token', async () => {
    const r = await rig({ push: { blockAll: true } });
    for (const [p, h] of [
      [`/v2/datasets/${DS}/items`, {}],
      ['/v2/actor-runs/run1/dataset/items', {}],
      ['/v2/acts/x/runs/last/dataset/items', {}],
      [`/v2/datasets/${DS}/items`, { authorization: 'Bearer another' }],
      [`/v2/datasets/${DS}/items`, { authorization: '' }],
    ] as Array<[string, Record<string, string>]>) {
      const res = await asRun(r, p, h);
      expect(res.status, p).toBe(503);
    }
    expect(r.sent).toHaveLength(0);
    expect(posts(r)).toHaveLength(0);
    // reads and other datasets are still forwarded
    expect((await post(r, '[{"a":1}]', {}, 'other')).status).toBe(200);
  });
});

describe('dataset push: the user~id and user%2Fid forms', () => {
  const own = [`someone~${DS}`, `a~b~${DS}`];
  // the shim refuses an encoded slash in a dataset id before any interceptor: it never reaches the API
  const slash = [`someone%2F${DS}`, `someone%2f${DS}`];

  it('with the run token they are taken as segments, never forwarded', async () => {
    for (const name of own) {
      const r = await rig();
      const res = await post(r, '[{"a":1}]', {}, name);
      expect(res.status, name).toBe(201);
      expect(posts(r), name).toEqual([]);
      expect(reports(r).length, name).toBe(1);
    }
  });

  it('another token forwards unchanged', async () => {
    for (const name of own) {
      const r = await rig();
      const res = await post(r, '[{"a":1}]', { authorization: 'Bearer other' }, name);
      expect(res.status, name).toBe(200);
      expect(posts(r).length, name).toBe(1);
      expect(reports(r), name).toEqual([]);
    }
  });

  it('another dataset forwards unchanged, also with the run token', async () => {
    for (const name of [`someone~${DS}x`, `${DS}~other`, 'someone~', `${DS}`.slice(1)]) {
      const r = await rig();
      await post(r, '[{"a":1}]', {}, name);
      expect(posts(r).length, name).toBe(1);
      expect(reports(r), name).toEqual([]);
    }
  });

  it('an encoded slash is refused 400 and never forwarded or taken', async () => {
    for (const name of slash) {
      const r = await rig();
      expect((await post(r, '[{"a":1}]', {}, name)).status, name).toBe(400);
      expect(posts(r), name).toEqual([]);
      expect(reports(r), name).toEqual([]);
    }
  });

  it('blockAll answers them 503 whatever the token', async () => {
    for (const name of own) {
      const r = await rig({ push: { blockAll: true } });
      for (const h of [{}, { authorization: 'Bearer other' }]) {
        const res = await post(r, '[{"a":1}]', h, name);
        expect(res.status, name).toBe(503);
      }
      expect(posts(r), name).toEqual([]);
    }
  });
});

describe('dataset push: blockOthers (a private run)', () => {
  const noRunId = (r: Rig) => r.api.seen.filter((x) => x.method === 'POST');
  it('answers 503 to another dataset, another token, a run-id path and a last-run path; forwards nothing', async () => {
    const r = await rig({ push: { blockOthers: true } });
    const base = r.base;
    const raw = (path: string, auth = `Bearer ${TOKEN}`) =>
      fetch(base + path, {
        method: 'POST',
        headers: { authorization: auth, 'content-type': 'application/json' },
        body: '[{"a":1}]',
      });
    expect((await raw('/v2/datasets/other/items')).status).toBe(503);
    expect((await raw(`/v2/datasets/${DS}/items`, 'Bearer other')).status).toBe(503);
    expect((await raw(`/v2/datasets/${DS}/items`, '')).status).toBe(503);
    expect((await raw('/v2/actor-runs/run9/dataset/items')).status).toBe(503);
    expect((await raw('/v2/acts/a~b/runs/last/dataset/items')).status).toBe(503);
    expect((await raw('/v2/actor-tasks/t/runs/last/dataset/items')).status).toBe(503);
    expect(noRunId(r)).toEqual([]);
    expect(uploads(r)).toHaveLength(0);
  });

  it('still takes its own dataset, and forwards reads', async () => {
    const r = await rig({ push: { blockOthers: true } });
    expect((await post(r, '[{"a":1}]')).status).toBe(201);
    expect(uploads(r)).toHaveLength(1);
    const get = await fetch(`${r.base}/v2/datasets/other/items`, {
      headers: { authorization: `Bearer ${TOKEN}` },
    });
    expect(get.status).toBe(200);
  });

  it('without blockOthers another dataset is forwarded, as before', async () => {
    const r = await rig();
    expect((await post(r, '[{"a":1}]', {}, 'other')).status).toBe(200);
    expect(noRunId(r)).toHaveLength(1);
  });

  it.each([
    `/v2/datasets/${DS}/items/`,
    `/v2//datasets/${DS}/items`,
    `/v2/datasets//${DS}/items//`,
  ])('the odd spelling %s is the same route: taken over, not forwarded', async (path) => {
    const r = await rig();
    const res = await fetch(r.base + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '[{"a":1}]',
    });
    expect(res.status).toBe(201);
    expect(uploads(r)).toHaveLength(1);
    expect(noRunId(r)).toEqual([]);
  });

  it.each([
    '/v2/datasets/other/items/',
    '/v2//datasets/other/items',
    '/v2/actor-runs//x/dataset/items/',
  ])('blockOthers: the odd spelling %s of another dataset is 503', async (path) => {
    const r = await rig({ push: { blockOthers: true } });
    const res = await fetch(r.base + path, {
      method: 'POST',
      headers: { authorization: `Bearer ${TOKEN}`, 'content-type': 'application/json' },
      body: '[{"a":1}]',
    });
    expect(res.status).toBe(503);
    expect(noRunId(r)).toEqual([]);
  });
});
