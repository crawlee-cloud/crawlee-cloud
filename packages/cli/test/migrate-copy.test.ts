/**
 * `crc migrate --yes` against in-memory fake Apify-style servers.
 * HOME is a scratch dir per test (the config path is derived at import time).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';

const SAVED = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const SRC_TOKEN = 'src-token-SECRET-aaaa1111';
const TGT_TOKEN = 'tgt-flag-SECRET-cccc3333';

type Obj = Record<string, unknown>;

interface Store {
  id: string;
  name?: string;
  items: Obj[];
  records: Map<string, { data: Buffer; type: string }>;
  /**
   * Index-addressed storage, like the core: a POST reserves [start, start+len) and raises
   * itemCount first; a failed POST leaves holes. `items` is the stored items in index order.
   */
  slots: Array<Obj | undefined>;
}

interface Seed {
  acts?: Obj[];
  versions?: Record<string, Obj[]>;
  builds?: Record<string, Obj[]>;
  schedules?: Obj[];
  webhooks?: Obj[];
  datasets?: Array<{ id: string; name?: string; items?: Obj[] }>;
  stores?: Array<{ id: string; name?: string; records?: Record<string, [Buffer, string]> }>;
  tasks?: Obj[] | null;
  maxPage?: number;
  userId?: string;
  /** Delay (ms) before serving a KV record, to observe concurrency. */
  recordDelay?: number;
  /** Dataset items GETs ignore `offset` (a broken source). */
  ignoreOffset?: boolean;
  /** Dataset items GETs carry no pagination headers (a source that sends none). */
  noPageHeaders?: boolean;
  /** The dataset detail carries no itemCount. */
  noItemCount?: boolean;
}

interface Fake {
  url: string;
  requests: Array<{ method: string; path: string; body: string }>;
  posted: Array<{ path: string; body: unknown }>;
  acts: Obj[];
  versions: Record<string, Obj[]>;
  schedules: Obj[];
  webhooks: Obj[];
  tasks: Obj[];
  datasets: Store[];
  stores: Store[];
  /** Returns a status to answer with (and consume), or undefined to serve normally. */
  intercept?: (req: {
    method: string;
    path: string;
    auth: string;
    type: string;
  }) => { status: number; retryAfter?: string; body?: unknown } | undefined;
  /** Subtracted from the itemCount a dataset reports (a count that lags). */
  itemCountLag?: () => number;
  /** Applies a dataset-items POST, then answers with this status instead. */
  failAfterWrite?: () => number | undefined;
  /** For a create POST (not items): true applies it, then answers 503 instead of its 201. */
  landThen503?: (method: string, path: string) => boolean;
  /** Dataset-items POST: count the items but do not store them, then answer with this status. */
  phantomWrite?: () => number | undefined;
  /** Dataset-items POST: reserve the indices, store only the first `stored`, answer with `status`. */
  reservePost?: (len: number) => { status: number; stored: number } | undefined;
  maxRecordsInFlight: number;
  close: () => Promise<void>;
}

async function startFake(seed: Seed = {}): Promise<Fake> {
  const f: Fake = {
    url: '',
    requests: [],
    posted: [],
    acts: [...(seed.acts ?? [])],
    versions: { ...(seed.versions ?? {}) },
    schedules: [...(seed.schedules ?? [])],
    webhooks: [...(seed.webhooks ?? [])],
    tasks: [...(seed.tasks ?? [])],
    datasets: (seed.datasets ?? []).map((d) => ({
      id: d.id,
      name: d.name,
      items: [...(d.items ?? [])],
      records: new Map(),
      slots: [...(d.items ?? [])],
    })),
    stores: (seed.stores ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      items: [],
      slots: [],
      records: new Map(
        Object.entries(s.records ?? {}).map(([k, [data, type]]) => [k, { data, type }])
      ),
    })),
    maxRecordsInFlight: 0,
    close: async () => undefined,
  };
  let inFlight = 0;
  const find = (list: Store[], ref: string) => list.find((s) => s.id === ref || s.name === ref);
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const raw = Buffer.concat(chunks);
      const u = new URL(req.url ?? '/', 'http://x');
      const p = u.pathname;
      const method = req.method ?? '';
      f.requests.push({ method, path: p, body: raw.toString('utf8') });
      const swallow =
        method === 'POST' && !p.endsWith('/items') && (f.landThen503?.(method, p) ?? false);
      const json = (code: number, body: unknown) => {
        if (swallow && code === 201) {
          res.writeHead(503, { 'retry-after': '0' });
          return res.end();
        }
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify(body));
      };
      const list = (items: unknown[] | null | undefined) => {
        if (items === null) return json(404, { error: 'nope' });
        const all = items ?? [];
        const offset = Number(u.searchParams.get('offset') ?? 0);
        const limit = Math.min(Number(u.searchParams.get('limit') ?? 1000), seed.maxPage ?? 1e9);
        const page = all.slice(offset, offset + limit);
        return json(200, { data: { items: page, total: all.length, offset, limit } });
      };
      const body = () => (raw.length ? (JSON.parse(raw.toString('utf8')) as unknown) : undefined);
      const hit = f.intercept?.({
        method,
        path: p,
        auth: String(req.headers.authorization ?? ''),
        type: String(req.headers['content-type'] ?? ''),
      });
      if (hit) {
        if (hit.body !== undefined) return json(hit.status, hit.body);
        res.writeHead(hit.status, hit.retryAfter ? { 'retry-after': hit.retryAfter } : {});
        return res.end();
      }
      if (p === '/health') return json(200, { version: '1.0.0' });
      if (p === '/v2/users/me')
        return json(200, {
          data: { username: 'tester', ...(seed.userId ? { id: seed.userId } : {}) },
        });
      if (p === '/v2/acts' && method === 'GET') return list(f.acts);
      if (p === '/v2/acts' && method === 'POST') {
        const b = body() as Obj;
        f.posted.push({ path: p, body: b });
        f.acts.push({ id: `new-${String(b.name)}`, ...b });
        return json(201, { data: { id: `new-${String(b.name)}`, ...b } });
      }
      let m = /^\/v2\/acts\/([^/]+)$/.exec(p);
      if (m) {
        const found = f.acts.find((a) => a.id === m[1] || a.name === m[1]);
        return found ? json(200, { data: found }) : json(404, { error: { message: 'not found' } });
      }
      m = /^\/v2\/acts\/([^/]+)\/versions$/.exec(p);
      if (m) {
        const key = decodeURIComponent(m[1]);
        const actor = f.acts.find((a) => a.id === key || a.name === key);
        const id = String(actor?.id ?? key);
        if (method === 'POST') {
          const b = body() as Obj;
          f.posted.push({ path: p, body: b });
          (f.versions[id] ??= []).push(b);
          return json(201, { data: b });
        }
        return list(f.versions[id] ?? []);
      }
      if (/^\/v2\/acts\/[^/]+\/builds$/.test(p)) {
        return list(seed.builds?.[p.split('/')[3]] ?? []);
      }
      if (p === '/v2/actor-tasks' && method === 'POST') {
        const b = body() as Obj;
        f.posted.push({ path: p, body: b });
        f.tasks.push({ id: `nt-${String(b.name)}`, ...b });
        return json(201, { data: { id: `nt-${String(b.name)}`, ...b } });
      }
      if (p === '/v2/actor-tasks') return list(seed.tasks === null ? null : f.tasks);
      m = /^\/v2\/actor-tasks\/([^/]+)$/.exec(p);
      if (m) return json(200, { data: f.tasks.find((x) => x.id === m[1]) });
      if (p === '/v2/schedules' && method === 'GET') return list(f.schedules);
      if (p === '/v2/schedules' && method === 'POST') {
        const b = body() as Obj;
        f.posted.push({ path: p, body: b });
        f.schedules.push({ id: `ns-${String(b.name)}`, ...b });
        return json(201, { data: b });
      }
      m = /^\/v2\/(schedules|webhooks)\/([^/]+)$/.exec(p);
      if (m) {
        const src = m[1] === 'schedules' ? f.schedules : f.webhooks;
        return json(200, { data: src.find((x) => x.id === m[2]) });
      }
      if (p === '/v2/webhooks' && method === 'GET') return list(f.webhooks);
      if (p === '/v2/webhooks' && method === 'POST') {
        const b = body() as Obj;
        f.posted.push({ path: p, body: b });
        f.webhooks.push({ id: `nw-${f.webhooks.length}`, ...b });
        return json(201, { data: b });
      }
      for (const [base, stores] of [
        ['datasets', f.datasets],
        ['key-value-stores', f.stores],
      ] as const) {
        if (p === `/v2/${base}` && method === 'GET') {
          return list(stores.map((s) => ({ id: s.id, name: s.name })));
        }
        if (p === `/v2/${base}` && method === 'POST') {
          const name = u.searchParams.get('name') ?? undefined;
          if (!find(stores, name ?? '')) {
            stores.push({ id: `n-${name}`, name, items: [], slots: [], records: new Map() });
          }
          return json(201, { data: { id: `n-${name}`, name } });
        }
        m = new RegExp(`^/v2/${base}/([^/]+)(/items|/keys|/records/(.+))?$`).exec(p);
        if (!m) continue;
        const s = find(stores, decodeURIComponent(m[1]));
        if (!s) return json(404, { error: 'no store' });
        if (!m[2]) {
          return json(200, {
            data: {
              id: s.id,
              ...(seed.noItemCount
                ? {}
                : { itemCount: s.slots.length - (f.itemCountLag?.() ?? 0) }),
            },
          });
        }
        if (m[2] === '/items' && method === 'GET') {
          const offset = seed.ignoreOffset ? 0 : Number(u.searchParams.get('offset') ?? 0);
          const limit = Math.min(Number(u.searchParams.get('limit') ?? 1000), seed.maxPage ?? 1e9);
          const page = s.slots
            .slice(offset, offset + limit)
            .filter((x): x is Obj => x !== undefined);
          if (!seed.noPageHeaders) {
            res.setHeader('x-apify-pagination-offset', String(offset));
            res.setHeader('x-apify-pagination-total', String(s.slots.length));
          }
          return json(200, page);
        }
        if (m[2] === '/items' && method === 'POST') {
          const b = body() as Obj[];
          f.posted.push({ path: p, body: b });
          const ph = f.phantomWrite?.();
          const rp = f.reservePost?.(b.length) ?? (ph ? { status: ph, stored: 0 } : undefined);
          if (rp) {
            const start = s.slots.length;
            s.slots.length += b.length;
            for (let i = 0; i < rp.stored; i += 1) s.slots[start + i] = b[i];
            s.items = s.slots.filter((x): x is Obj => x !== undefined);
            res.writeHead(rp.status, { 'retry-after': '0' });
            return res.end();
          }
          s.slots.push(...b);
          s.items = s.slots.filter((x): x is Obj => x !== undefined);
          const late = f.failAfterWrite?.();
          if (late) {
            res.writeHead(late, { 'retry-after': '0' });
            return res.end();
          }
          return json(201, { data: {} });
        }
        if (m[2] === '/keys') {
          const start = u.searchParams.get('exclusiveStartKey');
          const keys = [...s.records.keys()].sort().filter((k) => !start || k > start);
          const limit = Math.min(Number(u.searchParams.get('limit') ?? 1000), seed.maxPage ?? 1e9);
          const page = keys.slice(0, limit);
          const truncated = keys.length > page.length;
          return json(200, {
            data: {
              items: page.map((key) => ({ key })),
              isTruncated: truncated,
              nextExclusiveStartKey: truncated ? page[page.length - 1] : null,
            },
          });
        }
        const key = decodeURIComponent(m[3] ?? '');
        if (method === 'PUT') {
          s.records.set(key, { data: raw, type: String(req.headers['content-type']) });
          return json(201, { data: {} });
        }
        const rec = s.records.get(key);
        if (!rec) return json(404, { error: 'no record' });
        const send = () => {
          res.writeHead(200, { 'content-type': rec.type });
          res.end(rec.data);
        };
        if (!seed.recordDelay) return send();
        inFlight += 1;
        f.maxRecordsInFlight = Math.max(f.maxRecordsInFlight, inFlight);
        setTimeout(() => {
          inFlight -= 1;
          send();
        }, seed.recordDelay);
        return;
      }
      return json(404, { error: 'unknown' });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  f.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  f.close = () => new Promise<void>((r) => server.close(() => r()));
  return f;
}

