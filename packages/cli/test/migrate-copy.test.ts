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
}

interface Fake {
  url: string;
  requests: Array<{ method: string; path: string; body: string }>;
  posted: Array<{ path: string; body: unknown }>;
  acts: Obj[];
  versions: Record<string, Obj[]>;
  schedules: Obj[];
  webhooks: Obj[];
  datasets: Store[];
  stores: Store[];
  /** Returns a status to answer with (and consume), or undefined to serve normally. */
  intercept?: (req: {
    method: string;
    path: string;
  }) => { status: number; retryAfter?: string } | undefined;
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
    datasets: (seed.datasets ?? []).map((d) => ({
      id: d.id,
      name: d.name,
      items: [...(d.items ?? [])],
      records: new Map(),
    })),
    stores: (seed.stores ?? []).map((s) => ({
      id: s.id,
      name: s.name,
      items: [],
      records: new Map(
        Object.entries(s.records ?? {}).map(([k, [data, type]]) => [k, { data, type }])
      ),
    })),
    close: async () => undefined,
  };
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
      const json = (code: number, body: unknown) => {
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
      const hit = f.intercept?.({ method, path: p });
      if (hit) {
        res.writeHead(hit.status, hit.retryAfter ? { 'retry-after': hit.retryAfter } : {});
        return res.end();
      }
      if (p === '/health') return json(200, { version: '1.0.0' });
      if (p === '/v2/users/me') return json(200, { data: { username: 'tester' } });
      if (p === '/v2/acts' && method === 'GET') return list(f.acts);
      if (p === '/v2/acts' && method === 'POST') {
        const b = body() as Obj;
        f.posted.push({ path: p, body: b });
        f.acts.push({ id: `new-${String(b.name)}`, ...b });
        return json(201, { data: b });
      }
      let m = /^\/v2\/acts\/([^/]+)$/.exec(p);
      if (m) return json(200, { data: f.acts.find((a) => a.id === m![1] || a.name === m![1]) });
      m = /^\/v2\/acts\/([^/]+)\/versions$/.exec(p);
      if (m) {
        const key = decodeURIComponent(m[1]!);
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
        return list(seed.builds?.[p.split('/')[3]!] ?? []);
      }
      if (p === '/v2/actor-tasks') return list(seed.tasks === null ? null : (seed.tasks ?? []));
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
        return json(200, { data: src.find((x) => x.id === m![2]) });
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
            stores.push({ id: `n-${name}`, name, items: [], records: new Map() });
          }
          return json(201, { data: { name } });
        }
        m = new RegExp(`^/v2/${base}/([^/]+)(/items|/keys|/records/(.+))?$`).exec(p);
        if (!m) continue;
        const s = find(stores, decodeURIComponent(m[1]!));
        if (!s) return json(404, { error: 'no store' });
        if (!m[2]) return json(200, { data: { id: s.id, itemCount: s.items.length } });
        if (m[2] === '/items' && method === 'GET') {
          const offset = Number(u.searchParams.get('offset') ?? 0);
          const limit = Math.min(Number(u.searchParams.get('limit') ?? 1000), seed.maxPage ?? 1e9);
          return json(200, s.items.slice(offset, offset + limit) as unknown as Obj);
        }
        if (m[2] === '/items' && method === 'POST') {
          const b = body() as Obj[];
          f.posted.push({ path: p, body: b });
          s.items.push(...b);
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
        res.writeHead(200, { 'content-type': rec.type });
        return res.end(rec.data);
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
      '/v2/acts/scraper/versions',
      '/v2/schedules',
      '/v2/webhooks',
    ]);
    // Image belongs to the source registry: not copied.
    expect(tgt.posted[0]!.body).toEqual({
      name: 'scraper',
      title: 'T',
      defaultRunOptions: { timeoutSecs: 60 },
    });
    // Schedules land disabled.
    expect(tgt.posted[2]!.body).toMatchObject({
      name: 'nightly',
      actorId: 'scraper',
      isEnabled: false,
      cronExpression: '0 3 * * *',
      input: { q: 1 },
    });
    // Webhook condition (mapped to the target's Actor name) and payload template are kept.
    expect(tgt.posted[3]!.body).toMatchObject({
      condition: { actorId: 'scraper' },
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
    const store = tgt.stores.find((s) => s.name === 'files')!;
    expect(store.records.get('img.png')!.data.equals(bytes)).toBe(true);
    expect(store.records.get('img.png')!.type).toBe('image/png');
    expect(store.records.get('a b/c')!.type).toBe('application/json');
    expect(store.records.size).toBe(2);
  });

  it('continues an interrupted dataset from the state file without duplicating items', async () => {
    const all = items(25);
    const src = await fake({ datasets: [{ id: 'd1', name: 'big', items: all }], maxPage: 10 });
    const tgt = await fake();
    const { mod, state } = await setup(src.url);
    let posts = 0;
    tgt.intercept = ({ method, path: p }) =>
      method === 'POST' && p.endsWith('/items') && (posts += 1) === 2 ? { status: 500 } : undefined;
    const c1 = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c1.io)).toBe(
      1
    );
    expect(tgt.datasets[0]!.items).toHaveLength(10);
    expect((await fs.readJson(state)).datasetOffsets.big).toBe(10);

    tgt.intercept = undefined;
    const c2 = capture();
    expect(await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, c2.io)).toBe(
      0
    );
    expect(tgt.datasets[0]!.items).toEqual(all);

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
      completed: {},
      datasetOffsets: { ds: 0 },
      storeCursors: {},
    });
    expect(
      await mod.runMigrate({ yes: true, to: tgt.url, toToken: TGT_TOKEN, state }, capture().io)
    ).toBe(0);
    expect(tgt.datasets[0]!.items).toEqual(all);
  });

  it('skips names that exist on the target and never overwrites them', async () => {
    const src = await fake({
      acts: [
        { id: 'a1', name: 'same' },
        { id: 'a2', name: 'fresh' },
      ],
      versions: { a1: [{ versionNumber: '1' }], a2: [{ versionNumber: '1' }] },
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
    expect(tgt.posted.map((p) => p.path)).toEqual(['/v2/acts', '/v2/acts/fresh/versions']);
    expect(tgt.datasets[0]!.items).toEqual([{ keep: true }]);
    expect(tgt.stores[0]!.records.get('r')!.data.toString()).toBe('tgt');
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
      completed: {},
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