const scratch: string[] = [];
const fakes: Fake[] = [];
const fake = async (seed?: Seed) => {
  const f = await startFake(seed);
  fakes.push(f);
  return f;
};

async function setup(srcUrl: string) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'crc-migrate-copy-'));
  scratch.push(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  await fs.ensureDir(path.join(home, '.crawlee-cloud'));
  await fs.writeJson(path.join(home, '.crawlee-cloud', 'config.json'), {
    activeProfile: 'default',
    profiles: { default: { apiBaseUrl: srcUrl, token: SRC_TOKEN } },
  });
  vi.resetModules();
  const mod = await import('../src/commands/migrate.js');
  return { mod, state: path.join(home, 'state.json') };
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}
const everything = (c: ReturnType<typeof capture>) => [...c.out, ...c.err].join('\n');

afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});
beforeEach(() => {
  delete process.env.CRAWLEE_CLOUD_TO_TOKEN;
});
afterAll(async () => {
  process.env.HOME = SAVED.HOME;
  process.env.USERPROFILE = SAVED.USERPROFILE;
  await Promise.all(scratch.map((d) => fs.remove(d)));
});

const items = (n: number, from = 0) => Array.from({ length: n }, (_, i) => ({ n: from + i }));

describe('migrate --yes', () => {
  it('copies in dependency order, with schedules disabled and webhook conditions kept', async () => {
    const src = await fake({
      acts: [
        {
          id: 'a1',
          name: 'scraper',
          title: 'T',
          defaultRunOptions: { timeoutSecs: 60, image: 'src/img' },
        },
      ],
      versions: {
        a1: [{ id: 'v', versionNumber: '0.1', sourceType: 'GIT_REPO', sourceUrl: 'https://g/x' }],
      },
      builds: { a1: [{ id: 'b', buildNumber: '0.1.1' }] },
      schedules: [
        {
          id: 's1',
          name: 'nightly',
          actorId: 'a1',
          cronExpression: '0 3 * * *',
          timezone: 'UTC',
          isEnabled: true,
          input: { q: 1 },
        },
      ],
      webhooks: [
        {
          id: 'w1',
          requestUrl: 'https://hooks.example.com/p?secret=ZZZ',
          eventTypes: ['ACTOR.RUN.FAILED'],
          condition: { actorId: 'a1' },
          payloadTemplate: '{"run": {{resource}}}',
          isEnabled: true,
        },
      ],
    });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const c = capture();
    const code = await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io);
    expect(code).toBe(0);

    const order = tgt.posted.map((p) => p.path);
    expect(order).toEqual([
      '/v2/acts',
      '/v2/acts/new-scraper/versions',
      '/v2/schedules',
      '/v2/webhooks',
    ]);
    // Image belongs to the source registry: not copied.
    expect(tgt.posted[0].body).toEqual({
      name: 'scraper',
      title: 'T',
      defaultRunOptions: { timeoutSecs: 60 },
    });
    // Schedules land disabled.
    expect(tgt.posted[2].body).toMatchObject({
      name: 'nightly',
      actorId: 'new-scraper',
      isEnabled: false,
      cronExpression: '0 3 * * *',
      input: { q: 1 },
    });
    // Webhook condition (mapped to the target's Actor name) and payload template are kept.
    expect(tgt.posted[3].body).toMatchObject({
      condition: { actorId: 'new-scraper' },
      payloadTemplate: '{"run": {{resource}}}',
      requestUrl: 'https://hooks.example.com/p?secret=ZZZ',
    });
    const text = everything(c);
    expect(text).toContain('signing secrets change');
    expect(text).toContain('needs a build on the target');
    expect(text).not.toContain('secret=ZZZ');
  });

  it('copies binary KV records byte for byte with their content type', async () => {
    const bytes = Buffer.from([0, 255, 1, 254, 128, 10, 13, 0, 200]);
    const src = await fake({
      stores: [
        {
          id: 'k1',
          name: 'files',
          records: {
            'img.png': [bytes, 'image/png'],
            'a b/c': [Buffer.from('{"x":1}'), 'application/json'],
          },
        },
      ],
      maxPage: 1,
    });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    const store = tgt.stores.find((s) => s.name === 'files');
    expect(store.records.get('img.png').data.equals(bytes)).toBe(true);
    expect(store.records.get('img.png').type).toBe('image/png');
    expect(store.records.get('a b/c').type).toBe('application/json');
    expect(store.records.size).toBe(2);
  });

  it('continues an interrupted dataset from the state file without duplicating items', async () => {
    const all = items(25);
    const src = await fake({ datasets: [{ id: 'd1', name: 'big', items: all }], maxPage: 10 });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    let posts = 0;
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p.endsWith('/items') && ((posts += 1) === 2 || posts === 3)
        ? { status: 500 }
        : undefined;
    const c1 = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c1.io)).toBe(
      1
    );
    expect(tgt.datasets[0].items).toHaveLength(10);
    expect((await fs.readJson(state)).datasetOffsets.big).toBe(10);

    tgt.intercept = undefined;
    const c2 = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c2.io)).toBe(
      0
    );
    expect(tgt.datasets[0].items).toEqual(all);

    // A third run changes nothing.
    const before = tgt.requests.filter((r) => r.method !== 'GET').length;
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(tgt.requests.filter((r) => r.method !== 'GET').length).toBe(before);
  });

  it('resumes from the target item count when the crash fell after a page landed', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd1', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake({ datasets: [{ id: 'n-ds', name: 'ds', items: all.slice(0, 10) }] });
    const { mod, state } = await setup(src.url);
    // State says nothing was pushed yet, but the first page is already there.
    await fs.writeJson(state, {
      version: 1,
      source: src.url,
      target: tgt.url,
      sourceUser: null,
      targetUser: null,
      completed: {},
      created: { 'datasets:ds': 'n-ds' },
      datasetOffsets: { ds: 0 },
      datasetInflight: { ds: { offset: 0, base: 0, skip: 0 } },
      storeCursors: {},
    });
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('skips names that exist on the target and never overwrites them', async () => {
    const src = await fake({
      acts: [
        { id: 'a1', name: 'same' },
        { id: 'a2', name: 'fresh' },
      ],
      versions: {
        a1: [{ versionNumber: '1', sourceUrl: 'https://g/x' }],
        a2: [{ versionNumber: '1', sourceUrl: 'https://g/x' }],
      },
      schedules: [{ id: 's', name: 'dup', actorId: 'a1', cronExpression: '* * * * *' }],
      datasets: [{ id: 'd', name: 'ds', items: items(3) }],
      stores: [{ id: 'k', name: 'kv', records: { r: [Buffer.from('src'), 'text/plain'] } }],
    });
    const tgt = await fake({
      acts: [{ id: 't1', name: 'same' }],
      schedules: [{ id: 'ts', name: 'dup', actorId: 't1' }],
      datasets: [{ id: 'td', name: 'ds', items: [{ keep: true }] }],
      stores: [{ id: 'tk', name: 'kv', records: { r: [Buffer.from('tgt'), 'text/plain'] } }],
    });
    const { mod, state } = await setup(src.url);
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      0
    );
    expect(tgt.posted.map((p) => p.path)).toEqual(['/v2/acts', '/v2/acts/new-fresh/versions']);
    expect(tgt.datasets[0].items).toEqual([{ keep: true }]);
    expect(tgt.stores[0].records.get('r').data.toString()).toBe('tgt');
    expect(tgt.requests.filter((r) => r.method === 'PUT')).toHaveLength(0);
    expect(everything(c)).toContain('already on the target');
  });

  it('retries a 429 with Retry-After and succeeds', async () => {
    const src = await fake({ schedules: [], acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake();
    let n = 0;
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p === '/v2/acts' && (n += 1) <= 2
        ? { status: 429, retryAfter: '0' }
        : undefined;
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(n).toBe(3);
    expect(tgt.acts.map((a) => a.name)).toEqual(['x']);
  });

  it('stops with a clear error after repeated 429s and keeps the state file', async () => {
    const src = await fake({
      acts: [{ id: 'a', name: 'x' }],
      datasets: [{ id: 'd', name: 'ds', items: items(3) }],
    });
    const tgt = await fake();
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p === '/v2/datasets' ? { status: 429, retryAfter: '0' } : undefined;
    const { mod, state } = await setup(src.url);
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      1
    );
    expect(everything(c)).toContain('HTTP 429');
    expect(everything(c)).toContain('re-run');
    const saved = await fs.readJson(state);
    expect(saved.completed['actors:x']).toBe(true);
  });

  it('never puts a token in stdout, stderr, --json or the state file', async () => {
    const src = await fake({
      acts: [{ id: 'a', name: 'x' }],
      datasets: [{ id: 'd', name: 'ds', items: items(2) }],
    });
    const tgt = await fake();
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p === '/v2/webhooks' ? { status: 500 } : undefined;
    const { mod, state } = await setup(src.url);
    for (const json of [false, true]) {
      const c = capture();
      await mod.runMigrate({ yes: true, json, to: tgt.url, toToken: TGT_TOKEN, state }, c.io);
      for (const t of [SRC_TOKEN, TGT_TOKEN]) expect(everything(c)).not.toContain(t);
    }
    const raw = await fs.readFile(state, 'utf8');
    for (const t of [SRC_TOKEN, TGT_TOKEN]) expect(raw).not.toContain(t);
    expect(raw).not.toMatch(/Bearer/);
  });

  it('writes nothing without --yes: only GETs reach either API', async () => {
    const src = await fake({
      acts: [{ id: 'a', name: 'x' }],
      datasets: [{ id: 'd', name: 'ds', items: items(2) }],
    });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const c = capture();
    expect(await mod.runMigrate({ to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(2);
    expect(c.err.join('\n')).toContain('re-run with --yes to copy');
    for (const r of [...src.requests, ...tgt.requests]) expect(r.method).toBe('GET');
    expect(await fs.pathExists(state)).toBe(false);
  });

  it('--dry-run with --yes still writes nothing', async () => {
    const src = await fake({ acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate(
        { dryRun: true, yes: true, to: tgt.url, toToken: TGT_TOKEN, state },
        capture().io
      )
    ).toBe(0);
    for (const r of [...src.requests, ...tgt.requests]) expect(r.method).toBe('GET');
    expect(await fs.pathExists(state)).toBe(false);
  });

  it('refuses a state file that belongs to another source/target pair', async () => {
    const src = await fake({ acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    await fs.writeJson(state, {
      version: 1,
      source: 'http://elsewhere',
      target: tgt.url,
      sourceUser: null,
      targetUser: null,
      completed: {},
      created: {},
      datasetOffsets: {},
      storeCursors: {},
    });
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      1
    );
    expect(everything(c)).toContain('different source/target pair');
    expect(tgt.posted).toHaveLength(0);
  });

  it('uses .crawlee-cloud-migrate.json in the cwd by default', async () => {
    const src = await fake({ acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake();
    const { mod } = await setup(src.url);
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crc-migrate-cwd-'));
    scratch.push(dir);
    const spy = vi.spyOn(process, 'cwd').mockReturnValue(dir);
    try {
      expect(
        await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN }, capture().io)
      ).toBe(0);
    } finally {
      spy.mockRestore();
    }
    const saved = await fs.readJson(path.join(dir, '.crawlee-cloud-migrate.json'));
    expect(saved.completed['actors:x']).toBe(true);
    expect(saved.source).toBe(src.url);
  });
});

describe('client retry', () => {
  it('caps a long Retry-After and gives up after bounded retries', async () => {
    const { ApifyApiClient, retryDelayMs } = await import('../src/utils/migrate/client.js');
    expect(retryDelayMs('3600', 0, 30_000)).toBe(30_000);
    expect(retryDelayMs('2', 0, 30_000)).toBe(2000);
    expect(retryDelayMs(null, 3, 30_000)).toBe(8000);
    expect(retryDelayMs(null, 10, 30_000)).toBe(30_000);
    const srv = await fake();
    srv.intercept = () => ({ status: 503, retryAfter: '3600' });
    const waits: number[] = [];
    const client = new ApifyApiClient({
      baseUrl: srv.url,
      token: 't',
      maxRetries: 2,
      maxRetryWaitMs: 50,
      sleep: async (ms) => void waits.push(ms),
    });
    await expect(client.get('/v2/acts')).rejects.toThrow(/HTTP 503 after 2 retries/);
    expect(waits).toEqual([50, 50]);
    expect(srv.requests).toHaveLength(3);
  });
});

const writeState = (file: string, over: Record<string, unknown>, src: string, tgt: string) =>
  fs.writeJson(file, {
    version: 1,
    source: src,
    target: tgt,
    sourceUser: null,
    targetUser: null,
    completed: {},
    created: {},
    datasetOffsets: {},
    storeCursors: {},
    ...over,
  });
const nonGet = (f: Fake) => f.requests.filter((r) => r.method !== 'GET');

describe('migrate --yes: state identity and ownership', () => {
  it('refuses a state file written for another account on the same hosts', async () => {
    const src = await fake({ userId: 'u-src', acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake({ userId: 'u-tgt' });
    const { mod, state } = await setup(src.url);
    await writeState(state, { sourceUser: 'someone-else', targetUser: 'u-tgt' }, src.url, tgt.url);
    const before = await fs.readFile(state, 'utf8');
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      1
    );
    expect(everything(c)).toContain('different source account');
    expect(nonGet(tgt)).toHaveLength(0);
    expect(await fs.readFile(state, 'utf8')).toBe(before);

    await writeState(state, { sourceUser: 'u-src', targetUser: 'other' }, src.url, tgt.url);
    const c2 = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c2.io)).toBe(
      1
    );
    expect(everything(c2)).toContain('different target account');
    expect(nonGet(tgt)).toHaveLength(0);
  });

  it('stores the account ids, and accepts them on the next run', async () => {
    const src = await fake({ userId: 'u-src', acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake({ userId: 'u-tgt' });
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    const saved = await fs.readJson(state);
    expect([saved.sourceUser, saved.targetUser]).toEqual(['u-src', 'u-tgt']);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
  });

  it('treats constructor, toString and __proto__ as ordinary names', async () => {
    const names = ['constructor', 'toString', '__proto__'];
    const src = await fake({
      datasets: names.map((n, i) => ({ id: `d${i}`, name: n, items: items(2) })),
      stores: names.map((n, i) => ({
        id: `k${i}`,
        name: n,
        records: { r: [Buffer.from('s'), 'text/plain'] as [Buffer, string] },
      })),
    });
    const tgt = await fake({
      datasets: names.map((n, i) => ({ id: `td${i}`, name: n, items: [{ keep: i }] })),
      stores: names.map((n, i) => ({ id: `tk${i}`, name: n })),
    });
    const { mod, state } = await setup(src.url);
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      0
    );
    expect(nonGet(tgt)).toHaveLength(0);
    expect(everything(c)).not.toContain('already-copied');
  });

  it('copies a dataset called __proto__ and remembers it across runs', async () => {
    const src = await fake({ datasets: [{ id: 'd', name: '__proto__', items: items(3) }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(tgt.datasets[0].items).toHaveLength(3);
    const writes = nonGet(tgt).length;
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(nonGet(tgt)).toHaveLength(writes);
  });

  it.each([
    ['string offset', { datasetOffsets: { ds: '5' } }],
    ['negative offset', { datasetOffsets: { ds: -1 } }],
    ['NaN offset (null in JSON)', { datasetOffsets: { ds: null } }],
    ['fractional offset', { datasetOffsets: { ds: 1.5 } }],
    ['array completed', { completed: [] }],
    ['completed false', { completed: { 'actors:x': false } }],
    ['numeric cursor', { storeCursors: { kv: 7 } }],
    ['empty created id', { created: { 'actors:x': '' } }],
  ])('refuses a malformed state file: %s', async (_name, over) => {
    const src = await fake({ acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    await writeState(state, over, src.url, tgt.url);
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      1
    );
    expect(everything(c)).toContain('malformed');
    expect(nonGet(tgt)).toHaveLength(0);
  });

  it('does not touch an Actor whose create failed but landed (name now present)', async () => {
    const src = await fake({
      acts: [{ id: 'a', name: 'x' }],
      versions: { a: [{ versionNumber: '1' }] },
    });
    const tgt = await fake();
    tgt.intercept = ({ method, path: p }) => {
      if (method === 'POST' && p === '/v2/acts') {
        tgt.acts.push({ id: 'landed', name: 'x' });
        return { status: 500 };
      }
      return undefined;
    };
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(1);
    tgt.intercept = undefined;
    tgt.requests.length = 0;
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      0
    );
    expect(nonGet(tgt)).toHaveLength(0);
    expect(everything(c)).toContain('not created by this migration');
  });

  it('resumes into its own dataset by id after a crash before the first page', async () => {
    const all = items(5);
    const src = await fake({ datasets: [{ id: 'd', name: 'big', items: all }] });
    const tgt = await fake();
    let n = 0;
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p.endsWith('/items') && (n += 1) <= 2 ? { status: 500 } : undefined;
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(1);
    expect((await fs.readJson(state)).created['datasets:big']).toBe('n-big');
    expect(tgt.datasets[0].items).toHaveLength(0);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
    expect(
      tgt.requests
        .filter((r) => r.method === 'POST' && r.path.endsWith('/items'))
        .every((r) => r.path === '/v2/datasets/n-big/items')
    ).toBe(true);
  });

  it('gives an Actor that was created but not marked done its versions on resume', async () => {
    const src = await fake({
      acts: [{ id: 'a', name: 'x' }],
      versions: {
        a: [{ versionNumber: '1', sourceType: 'GIT_REPO', sourceUrl: 'https://g/x' }],
      },
    });
    const tgt = await fake({ acts: [{ id: 'new-x', name: 'x' }] });
    const { mod, state } = await setup(src.url);
    await writeState(state, { created: { 'actors:x': 'new-x' } }, src.url, tgt.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(tgt.posted.map((p) => p.path)).toEqual(['/v2/acts/new-x/versions']);
  });

  it('skips with a note when the resource it recorded is gone from the target', async () => {
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: items(2) }] });
    const tgt = await fake({ datasets: [{ id: 'other', name: 'ds', items: [] }] });
    const { mod, state } = await setup(src.url);
    await writeState(
      state,
      { created: { 'datasets:ds': 'vanished' }, datasetOffsets: { ds: 0 } },
      src.url,
      tgt.url
    );
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      0
    );
    expect(nonGet(tgt)).toHaveLength(0);
    expect(everything(c)).toContain('is gone');
  });
});

describe('migrate --yes: output and robustness', () => {
  it('--json: stdout is exactly one JSON document', async () => {
    const src = await fake({
      acts: [{ id: 'a', name: 'x' }],
      datasets: [{ id: 'd', name: 'ds', items: items(2) }],
    });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const c = capture();
    expect(
      await mod.runMigrate({ yes: true, json: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)
    ).toBe(0);
    const doc = JSON.parse(c.out.join('\n')) as { dryRun: boolean; results: unknown[] };
    expect(doc.dryRun).toBe(false);
    expect(doc.results.length).toBeGreaterThan(0);
    expect(c.out).toHaveLength(1);
  });

  it('--json without --yes: stdout is one JSON document and exit is 2', async () => {
    const src = await fake({ acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const c = capture();
    expect(await mod.runMigrate({ json: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      2
    );
    expect(() => JSON.parse(c.out.join('\n'))).not.toThrow();
  });

  it('leaks no secret from a failing webhook POST or a token-like source URL', async () => {
    const SECRET = 'echoed-SECRET-zzzz9999';
    const src = await fake({
      acts: [{ id: 'a', name: 'x' }],
      webhooks: [
        { id: 'w', requestUrl: 'https://h.example.com/p', eventTypes: ['ACTOR.RUN.FAILED'] },
      ],
    });
    const tgt = await fake();
    const echo = (auth: string) => ({
      status: 400,
      body: { error: { type: 'bad', message: `rejected ${SECRET} with ${auth}` } },
    });
    tgt.intercept = ({ method, path: p, auth }) =>
      method === 'POST' && p === '/v2/webhooks' ? echo(auth) : undefined;
    const { mod, state } = await setup(src.url);
    for (const json of [false, true]) {
      const c = capture();
      const code = await mod.runMigrate(
        { yes: true, json, to: tgt.url, toToken: TGT_TOKEN, state },
        c.io
      );
      expect(code).toBe(1);
      expect(everything(c)).toContain('Failed:'); // the 4xx really was reported
      for (const t of [SRC_TOKEN, TGT_TOKEN, SECRET]) expect(everything(c)).not.toContain(t);
    }
    expect(await fs.readFile(state, 'utf8')).not.toContain(SECRET);

    const { mod: mod2, state: state2 } = await setup(`${src.url}/?token=${SECRET}`);
    const c = capture();
    expect(
      await mod2.runMigrate(
        { yes: true, json: true, to: tgt.url, toToken: TGT_TOKEN, state: state2 },
        c.io
      )
    ).toBe(1);
    expect(everything(c)).not.toContain(SECRET);
    expect(await fs.pathExists(state2)).toBe(false);
  });

  it('M1: does not resend a page that landed before a 503', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake();
    let late = 0;
    tgt.failAfterWrite = () => ((late += 1) === 1 ? 503 : undefined);
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('M2: removes the temp file when the state cannot be written', async () => {
    const { StateStore, emptyState } = await import('../src/utils/migrate/state.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crc-migrate-tmp-'));
    scratch.push(dir);
    const file = path.join(dir, 'state.json');
    await fs.ensureDir(file); // rename onto a directory fails
    const store = new StateStore(file, emptyState({ source: 'a', target: 'b' }));
    await expect(store.save()).rejects.toThrow();
    expect(await fs.readdir(dir)).toEqual(['state.json']);
  });

  it('M3: record transfers share one budget of 4 across stores', async () => {
    const recs = Object.fromEntries(
      Array.from({ length: 8 }, (_, i) => [
        `r${i}`,
        [Buffer.from('x'), 'text/plain'] as [Buffer, string],
      ])
    );
    const src = await fake({
      stores: [
        { id: 'k1', name: 'a', records: recs },
        { id: 'k2', name: 'b', records: recs },
        { id: 'k3', name: 'c', records: recs },
      ],
      recordDelay: 30,
    });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(src.maxRecordsInFlight).toBeGreaterThan(1);
    expect(src.maxRecordsInFlight).toBeLessThanOrEqual(4);
    expect(tgt.stores.map((s) => s.records.size)).toEqual([8, 8, 8]);
  });

  it('notes: extra schedule actions and Actor envVars', async () => {
    const src = await fake({
      acts: [{ id: 'a', name: 'x', defaultRunOptions: { envVars: { K: 'v' } } }],
      schedules: [
        {
          id: 's',
          name: 'sch',
          cronExpression: '* * * * *',
          actions: [{ actorId: 'a' }, { actorId: 'a' }],
        },
      ],
    });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      0
    );
    expect(everything(c)).toContain('only the first of 2 actions');
    expect(everything(c)).toContain('environment variables are copied as they are');
  });

  it('resuming prints that recorded progress is trusted', async () => {
    const src = await fake({ acts: [{ id: 'a', name: 'x' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io);
    const c = capture();
    await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io);
    expect(everything(c)).toContain('is trusted');
  });
});

describe('migrate --yes: recorded id gone from the target', () => {
  it('skips an Actor and a key-value store whose recorded id is gone', async () => {
    const src = await fake({
      acts: [{ id: 'a', name: 'x' }],
      versions: { a: [{ versionNumber: '1' }] },
      stores: [{ id: 'k', name: 'kv', records: { r: [Buffer.from('s'), 'text/plain'] } }],
    });
    const tgt = await fake({
      acts: [{ id: 'other', name: 'x' }],
      stores: [{ id: 'other-kv', name: 'kv' }],
    });
    const { mod, state } = await setup(src.url);
    await writeState(
      state,
      { created: { 'actors:x': 'vanished-act', 'keyValueStores:kv': 'vanished-kv' } },
      src.url,
      tgt.url
    );
    const c = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)).toBe(
      0
    );
    expect(nonGet(tgt)).toHaveLength(0);
    expect(everything(c)).toContain('the Actor this migration created is gone');
    expect(everything(c)).toContain('the store this migration created is gone');
  });
});

describe('migrate --yes: delivery is read back, not counted (I1)', () => {
  const run = async (src: Fake, tgt: Fake, stateOver?: Record<string, unknown>) => {
    const { mod, state } = await setup(src.url);
    if (stateOver) await writeState(state, stateOver, src.url, tgt.url);
    return mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io);
  };

  it('re-sends a page whose 503 came before the items were readable, though itemCount rose', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake();
    let n = 0;
    tgt.phantomWrite = () => ((n += 1) === 1 ? 503 : undefined);
    expect(await run(src, tgt)).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('on resume, does not trust an itemCount that is ahead of the readable items', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake({ datasets: [{ id: 'n-ds', name: 'ds' }] });
    tgt.datasets[0].slots.length = 10; // count says 10, nothing readable
    const code = await run(src, tgt, {
      created: { 'datasets:ds': 'n-ds' },
      datasetOffsets: { ds: 0 },
      datasetInflight: { ds: { offset: 0, base: 0, skip: 0 } },
    });
    expect(code).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('on resume, skips a page that is readable on the target (no duplicates)', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake({ datasets: [{ id: 'n-ds', name: 'ds', items: all.slice(0, 10) }] });
    expect(
      await run(src, tgt, {
        created: { 'datasets:ds': 'n-ds' },
        datasetOffsets: { ds: 0 },
        datasetInflight: { ds: { offset: 0, base: 0, skip: 0 } },
      })
    ).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('after a 500 that landed, reads back and does not duplicate; after one that did not, re-sends', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake();
    let w = 0;
    tgt.failAfterWrite = () => ((w += 1) === 1 ? 500 : undefined);
    let p = 0;
    tgt.phantomWrite = () => ((p += 1) === 2 ? 500 : undefined);
    expect(await run(src, tgt)).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });
});

describe('migrate --yes: reserved indices and partial pages (D1, D2)', () => {
  const run = async (src: Fake, tgt: Fake, stateOver?: Record<string, unknown>) => {
    const { mod, state } = await setup(src.url);
    if (stateOver) await writeState(state, stateOver, src.url, tgt.url);
    return mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io);
  };
  const itemPosts = (f: Fake) =>
    f.posted.filter((p) => p.path.endsWith('/items')).map((p) => p.body as Obj[]);

  it('D1: a page that landed in part sends only the rest', async () => {
    const all = items(10);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }] });
    const tgt = await fake();
    let n = 0;
    tgt.reservePost = () => ((n += 1) === 1 ? { status: 503, stored: 4 } : undefined);
    expect(await run(src, tgt)).toBe(0);
    const posts = itemPosts(tgt);
    expect(posts).toHaveLength(2);
    expect(posts[1]).toEqual(all.slice(4));
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('D2: two consecutive failed pages that reserved indices lose and duplicate nothing', async () => {
    const all = items(30);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake();
    let n = 0;
    tgt.reservePost = () => {
      n += 1;
      if (n === 1) return { status: 503, stored: 0 }; // page 1: reserved, nothing stored
      if (n === 3) return { status: 500, stored: 3 }; // page 2: reserved, part stored
      return undefined;
    };
    expect(await run(src, tgt)).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('D2: a failure on consecutive pages in a row (empty, then partial) keeps order', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake();
    let n = 0;
    tgt.reservePost = () => {
      n += 1;
      if (n <= 2) return { status: 503, stored: n === 1 ? 0 : 2 };
      return undefined;
    };
    expect(await run(src, tgt)).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('D2: resume uses the recorded target base of the in-flight page', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake({ datasets: [{ id: 'n-ds', name: 'ds', items: all.slice(0, 10) }] });
    // Page 2 (offset 10) was reserved at target index 12 after a failed attempt at 10..12 left
    // holes, and 3 of its items landed.
    const ds = tgt.datasets[0];
    ds.slots.length = 12;
    ds.slots.push(...all.slice(10, 13));
    ds.items = ds.slots.filter((x): x is Obj => x !== undefined);
    const code = await run(src, tgt, {
      created: { 'datasets:ds': 'n-ds' },
      datasetOffsets: { ds: 10 },
      datasetInflight: { ds: { offset: 10, base: 12, skip: 0 } },
    });
    expect(code).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });
});

describe('migrate --yes: a create that landed before a 503 is not posted again (I2)', () => {
  const landed = async (seed: Seed, tgtSeed: Seed, match: string) => {
    const src = await fake(seed);
    const tgt = await fake(tgtSeed);
    let hits = 0;
    tgt.landThen503 = (_m, p) => p === match && (hits += 1) === 1;
    const { mod, state } = await setup(src.url);
    const code = await mod.runMigrate(
      { yes: true, to: tgt.url, toToken: TGT_TOKEN, state },
      capture().io
    );
    expect(code).toBe(0);
    expect(hits).toBeGreaterThanOrEqual(1);
    return tgt;
  };
  const act = { id: 'a1', name: 'scraper' };

  it('Actors', async () => {
    const tgt = await landed({ acts: [act] }, {}, '/v2/acts');
    expect(tgt.acts.filter((a) => a.name === 'scraper')).toHaveLength(1);
  });
  it('versions', async () => {
    const tgt = await landed(
      {
        acts: [act],
        versions: {
          a1: [{ versionNumber: '0.1', sourceType: 'GIT_REPO', gitRepoUrl: 'https://g/x' }],
        },
      },
      {},
      '/v2/acts/new-scraper/versions'
    );
    expect(tgt.versions['new-scraper']).toHaveLength(1);
  });
  it('schedules', async () => {
    const tgt = await landed(
      {
        acts: [act],
        schedules: [{ id: 's1', name: 'nightly', actorId: 'a1', cronExpression: '0 3 * * *' }],
      },
      {},
      '/v2/schedules'
    );
    expect(tgt.schedules).toHaveLength(1);
  });
  it('webhooks', async () => {
    const tgt = await landed(
      {
        acts: [act],
        webhooks: [
          {
            id: 'w1',
            requestUrl: 'https://h.example.com/x',
            eventTypes: ['ACTOR.RUN.FAILED'],
            condition: { actorId: 'a1' },
          },
        ],
      },
      {},
      '/v2/webhooks'
    );
    expect(tgt.webhooks).toHaveLength(1);
  });
  it('tasks', async () => {
    const tgt = await landed(
      { acts: [act], tasks: [{ id: 't1', name: 'daily', actId: 'a1', input: { q: 1 } }] },
      { tasks: [] },
      '/v2/actor-tasks'
    );
    expect(tgt.tasks).toHaveLength(1);
  });
  it('tasks: a same-named task of another Actor is not adopted', async () => {
    const src = await fake({
      acts: [act],
      tasks: [{ id: 't1', name: 'daily', actId: 'a1', input: { q: 1 } }],
    });
    const tgt = await fake();
    let hits = 0;
    tgt.intercept = ({ method, path: p }) => {
      if (method !== 'POST' || p !== '/v2/actor-tasks' || (hits += 1) !== 1) return undefined;
      // The create did not land, but another Actor's task of the same name appears meanwhile.
      tgt.tasks.push({ id: 'other-t', name: 'daily', actId: 'other-actor' });
      return { status: 503, retryAfter: '0' };
    };
    const { mod, state } = await setup(src.url);
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(tgt.tasks.filter((x) => x.actId === 'new-scraper')).toHaveLength(1);
    expect(tgt.tasks).toHaveLength(2);
  });
  it('datasets', async () => {
    const tgt = await landed(
      { datasets: [{ id: 'd', name: 'ds', items: items(3) }] },
      {},
      '/v2/datasets'
    );
    expect(tgt.datasets).toHaveLength(1);
    expect(tgt.datasets[0].items).toEqual(items(3));
  });
  it('key-value stores', async () => {
    const tgt = await landed(
      { stores: [{ id: 'k', name: 'kv', records: { a: [Buffer.from('x'), 'text/plain'] } }] },
      {},
      '/v2/key-value-stores'
    );
    expect(tgt.stores).toHaveLength(1);
    expect(tgt.stores[0].records.get('a')?.data.toString()).toBe('x');
  });
});

describe('client timeouts (I10)', () => {
  const serve = async (handler: http.RequestListener) => {
    const server = http.createServer(handler);
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    return { url, close: () => new Promise<void>((r) => server.close(() => r())), server };
  };
  const mk = async (url: string, over: Record<string, unknown>) => {
    const { ApifyApiClient } = await import('../src/utils/migrate/client.js');
    return new ApifyApiClient({ baseUrl: url, token: 'tok-secret-1', ...over });
  };

  it('a body slower than the header timeout, but never idle, still completes', async () => {
    const s = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/octet-stream' });
      let i = 0;
      const t = setInterval(() => {
        res.write('x');
        if ((i += 1) === 8) {
          clearInterval(t);
          res.end();
        }
      }, 60);
    });
    try {
      const client = await mk(s.url, { timeoutMs: 200, idleTimeoutMs: 400 });
      const rec = await client.getBytes('/v2/r');
      expect(rec.data.toString()).toBe('xxxxxxxx');
    } finally {
      await s.close();
    }
  });

  it('a body that stalls fails as a MigrateApiError with the HTTP status, not a fatal one', async () => {
    const s = await serve((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.write('[1,');
    });
    try {
      const { MigrateApiError } = await import('../src/utils/migrate/client.js');
      const client = await mk(s.url, { timeoutMs: 1000, idleTimeoutMs: 150 });
      const err = await client.get('/v2/x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MigrateApiError);
      expect((err as InstanceType<typeof MigrateApiError>).status).toBe(200);
    } finally {
      s.server.closeAllConnections();
      await s.close();
    }
  });

  it('a connection dropped mid-body is a MigrateApiError with a status', async () => {
    const s = await serve((req, res) => {
      res.writeHead(200, { 'content-length': '100' });
      res.write('abc');
      setTimeout(() => req.socket.destroy(), 20);
    });
    try {
      const { MigrateApiError } = await import('../src/utils/migrate/client.js');
      const client = await mk(s.url, { timeoutMs: 1000, idleTimeoutMs: 1000 });
      const err = await client.getBytes('/v2/x').catch((e: unknown) => e);
      expect(err).toBeInstanceOf(MigrateApiError);
      expect((err as InstanceType<typeof MigrateApiError>).status).toBe(200);
    } finally {
      await s.close();
    }
  });

  it('no response headers within the timeout is still "Cannot reach"', async () => {
    const s = await serve(() => undefined);
    try {
      const client = await mk(s.url, { timeoutMs: 100 });
      await expect(client.get('/v2/x')).rejects.toThrow(/Cannot reach/);
    } finally {
      s.server.closeAllConnections();
      await s.close();
    }
  });
});

describe('migrate --yes: copy mapping (I3-I9)', () => {
  const go = async (src: Fake, tgt: Fake, stateOver?: Record<string, unknown>) => {
    const { mod, state } = await setup(src.url);
    if (stateOver) await writeState(state, stateOver, src.url, tgt.url);
    const c = capture();
    const code = await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io);
    return { code, text: everything(c), state };
  };
  const itemPosts = (f: Fake) =>
    f.posted.filter((p) => p.path.endsWith('/items')).map((p) => p.body as Obj[]);
  const big = (n: number, bytes: number) =>
    Array.from({ length: n }, (_, i) => ({ n: i, pad: 'x'.repeat(bytes) }));

  it('I3: a conflicting Actor gets no tasks, schedules or webhooks; they are skipped', async () => {
    const src = await fake({
      acts: [{ id: 'a1', name: 'scraper' }],
      tasks: [{ id: 't1', name: 'daily', actId: 'a1', input: { a: 1 } }],
      schedules: [{ id: 's1', name: 'nightly', actorId: 'a1', cronExpression: '0 3 * * *' }],
      webhooks: [
        {
          id: 'w1',
          requestUrl: 'https://h.example.com/p',
          eventTypes: ['ACTOR.RUN.FAILED'],
          condition: { actorId: 'a1' },
        },
      ],
    });
    const tgt = await fake({ acts: [{ id: 'other', name: 'scraper' }] });
    const r = await go(src, tgt);
    expect(r.code).toBe(0);
    expect(nonGet(tgt)).toHaveLength(0);
    expect(r.text).toContain('already exists on the target and was not created by this migration');
    expect(r.text).not.toContain('not on the target');
  });

  it('I4: item pages are POSTed in chunks under 5 MB', async () => {
    const all = big(4, 2_000_000);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }] });
    const tgt = await fake();
    expect((await go(src, tgt)).code).toBe(0);
    const posts = itemPosts(tgt);
    expect(posts.length).toBeGreaterThan(1);
    for (const p of posts)
      expect(Buffer.byteLength(JSON.stringify(p))).toBeLessThan(5 * 1024 * 1024);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('I4: a single item over 5 MB fails that dataset with its offset', async () => {
    const all = [...big(1, 100), { n: 1, pad: 'x'.repeat(5_300_000) }, ...big(1, 100)];
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }] });
    const tgt = await fake();
    const r = await go(src, tgt);
    expect(r.code).toBe(1);
    expect(r.text).toMatch(/item at offset 1 is/);
  });

  it('I5: 3000 identical rows copy as 3000 (page content never decides)', async () => {
    const all = Array.from({ length: 3000 }, () => ({ same: 1 }));
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 1000 });
    const tgt = await fake();
    expect((await go(src, tgt)).code).toBe(0);
    expect(tgt.datasets[0].items).toHaveLength(3000);
  });

  it('I5: without pagination headers a capped source is paged by the item count', async () => {
    const all = items(25);
    const src = await fake({
      datasets: [{ id: 'd', name: 'ds', items: all }],
      maxPage: 10,
      noPageHeaders: true,
    });
    const tgt = await fake();
    expect((await go(src, tgt)).code).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('I5: a source that ignores offset is caught by the offset echo', async () => {
    const src = await fake({
      datasets: [{ id: 'd', name: 'ds', items: items(30) }],
      maxPage: 10,
      ignoreOffset: true,
    });
    const tgt = await fake();
    const r = await go(src, tgt);
    expect(r.code).toBe(1);
    expect(r.text).toContain('ignores offset');
  });

  it('I5: a source capping pages below the page size copies all 40 items in 4 pages', async () => {
    const all = items(40);
    const src = await fake({
      datasets: [{ id: 'd', name: 'ds', items: all }],
      maxPage: 10,
      noPageHeaders: true,
    });
    const tgt = await fake();
    expect((await go(src, tgt)).code).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('I5: with no count, no echo and no total, endless full pages fail the dataset at the page cap', async () => {
    const src = await fake({
      datasets: [{ id: 'd', name: 'ds', items: items(1000) }],
      ignoreOffset: true,
      noPageHeaders: true,
      noItemCount: true,
    });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const { limits } = await import('../src/utils/migrate/copy.js'); // same registry as mod
    limits.maxPages = 3;
    const c = capture();
    const code = await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io);
    expect(code).toBe(1);
    expect(everything(c)).toMatch(/datasets\] ds: failed .*3 pages/);
    expect((await fs.readJson(state)).completed['datasets:ds']).toBeUndefined();
  });

  it('I8: a failed key whose record is gone from the source is skipped, and the store completes', async () => {
    const rec = (x: string): [Buffer, string] => [Buffer.from(x), 'text/plain'];
    const src = await fake({
      stores: [{ id: 'k', name: 'kv', records: { a: rec('A'), b: rec('B') } }],
    });
    src.intercept = ({ method, path: p }) =>
      method === 'GET' && p.endsWith('/records/b') ? { status: 500 } : undefined;
    const tgt = await fake();
    const first = await go(src, tgt);
    expect(first.code).toBe(1);
    src.intercept = undefined;
    src.stores[0].records.delete('b');
    const { mod } = await setup(src.url);
    const c = capture();
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state: first.state }, c.io)
    ).toBe(0);
    expect(everything(c)).toContain('record no longer on the source');
    const st = await fs.readJson(first.state);
    expect(st.completed['keyValueStores:kv']).toBe(true);
    expect(st.failedKeys?.['keyValueStores:kv']).toBeUndefined();
  });

  it('I8: a version failure replaces the Actor created result (one result per Actor, --json too)', async () => {
    const src = await fake({
      acts: [{ id: 'a1', name: 'x' }],
      versions: {
        a1: ['1', '2'].map((n) => ({
          versionNumber: n,
          sourceType: 'GIT_REPO',
          sourceUrl: `https://g/${n}`,
        })),
      },
    });
    const tgt = await fake();
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p.endsWith('/versions') && tgt.requests.at(-1)?.body.includes('"2"')
        ? { status: 400 }
        : undefined;
    const { mod, state } = await setup(src.url);
    const c = capture();
    expect(
      await mod.runMigrate({ yes: true, json: true, to: tgt.url, toToken: TGT_TOKEN, state }, c.io)
    ).toBe(1);
    const doc = JSON.parse(c.out.join('\n')) as {
      results: Array<{ resource: string; key: string; status: string }>;
    };
    const mine = doc.results.filter((x) => x.resource === 'actors' && x.key === 'x');
    expect(mine.map((x) => x.status)).toEqual(['partial']);
  });

  it('a state file written before failedKeys, storeListed and datasetInflight existed still loads', async () => {
    const { loadState } = await import('../src/utils/migrate/state.js');
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crc-migrate-old-'));
    scratch.push(dir);
    const file = path.join(dir, 's.json');
    await fs.writeJson(file, {
      version: 1,
      source: 'a',
      target: 'b',
      sourceUser: null,
      targetUser: null,
      completed: { 'actors:x': true },
      created: { 'actors:x': 'id' },
      datasetOffsets: { ds: 5 },
      storeCursors: {},
    });
    const st = await loadState(file, { source: 'a', target: 'b' });
    expect(st.completed['actors:x']).toBe(true);
    expect(Object.keys(st.failedKeys)).toEqual([]);
    expect(Object.keys(st.storeListed)).toEqual([]);
    expect(Object.keys(st.datasetInflight)).toEqual([]);
  });

  it('I6: version sources map to sourceUrl; unrepresentable ones are skipped, not created', async () => {
    const src = await fake({
      acts: [{ id: 'a1', name: 'x' }],
      versions: {
        a1: [
          { versionNumber: '1', sourceType: 'GIT_REPO', gitRepoUrl: 'https://g/r.git' },
          { versionNumber: '2', sourceType: 'TARBALL', tarballUrl: 'https://t/x.tgz' },
          { versionNumber: '3', sourceType: 'GITHUB_GIST', gitHubGistUrl: 'https://gist/1' },
          { versionNumber: '4', sourceType: 'SOURCE_FILES', sourceFiles: [{ name: 'a' }] },
          { versionNumber: '5' },
        ],
      },
    });
    const tgt = await fake();
    const r = await go(src, tgt);
    expect(r.code).toBe(0);
    const v = tgt.versions['new-x'] ?? [];
    expect(v.map((x) => [x.versionNumber, x.sourceType, x.sourceUrl])).toEqual([
      ['1', 'GIT_REPO', 'https://g/r.git'],
      ['2', 'TARBALL', 'https://t/x.tgz'],
      ['3', 'GITHUB_GIST', 'https://gist/1'],
    ]);
    expect(r.text).toMatch(/\[versions\] x@4: skipped/);
    expect(r.text).toMatch(/\[versions\] x@5: skipped/);
    expect(r.text).not.toMatch(/\[versions\] x@[45]: created/);
  });

  it('I7: schedule input comes from the action runInput; task actions are not migrated', async () => {
    const src = await fake({
      acts: [{ id: 'a1', name: 'x' }],
      schedules: [
        {
          id: 's1',
          name: 'withInput',
          cronExpression: '0 3 * * *',
          actions: [
            {
              type: 'RUN_ACTOR',
              actorId: 'a1',
              runInput: { body: '{"q":2}', contentType: 'application/json; charset=utf-8' },
            },
          ],
        },
        {
          id: 's2',
          name: 'onlyTask',
          cronExpression: '0 4 * * *',
          actions: [{ type: 'RUN_ACTOR_TASK', actorTaskId: 't1' }],
        },
      ],
    });
    const tgt = await fake();
    const r = await go(src, tgt);
    expect(r.code).toBe(0);
    expect(tgt.schedules).toHaveLength(1);
    expect(tgt.schedules[0]).toMatchObject({
      name: 'withInput',
      input: { q: 2 },
      isEnabled: false,
    });
    expect(r.text).toMatch(/onlyTask: skipped \(tasks in schedules are not migrated\)/);
  });

  it('I8: a failing KV record is recorded with its key, the rest is copied, the store is partial', async () => {
    const rec = (s: string): [Buffer, string] => [Buffer.from(s), 'text/plain'];
    const src = await fake({
      stores: [{ id: 'k', name: 'kv', records: { a: rec('A'), b: rec('B'), c: rec('C') } }],
    });
    src.intercept = ({ method, path: p }) =>
      method === 'GET' && p.endsWith('/records/b') ? { status: 500 } : undefined;
    const tgt = await fake();
    const r = await go(src, tgt);
    expect(r.code).toBe(1);
    expect([...tgt.stores[0].records.keys()].sort()).toEqual(['a', 'c']);
    expect(r.text).toMatch(/\[keyValueStores\] kv\/b: failed/);
    expect(r.text).toMatch(/\[keyValueStores\] kv: partial/);
    const st = await fs.readJson(r.state);
    expect(st.completed['keyValueStores:kv']).toBeUndefined();
    expect(st.failedKeys['keyValueStores:kv']).toEqual(['b']);
  });

  it('I8: a record that failed once is retried on the re-run; the store then ends done with no failed keys', async () => {
    const rec = (s: string): [Buffer, string] => [Buffer.from(s), 'text/plain'];
    const src = await fake({
      stores: [{ id: 'k', name: 'kv', records: { a: rec('A'), b: rec('B'), c: rec('C') } }],
    });
    src.intercept = ({ method, path: p }) =>
      method === 'GET' && p.endsWith('/records/b') ? { status: 500 } : undefined;
    const tgt = await fake();
    const first = await go(src, tgt);
    expect(first.code).toBe(1);
    src.intercept = undefined;
    const puts = () => tgt.requests.filter((q) => q.method === 'PUT').length;
    const before = puts();
    const { mod } = await setup(src.url);
    const c = capture();
    const code = await mod.runMigrate(
      { yes: true, to: tgt.url, toToken: TGT_TOKEN, state: first.state },
      c.io
    );
    expect(code).toBe(0);
    expect(puts() - before).toBe(1); // only the failed record is sent again
    expect([...tgt.stores[0].records.keys()].sort()).toEqual(['a', 'b', 'c']);
    const st = await fs.readJson(first.state);
    expect(st.completed['keyValueStores:kv']).toBe(true);
    expect(st.failedKeys?.['keyValueStores:kv']).toBeUndefined();
  });

  it('I8: a version that failed once is created on the re-run, and only that one', async () => {
    const src = await fake({
      acts: [{ id: 'a1', name: 'x' }],
      versions: {
        a1: ['1', '2', '3'].map((n) => ({
          versionNumber: n,
          sourceType: 'GIT_REPO',
          sourceUrl: `https://g/${n}`,
        })),
      },
    });
    const tgt = await fake();
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p.endsWith('/versions') && tgt.requests.at(-1)?.body.includes('"2"')
        ? { status: 400 }
        : undefined;
    const first = await go(src, tgt);
    expect(first.code).toBe(1);
    tgt.intercept = undefined;
    const { mod } = await setup(src.url);
    const c = capture();
    const code = await mod.runMigrate(
      { yes: true, to: tgt.url, toToken: TGT_TOKEN, state: first.state },
      c.io
    );
    expect(code).toBe(0);
    expect((tgt.versions['new-x'] ?? []).map((v) => v.versionNumber).sort()).toEqual([
      '1',
      '2',
      '3',
    ]);
  });

  it('I8: a failing version is recorded; the other versions are created and the Actor is partial', async () => {
    const src = await fake({
      acts: [{ id: 'a1', name: 'x' }],
      versions: {
        a1: ['1', '2', '3'].map((n) => ({
          versionNumber: n,
          sourceType: 'GIT_REPO',
          sourceUrl: `https://g/${n}`,
        })),
      },
    });
    const tgt = await fake();
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p.endsWith('/versions') && tgt.requests.at(-1)?.body.includes('"2"')
        ? { status: 400 }
        : undefined;
    const r = await go(src, tgt);
    expect(r.code).toBe(1);
    expect((tgt.versions['new-x'] ?? []).map((v) => v.versionNumber)).toEqual(['1', '3']);
    expect(r.text).toMatch(/\[versions\] x@2: failed/);
    expect(r.text).toMatch(/\[actors\] x: partial/);
  });

  it('I9: a 415 on a KV PUT is retried as application/octet-stream and noted', async () => {
    const bytes = Buffer.from([1, 2, 3, 4]);
    const src = await fake({
      stores: [{ id: 'k', name: 'kv', records: { r: [bytes, 'image/png'] } }],
    });
    const tgt = await fake();
    tgt.intercept = ({ method, type }) =>
      method === 'PUT' && type === 'image/png' ? { status: 415 } : undefined;
    const r = await go(src, tgt);
    expect(r.code).toBe(0);
    expect(tgt.stores[0].records.get('r')).toEqual({
      data: bytes,
      type: 'application/octet-stream',
    });
    expect(r.text).toContain('content type not kept');
  });

  it('A: a base behind the indices already used fails the dataset (itemCount lags)', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake();
    tgt.itemCountLag = () => (tgt.datasets[0].slots.length >= 10 ? 5 : 0);
    const r = await go(src, tgt);
    expect(r.code).toBe(1);
    expect(r.text).toContain('itemCount lags');
    expect(itemPosts(tgt)).toHaveLength(1);
  });

  it('A: resume with a recorded {offset, base, skip > 0} completes only the missing items', async () => {
    const all = items(20);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }], maxPage: 10 });
    const tgt = await fake({ datasets: [{ id: 'n-ds', name: 'ds', items: all.slice(0, 10) }] });
    // Page 2: 4 items landed at 10..13 (14..19 reserved, empty); the rest was reserved at 20
    // and 2 of its 6 items landed.
    const ds = tgt.datasets[0];
    ds.slots.push(...all.slice(10, 14));
    ds.slots.length = 20;
    ds.slots.push(all[14], all[15], undefined, undefined, undefined, undefined);
    ds.items = ds.slots.filter((x): x is Obj => x !== undefined);
    const r = await go(src, tgt, {
      created: { 'datasets:ds': 'n-ds' },
      datasetOffsets: { ds: 10 },
      datasetInflight: { ds: { offset: 10, base: 20, skip: 4 } },
    });
    expect(r.code).toBe(0);
    expect(tgt.datasets[0].items).toEqual(all);
  });

  it('A: a second uncertain error on the same page throws and keeps the in-flight state', async () => {
    const all = items(10);
    const src = await fake({ datasets: [{ id: 'd', name: 'ds', items: all }] });
    const tgt = await fake();
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p.endsWith('/items') ? { status: 500 } : undefined;
    const r = await go(src, tgt);
    expect(r.code).toBe(1);
    expect(
      tgt.requests.filter((q) => q.method === 'POST' && q.path.endsWith('/items'))
    ).toHaveLength(2);
    const saved = await fs.readJson(r.state);
    expect(saved.datasetInflight.ds).toMatchObject({ offset: 0, skip: 0 });
    expect(saved.completed['datasets:ds']).toBeUndefined();
  });
});

describe('migrate lock file and stdin', () => {
  const copyArgs = (tgtUrl: string, state: string) => ({
    yes: true,
    to: tgtUrl,
    toToken: TGT_TOKEN,
    state,
  });

  it('I11: a second run is refused while the lock holder is alive, and leaves the lock alone', async () => {
    const src = await fake({ acts: [{ id: 'a1', name: 'x', title: 'T' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const lockFile = `${state}.lock`;
    await fs.writeJson(lockFile, { pid: process.pid, startedAt: '2026-01-01T00:00:00.000Z' });
    const c = capture();
    expect(await mod.runMigrate(copyArgs(tgt.url, state), c.io)).toBe(1);
    expect(c.err.join('\n')).toMatch(/another migrate run/i);
    expect(tgt.posted).toHaveLength(0);
    expect(await fs.pathExists(lockFile)).toBe(true);
  });

  it('I11: the lock exists during the copy and is removed after a normal run', async () => {
    const src = await fake({ acts: [{ id: 'a1', name: 'x', title: 'T' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    let seen: { pid: number } | undefined;
    tgt.intercept = ({ method }) => {
      if (method === 'POST' && fs.pathExistsSync(`${state}.lock`)) {
        seen = fs.readJsonSync(`${state}.lock`);
      }
      return undefined;
    };
    expect(await mod.runMigrate(copyArgs(tgt.url, state), capture().io)).toBe(0);
    expect(seen?.pid).toBe(process.pid);
    expect(await fs.pathExists(`${state}.lock`)).toBe(false);
  });

  it('I11: the lock is removed when the run fails', async () => {
    const src = await fake({ acts: [{ id: 'a1', name: 'x', title: 'T' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    await fs.writeFile(state, 'not json');
    expect(await mod.runMigrate(copyArgs(tgt.url, state), capture().io)).toBe(1);
    expect(await fs.pathExists(`${state}.lock`)).toBe(false);
  });

  it('I11: a lock whose pid is dead is taken over with a warning', async () => {
    const src = await fake({ acts: [{ id: 'a1', name: 'x', title: 'T' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const dead = 2 ** 22 + 12345; // above any pid_max we run with
    await fs.writeJson(`${state}.lock`, { pid: dead, startedAt: '2026-01-01T00:00:00.000Z' });
    const c = capture();
    expect(await mod.runMigrate(copyArgs(tgt.url, state), c.io)).toBe(0);
    expect(c.err.join('\n')).toMatch(/stale lock/i);
    expect(await fs.pathExists(`${state}.lock`)).toBe(false);
  });

  it('I11: --dry-run and a plan without --yes take no lock', async () => {
    const src = await fake({ acts: [{ id: 'a1', name: 'x', title: 'T' }] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    await fs.writeJson(`${state}.lock`, { pid: process.pid, startedAt: 'x' });
    expect(
      await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(await fs.pathExists(`${state}.lock`)).toBe(true);
  });

  it('I11: SIGINT and SIGTERM remove the lock before exiting', async () => {
    for (const signal of ['SIGINT', 'SIGTERM'] as const) {
      const src = await fake({ acts: [{ id: 'a1', name: 'x', title: 'T' }] });
      const tgt = await fake();
      const { mod, state } = await setup(src.url);
      const exit = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
      let removedAtSignal: boolean | undefined;
      tgt.intercept = ({ method }) => {
        if (method === 'POST' && removedAtSignal === undefined) {
          process.emit(signal);
          removedAtSignal = !fs.pathExistsSync(`${state}.lock`);
        }
        return undefined;
      };
      await mod.runMigrate(copyArgs(tgt.url, state), capture().io);
      expect(removedAtSignal).toBe(true);
      expect(exit).toHaveBeenCalledWith(signal === 'SIGINT' ? 130 : 143);
      exit.mockRestore();
    }
  });

  it('minor: --to-token - on an interactive terminal fails fast with exit 2', async () => {
    const src = await fake({ acts: [] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const c = capture();
    const readStdin = vi.fn(async () => 'never');
    const io = { ...c.io, stdinIsTTY: true, readStdin };
    expect(await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: '-', state }, io)).toBe(2);
    expect(readStdin).not.toHaveBeenCalled();
    expect(tgt.requests).toHaveLength(0);
    expect(c.err.join('\n')).toMatch(/pipe/i);
  });

  it('minor: the default stdin reader checks process.stdin.isTTY', async () => {
    const src = await fake({ acts: [] });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    const saved = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    try {
      expect(
        await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: '-', state }, capture().io)
      ).toBe(2);
    } finally {
      if (saved) Object.defineProperty(process.stdin, 'isTTY', saved);
      else delete (process.stdin as { isTTY?: boolean }).isTTY;
    }
  });
});

describe('acquireLock take-over race', () => {
  it('N1: two runs racing for one stale lock: exactly one wins and its lock stays intact', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crc-lock-'));
    scratch.push(dir);
    const stateFile = path.join(dir, 'state.json');
    const lockFile = `${stateFile}.lock`;
    await fs.writeJson(lockFile, { pid: 2 ** 22 + 12345, startedAt: '2026-01-01T00:00:00.000Z' });
    const { acquireLock } = await import('../src/utils/migrate/state.js');
    let releaseB: () => void = () => undefined;
    const bMayGo = new Promise<void>((r) => (releaseB = r));
    // A takes over at once; B waits (after its stale verdict) until A holds the new lock.
    const a = acquireLock(stateFile);
    const b = acquireLock(stateFile, undefined, { afterStaleVerdict: () => bMayGo });
    const lockA = await a;
    releaseB();
    await expect(b).rejects.toThrow(/another migrate run/i);
    expect(await fs.readJson(lockFile)).toMatchObject({ pid: process.pid });
    expect((await fs.readdir(dir)).filter((f) => f.includes('.stale.'))).toEqual([]);
    lockA.release();
    expect(await fs.pathExists(lockFile)).toBe(false);
  });

  it('N2: a live holder message says how to clear the lock', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'crc-lock-'));
    scratch.push(dir);
    const stateFile = path.join(dir, 'state.json');
    await fs.writeJson(`${stateFile}.lock`, { pid: process.pid, startedAt: 'x' });
    const { acquireLock } = await import('../src/utils/migrate/state.js');
    await expect(acquireLock(stateFile)).rejects.toThrow(/remove .*state\.json\.lock/);
  });
});
