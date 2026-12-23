/**
 * `crc migrate --dry-run` against fake Apify-style HTTP servers.
 * HOME is a scratch dir per test (the config path is derived at import time).
 */
import { describe, it, expect, beforeEach, afterEach, afterAll, vi } from 'vitest';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';

const SAVED = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const ENV_KEYS = [
  'CRAWLEE_CLOUD_API_URL',
  'CRAWLEE_CLOUD_TOKEN',
  'CRAWLEE_CLOUD_PROFILE',
  'CRAWLEE_CLOUD_TO_TOKEN',
] as const;

const SRC_TOKEN = 'src-token-SECRET-aaaa1111';
const TGT_PROFILE_TOKEN = 'tgt-profile-SECRET-bbbb2222';
const TO_FLAG_TOKEN = 'tgt-flag-SECRET-cccc3333';
const ENV_TOKEN = 'tgt-env-SECRET-dddd4444';
const ALL_TOKENS = [SRC_TOKEN, TGT_PROFILE_TOKEN, TO_FLAG_TOKEN, ENV_TOKEN];

interface FakeData {
  acts?: Array<Record<string, unknown>>;
  /** What /v2/acts returns without my=1 (the Store); defaults to `acts`. */
  storeActs?: Array<Record<string, unknown>>;
  me?: Record<string, unknown>;
  versions?: Record<string, Array<Record<string, unknown>>>;
  builds?: Record<string, Array<Record<string, unknown>>>;
  tasks?: Array<Record<string, unknown>> | null; // null => 404
  schedules?: Array<Record<string, unknown>>;
  webhooks?: Array<Record<string, unknown>>;
  datasets?: Array<Record<string, unknown>>;
  stores?: Array<Record<string, unknown>>;
  /** Cap on items per page, regardless of the requested limit. */
  maxPage?: number;
}

interface Fake {
  url: string;
  requests: Array<{ method: string; path: string; auth?: string }>;
  close: () => Promise<void>;
}

async function startFake(data: FakeData, version = '1.2.3'): Promise<Fake> {
  const requests: Fake['requests'] = [];
  const server = http.createServer((req, res) => {
    const u = new URL(req.url ?? '/', 'http://x');
    requests.push({ method: req.method ?? '', path: u.pathname, auth: req.headers.authorization });
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { 'content-type': 'application/json' });
      res.end(JSON.stringify(body));
    };
    const list = (items: unknown[] | null | undefined) => {
      if (items === null) return send(404, { error: 'nope' });
      const all = items ?? [];
      const offset = Number(u.searchParams.get('offset') ?? 0);
      const limit = Math.min(Number(u.searchParams.get('limit') ?? 1000), data.maxPage ?? 1e9);
      const page = all.slice(offset, offset + limit);
      return send(200, {
        data: { items: page, total: all.length, offset, limit, count: page.length },
      });
    };
    const p = u.pathname;
    if (p === '/health') return send(200, { status: 'ok', version });
    if (p === '/v2/users/me') return send(200, { data: data.me ?? { username: 'tester' } });
    if (p === '/v2/acts') {
      return list(u.searchParams.get('my') === '1' ? data.acts : (data.storeActs ?? data.acts));
    }
    let m = /^\/v2\/acts\/([^/]+)\/versions$/.exec(p);
    if (m) return list(data.versions?.[m[1]]);
    m = /^\/v2\/acts\/([^/]+)\/builds$/.exec(p);
    if (m) return list(data.builds?.[m[1]]);
    if (p === '/v2/actor-tasks') return list(data.tasks);
    if (p === '/v2/schedules') return list(data.schedules);
    if (p === '/v2/webhooks') return list(data.webhooks);
    if (p === '/v2/datasets') return list(data.datasets);
    if (p === '/v2/key-value-stores') return list(data.stores);
    return send(404, { error: 'unknown' });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}

const scratch: string[] = [];
const fakes: Fake[] = [];

async function setup(
  profiles: Record<string, { apiBaseUrl: string; token: string }>,
  active: string
) {
  const home = await fs.mkdtemp(path.join(os.tmpdir(), 'crc-migrate-test-'));
  scratch.push(home);
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  await fs.ensureDir(path.join(home, '.crawlee-cloud'));
  await fs.writeJson(path.join(home, '.crawlee-cloud', 'config.json'), {
    activeProfile: active,
    profiles,
  });
  vi.resetModules();
  return import('../src/commands/migrate.js');
}

async function fake(data: FakeData, version?: string) {
  const f = await startFake(data, version);
  fakes.push(f);
  return f;
}

function capture() {
  const out: string[] = [];
  const err: string[] = [];
  return { out, err, io: { out: (l: string) => out.push(l), err: (l: string) => err.push(l) } };
}

beforeEach(() => {
  for (const k of ENV_KEYS) delete process.env[k];
});
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((f) => f.close()));
});
afterAll(async () => {
  process.env.HOME = SAVED.HOME;
  process.env.USERPROFILE = SAVED.USERPROFILE;
  await Promise.all(scratch.map((d) => fs.remove(d)));
});

const actors = (names: string[]) => names.map((n) => ({ id: `id-${n}`, name: n }));

describe('migrate --dry-run', () => {
  it('makes only GET requests and prints a table with versions', async () => {
    const src = await fake(
      {
        acts: actors(['a1', 'a2']),
        versions: { 'id-a1': [{ id: 'v1', versionNumber: '0.1' }] },
        builds: { 'id-a1': [{ id: 'b1', buildNumber: '0.1.1' }] },
        schedules: [{ id: 's1', name: 'nightly' }],
        webhooks: [
          { id: 'w1', requestUrl: 'https://example.com/h', eventTypes: ['ACTOR.RUN.FAILED'] },
        ],
        datasets: [
          { id: 'd1', name: 'named', stats: { storageBytes: 2048 } },
          { id: 'd2' }, // unnamed: not moved
        ],
        stores: [{ id: 'k1', name: 'kv', stats: { storageBytes: 1024 } }],
        tasks: [{ id: 't1', name: 'task-one' }],
      },
      '9.9.9'
    );
    const tgt = await fake({ tasks: [], versions: {}, builds: {} }, '8.8.8');
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    const code = await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: TO_FLAG_TOKEN }, c.io);
    expect(code).toBe(0);
    const text = c.out.join('\n');
    expect(text).toContain('Source:');
    expect(text).toContain('(v9.9.9)');
    expect(text).toContain('(v8.8.8)');
    expect(text).toContain('Actors');
    expect(text).toContain('Request queues');
    expect(text).toContain('would be created disabled');
    expect(text).toContain('needs a build on the target');
    expect([...src.requests, ...tgt.requests].length).toBeGreaterThan(5);
    for (const r of [...src.requests, ...tgt.requests]) expect(r.method).toBe('GET');
  });

  it('paginates past 1000 items per list (server caps pages at 300)', async () => {
    const many = Array.from({ length: 1234 }, (_, i) => ({ id: `s${i}`, name: `sched-${i}` }));
    const src = await fake({ schedules: many, maxPage: 300 });
    const tgt = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    const code = await mod.runMigrate(
      { dryRun: true, json: true, to: tgt.url, toToken: TO_FLAG_TOKEN },
      c.io
    );
    expect(code).toBe(0);
    const json = JSON.parse(c.out.join('\n'));
    const row = json.resources.find((r: { resource: string }) => r.resource === 'schedules');
    expect(row.count).toBe(1234);
    const pages = src.requests.filter((r) => r.path === '/v2/schedules').length;
    expect(pages).toBe(5);
  });

  it('reports names that already exist on the target as conflicts', async () => {
    const src = await fake({
      acts: actors(['same', 'new']),
      schedules: [{ id: 's', name: 'dup' }],
      datasets: [{ id: 'd', name: 'ds-dup' }],
      webhooks: [{ id: 'w', requestUrl: 'https://h/x', eventTypes: ['B', 'A'] }],
    });
    const tgt = await fake({
      acts: actors(['same']),
      schedules: [{ id: 'x', name: 'dup' }],
      datasets: [{ id: 'y', name: 'ds-dup' }],
      webhooks: [{ id: 'z', requestUrl: 'https://h/x', eventTypes: ['A', 'B'] }],
      tasks: [],
    });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    await mod.runMigrate({ dryRun: true, json: true, to: tgt.url, toToken: TO_FLAG_TOKEN }, c.io);
    const json = JSON.parse(c.out.join('\n'));
    const conflicts = (k: string) =>
      json.resources.find((r: { resource: string }) => r.resource === k).conflicts;
    expect(conflicts('actors')).toEqual(['same']);
    expect(conflicts('schedules')).toEqual(['dup']);
    expect(conflicts('datasets')).toEqual(['ds-dup']);
    expect(conflicts('webhooks')).toHaveLength(1);
  });

  it('skips tasks with a note when the target answers 404 on /v2/actor-tasks', async () => {
    const src = await fake({ tasks: [{ id: 't', name: 'x' }] });
    const tgt = await fake({ tasks: null });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    const code = await mod.runMigrate(
      { dryRun: true, json: true, to: tgt.url, toToken: TO_FLAG_TOKEN },
      c.io
    );
    expect(code).toBe(0);
    const row = JSON.parse(c.out.join('\n')).resources.find(
      (r: { resource: string }) => r.resource === 'tasks'
    );
    expect(row.status).toBe('skipped');
    expect(row.note).toContain('actor-tasks');
  });

  it('exits 1 with a clear error when the source or the target is unreachable', async () => {
    const live = await fake({ tasks: [] });
    const dead = await fake({});
    const deadUrl = dead.url;
    await dead.close();
    fakes.splice(fakes.indexOf(dead), 1);

    let mod = await setup({ default: { apiBaseUrl: deadUrl, token: SRC_TOKEN } }, 'default');
    let c = capture();
    expect(await mod.runMigrate({ dryRun: true, to: live.url, toToken: TO_FLAG_TOKEN }, c.io)).toBe(
      1
    );
    expect(c.err.join('\n')).toContain('Cannot reach');

    mod = await setup({ default: { apiBaseUrl: live.url, token: SRC_TOKEN } }, 'default');
    c = capture();
    expect(await mod.runMigrate({ dryRun: true, to: deadUrl, toToken: TO_FLAG_TOKEN }, c.io)).toBe(
      1
    );
    expect(c.err.join('\n')).toContain('Cannot reach');
  });

  it('exits 2 without --dry-run or --yes and writes nothing', async () => {
    const src = await fake({ tasks: [] });
    const tgt = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    expect(await mod.runMigrate({ to: tgt.url, toToken: TO_FLAG_TOKEN }, c.io)).toBe(2);
    expect(c.err.join('\n')).toContain('re-run with --yes to copy');
    expect(c.out.join('\n')).toContain('Actors');
    for (const r of [...src.requests, ...tgt.requests]) expect(r.method).toBe('GET');
  });

  it('never prints a token in stdout, stderr or --json, on success or failure', async () => {
    const src = await fake({ acts: actors(['a']), tasks: [] });
    const tgt = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    for (const json of [false, true]) {
      const c = capture();
      await mod.runMigrate({ dryRun: true, json, to: tgt.url, toToken: TO_FLAG_TOKEN }, c.io);
      const all = [...c.out, ...c.err].join('\n');
      for (const t of ALL_TOKENS) expect(all).not.toContain(t);
    }
    // Failure path (target rejects the path with 404 on /v2/users/me).
    const bad = await fake({});
    const badServer = bad.url;
    await bad.close();
    fakes.splice(fakes.indexOf(bad), 1);
    const c = capture();
    expect(
      await mod.runMigrate({ dryRun: true, to: badServer, toToken: TO_FLAG_TOKEN }, c.io)
    ).toBe(1);
    for (const t of ALL_TOKENS) expect([...c.out, ...c.err].join('\n')).not.toContain(t);
  });

  it('resolves the target token: --to-token, then the env var, then a saved profile', async () => {
    const src = await fake({ tasks: [] });
    const tgt = await fake({ tasks: [] });
    const mod = await setup(
      {
        default: { apiBaseUrl: src.url, token: SRC_TOKEN },
        other: { apiBaseUrl: `${tgt.url}/`, token: TGT_PROFILE_TOKEN },
      },
      'default'
    );
    const authOf = (f: Fake) =>
      new Set(f.requests.filter((r) => r.path !== '/health').map((r) => r.auth));

    // 1. --to-token wins over env and a matching profile
    process.env.CRAWLEE_CLOUD_TO_TOKEN = ENV_TOKEN;
    await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: TO_FLAG_TOKEN }, capture().io);
    expect(authOf(tgt)).toEqual(new Set([`Bearer ${TO_FLAG_TOKEN}`]));

    // 2. env wins over a matching profile
    const tgt2 = await fake({ tasks: [] });
    const mod2 = await setup(
      {
        default: { apiBaseUrl: src.url, token: SRC_TOKEN },
        other: { apiBaseUrl: tgt2.url, token: TGT_PROFILE_TOKEN },
      },
      'default'
    );
    await mod2.runMigrate({ dryRun: true, to: tgt2.url }, capture().io);
    expect(authOf(tgt2)).toEqual(new Set([`Bearer ${ENV_TOKEN}`]));

    // 3. profile only
    delete process.env.CRAWLEE_CLOUD_TO_TOKEN;
    const tgt3 = await fake({ tasks: [] });
    const mod3 = await setup(
      {
        default: { apiBaseUrl: src.url, token: SRC_TOKEN },
        other: { apiBaseUrl: tgt3.url, token: TGT_PROFILE_TOKEN },
      },
      'default'
    );
    await mod3.runMigrate({ dryRun: true, to: tgt3.url }, capture().io);
    expect(authOf(tgt3)).toEqual(new Set([`Bearer ${TGT_PROFILE_TOKEN}`]));

    // 4. nothing: clear error, exit 1
    const tgt4 = await fake({ tasks: [] });
    const c = capture();
    expect(await mod.runMigrate({ dryRun: true, to: tgt4.url }, c.io)).toBe(1);
    expect(c.err.join('\n')).toContain('No token for the target');
    expect(tgt4.requests).toHaveLength(0);
  });

  it('uses --profile as the source instead of the active profile', async () => {
    const active = await fake({ acts: actors(['from-active']), tasks: [] });
    const chosen = await fake({ acts: actors(['from-chosen']), tasks: [] });
    const tgt = await fake({ tasks: [] });
    const mod = await setup(
      {
        default: { apiBaseUrl: active.url, token: SRC_TOKEN },
        chosen: { apiBaseUrl: chosen.url, token: SRC_TOKEN },
      },
      'default'
    );
    const c = capture();
    await mod.runMigrate(
      { dryRun: true, json: true, profile: 'chosen', to: tgt.url, toToken: TO_FLAG_TOKEN },
      c.io
    );
    expect(chosen.requests.length).toBeGreaterThan(0);
    expect(active.requests).toHaveLength(0);

    const c2 = capture();
    expect(
      await mod.runMigrate({ dryRun: true, profile: 'missing', to: tgt.url, toToken: 'x' }, c2.io)
    ).toBe(1);
    expect(c2.err.join('\n')).toContain('not found');
  });

  it('is registered on the CLI program', async () => {
    const src = await fake({});
    await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const { program } = await import('../src/index.js');
    expect(program.commands.map((c) => c.name())).toContain('migrate');
  });
});

async function custom(
  handler: (req: http.IncomingMessage, res: http.ServerResponse) => void
): Promise<Fake> {
  const requests: Fake['requests'] = [];
  const server = http.createServer((req, res) => {
    requests.push({
      method: req.method ?? '',
      path: req.url ?? '',
      auth: req.headers.authorization,
    });
    handler(req, res);
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const f: Fake = {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
  fakes.push(f);
  return f;
}

const WEBHOOK_SECRET = 'whsecret-QQQ999';
const everything = (c: ReturnType<typeof capture>) => [...c.out, ...c.err].join('\n');

describe('migrate --dry-run hardening', () => {
  it('rejects base URLs with credentials, query or hash without echoing them', async () => {
    const ok = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: ok.url, token: SRC_TOKEN } }, 'default');
    for (const bad of [
      `http://user:pw-SECRET@127.0.0.1:1`,
      `${ok.url}/?key=pw-SECRET`,
      `${ok.url}/#pw-SECRET`,
    ]) {
      const c = capture();
      expect(await mod.runMigrate({ dryRun: true, to: bad, toToken: TO_FLAG_TOKEN }, c.io)).toBe(1);
      expect(everything(c)).toContain('Invalid API URL');
      expect(everything(c)).not.toContain('pw-SECRET');
    }
    // A bad source URL in the profile.
    const mod2 = await setup(
      { default: { apiBaseUrl: 'http://u:pw-SECRET@127.0.0.1:1', token: SRC_TOKEN } },
      'default'
    );
    const c = capture();
    expect(await mod2.runMigrate({ dryRun: true, to: ok.url, toToken: TO_FLAG_TOKEN }, c.io)).toBe(
      1
    );
    expect(everything(c)).not.toContain('pw-SECRET');
    expect(ok.requests).toHaveLength(0);
  });

  it('reports a thrown fetch error by name and code only', async () => {
    const src = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const spy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(
      Object.assign(new TypeError(`boom ${SRC_TOKEN} ${TO_FLAG_TOKEN}`), {
        cause: { code: 'ECONNREFUSED' },
      })
    );
    try {
      const c = capture();
      expect(
        await mod.runMigrate({ dryRun: true, to: src.url, toToken: TO_FLAG_TOKEN }, c.io)
      ).toBe(1);
      expect(everything(c)).toContain('Cannot reach');
      expect(everything(c)).toContain('TypeError ECONNREFUSED');
      expect(everything(c)).not.toContain('boom');
      for (const t of ALL_TOKENS) expect(everything(c)).not.toContain(t);
    } finally {
      spy.mockRestore();
    }
  });

  it('labels webhook conflicts by id and origin only', async () => {
    const hook = {
      requestUrl: `https://hooks.example.com/path/x?secret=${WEBHOOK_SECRET}`,
      eventTypes: ['A'],
    };
    const src = await fake({ webhooks: [{ id: 'wh-src', ...hook }], tasks: [] });
    const tgt = await fake({ webhooks: [{ id: 'wh-tgt', ...hook }], tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    for (const json of [true, false]) {
      const c = capture();
      expect(
        await mod.runMigrate({ dryRun: true, json, to: tgt.url, toToken: TO_FLAG_TOKEN }, c.io)
      ).toBe(0);
      expect(everything(c)).toContain('wh-src');
      expect(everything(c)).toContain('https://hooks.example.com');
      expect(everything(c)).not.toContain(WEBHOOK_SECRET);
      expect(everything(c)).not.toContain('/path/x');
    }
  });

  it('treats a redirect as an error and never follows it', async () => {
    const landing = await custom((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":{}}');
    });
    const redirecting = await custom((_req, res) => {
      res.writeHead(302, { location: `${landing.url}/v2/users/me` });
      res.end();
    });
    const ok = await fake({ tasks: [] });
    const mod = await setup(
      { default: { apiBaseUrl: redirecting.url, token: SRC_TOKEN } },
      'default'
    );
    const c = capture();
    expect(await mod.runMigrate({ dryRun: true, to: ok.url, toToken: TO_FLAG_TOKEN }, c.io)).toBe(
      1
    );
    expect(everything(c)).toContain('redirected to another location; update the URL');
    expect(landing.requests).toHaveLength(0);
  });

  it('never leaks any token or secret, on every token path and error path', async () => {
    const echo = (code: number) =>
      custom((req, res) => {
        res.writeHead(code, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `bad auth ${req.headers.authorization}` }));
      });
    const good = await fake({
      tasks: [],
      webhooks: [
        { id: 'w', requestUrl: `https://h.example/p?secret=${WEBHOOK_SECRET}`, eventTypes: [] },
      ],
    });
    const good2 = await fake({
      tasks: [],
      webhooks: [
        { id: 'w2', requestUrl: `https://h.example/p?secret=${WEBHOOK_SECRET}`, eventTypes: [] },
      ],
    });
    const src401 = await echo(401);
    const tgt401 = await echo(401);
    const src500 = await echo(500);

    const cases: Array<{
      source: string;
      to: string;
      toToken?: string;
      env?: string;
      profileTarget?: boolean;
      code: number;
    }> = [
      { source: good.url, to: good2.url, toToken: TO_FLAG_TOKEN, code: 0 },
      { source: good.url, to: good2.url, env: ENV_TOKEN, code: 0 },
      { source: good.url, to: good2.url, profileTarget: true, code: 0 },
      { source: src401.url, to: good2.url, toToken: TO_FLAG_TOKEN, code: 1 },
      { source: good.url, to: tgt401.url, toToken: TO_FLAG_TOKEN, code: 1 },
      { source: good.url, to: tgt401.url, env: ENV_TOKEN, code: 1 },
      { source: src500.url, to: good2.url, toToken: TO_FLAG_TOKEN, code: 1 },
    ];
    for (const k of cases) {
      const profiles: Record<string, { apiBaseUrl: string; token: string }> = {
        default: { apiBaseUrl: k.source, token: SRC_TOKEN },
      };
      if (k.profileTarget) profiles.t = { apiBaseUrl: k.to, token: TGT_PROFILE_TOKEN };
      const mod = await setup(profiles, 'default');
      if (k.env) process.env.CRAWLEE_CLOUD_TO_TOKEN = k.env;
      else delete process.env.CRAWLEE_CLOUD_TO_TOKEN;
      for (const json of [false, true]) {
        const c = capture();
        const code = await mod.runMigrate(
          { dryRun: true, json, to: k.to, toToken: k.toToken },
          c.io
        );
        expect(code).toBe(k.code);
        for (const t of [...ALL_TOKENS, WEBHOOK_SECRET]) expect(everything(c)).not.toContain(t);
      }
    }
  });

  it('stops paging when the server ignores offset', async () => {
    const same = Array.from({ length: 100 }, (_, i) => ({ id: `s${i}`, name: `n${i}` }));
    const stubborn = await custom((req, res) => {
      const u = new URL(req.url ?? '/', 'http://x');
      res.writeHead(u.pathname === '/v2/users/me' || u.pathname === '/health' ? 200 : 200, {
        'content-type': 'application/json',
      });
      if (u.pathname === '/v2/schedules') {
        res.end(JSON.stringify({ data: { items: same, total: 5000 } }));
      } else if (u.pathname === '/v2/users/me') {
        res.end('{"data":{}}');
      } else if (u.pathname === '/health') {
        res.end('{}');
      } else {
        res.end(JSON.stringify({ data: { items: [], total: 0 } }));
      }
    });
    const tgt = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: stubborn.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    expect(
      await mod.runMigrate({ dryRun: true, json: true, to: tgt.url, toToken: 'x' }, c.io)
    ).toBe(0);
    const row = JSON.parse(c.out.join('\n')).resources.find(
      (r: { resource: string }) => r.resource === 'schedules'
    );
    expect(row.count).toBe(100);
    expect(stubborn.requests.filter((r) => r.path.startsWith('/v2/schedules'))).toHaveLength(2);
  });

  it('sums estimatedBytes and matches profile URLs by origin case and trailing slash only', async () => {
    const src = await fake({
      datasets: [{ id: 'd', name: 'a', stats: { storageBytes: 100 } }],
      stores: [{ id: 'k', name: 'b', stats: { storageBytes: 50 } }],
      tasks: [],
    });
    const tgt = await fake({ tasks: [] });
    const mod = await setup(
      {
        default: { apiBaseUrl: src.url, token: SRC_TOKEN },
        t: {
          apiBaseUrl: `${tgt.url.replace('127.0.0.1', '127.0.0.1')}/`,
          token: TGT_PROFILE_TOKEN,
        },
      },
      'default'
    );
    const c = capture();
    await mod.runMigrate({ dryRun: true, json: true, to: tgt.url }, c.io);
    expect(JSON.parse(c.out.join('\n')).estimatedBytes).toBe(150);
    expect(tgt.requests.some((r) => r.auth === `Bearer ${TGT_PROFILE_TOKEN}`)).toBe(true);

    const cfg = await import('../src/utils/config.js');
    expect(await cfg.findProfileByApiUrl(tgt.url.toUpperCase())).toBeDefined();
    expect(await cfg.findProfileByApiUrl(`${tgt.url}/Other`)).toBeUndefined();
  });
});

describe('migrate --dry-run review fixes', () => {
  const planOf = async (
    srcData: FakeData,
    tgtData: FakeData
  ): Promise<{
    rows: Array<{ resource: string; count: number; conflicts: string[] }>;
    src: Fake;
    tgt: Fake;
  }> => {
    const src = await fake(srcData);
    const tgt = await fake(tgtData);
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    expect(
      await mod.runMigrate({ dryRun: true, json: true, to: tgt.url, toToken: TO_FLAG_TOKEN }, c.io)
    ).toBe(0);
    return { rows: JSON.parse(c.out.join('\n')).resources, src, tgt };
  };
  const row = (rows: Array<{ resource: string }>, k: string) =>
    rows.find((r) => r.resource === k) as { count: number; conflicts: string[] };

  it('I1: lists only own Actors (my=1) and skips ones owned by someone else', async () => {
    const store = [
      { id: 'id-store1', name: 'store1', username: 'apify' },
      { id: 'id-store2', name: 'store2', username: 'apify' },
      { id: 'id-mine', name: 'mine', username: 'tester' },
    ];
    const { rows, src, tgt } = await planOf(
      {
        me: { username: 'tester', id: 'u1' },
        storeActs: store,
        acts: [
          { id: 'id-mine', name: 'mine', username: 'tester', userId: 'u1' },
          { id: 'id-other', name: 'other', username: 'someone-else', userId: 'u2' },
        ],
        tasks: [],
      },
      { acts: [], tasks: [] }
    );
    expect(row(rows, 'actors').count).toBe(1);
    for (const f of [src, tgt]) {
      const calls = f.requests.filter((r) => r.path === '/v2/acts');
      expect(calls.length).toBeGreaterThan(0);
    }
    expect(src.requests.filter((r) => r.path.startsWith('/v2/acts/')).map((r) => r.path)).toEqual([
      '/v2/acts/id-mine/versions',
      '/v2/acts/id-mine/builds',
    ]);
  });

  it('I1: sends my=1 on the source and the target Actor lists', async () => {
    const seen: string[] = [];
    const rec = async (d: FakeData) => {
      const f = await startFake(d);
      fakes.push(f);
      return f;
    };
    const src = await rec({ acts: actors(['a']), tasks: [] });
    const tgt = await rec({ acts: [], tasks: [] });
    const origFetch = globalThis.fetch;
    const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
      const u = String(input instanceof Request ? input.url : input);
      if (new URL(u).pathname === '/v2/acts') seen.push(new URL(u).search);
      return origFetch(input, init);
    });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: TO_FLAG_TOKEN }, capture().io);
    spy.mockRestore();
    expect(seen).toHaveLength(2);
    for (const q of seen) expect(new URLSearchParams(q).get('my')).toBe('1');
  });

  it('I2: refuses when the target token and URL equal the source (exit 2, no requests)', async () => {
    const src = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    for (const opts of [{ toToken: SRC_TOKEN, to: `${src.url}/` }, { to: src.url }]) {
      if (!opts.toToken) process.env.CRAWLEE_CLOUD_TO_TOKEN = SRC_TOKEN;
      const c = capture();
      expect(await mod.runMigrate({ dryRun: true, ...opts }, c.io)).toBe(2);
      expect(c.err.join('\n')).toContain('same');
      expect(everything(c)).not.toContain(SRC_TOKEN);
    }
    expect(src.requests).toHaveLength(0);
  });

  it('I2: a profile for --to that holds the source token on the same URL is also refused', async () => {
    const src = await fake({ tasks: [] });
    const mod = await setup(
      {
        default: { apiBaseUrl: src.url, token: SRC_TOKEN },
        copy: { apiBaseUrl: src.url, token: SRC_TOKEN },
      },
      'default'
    );
    expect(await mod.runMigrate({ dryRun: true, to: src.url }, capture().io)).toBe(2);
    expect(src.requests).toHaveLength(0);
  });

  it('I3: webhooks with the same URL and events but different Actors are different keys', async () => {
    const hook = (id: string, actorId: string) => ({
      id,
      requestUrl: 'https://h.example/p',
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      condition: { actorId },
    });
    const { rows } = await planOf(
      {
        acts: actors(['alpha', 'beta']),
        tasks: [],
        webhooks: [hook('w1', 'id-alpha'), hook('w2', 'id-beta')],
      },
      {
        acts: [
          { id: 'tgt-1', name: 'alpha' },
          { id: 'tgt-2', name: 'beta' },
        ],
        tasks: [],
        webhooks: [hook('t1', 'tgt-1')],
      }
    );
    const w = row(rows, 'webhooks');
    expect(w.count).toBe(2);
    expect(w.conflicts).toHaveLength(1);
    expect(w.conflicts[0]).toContain('w1');
  });

  it('I3: task-conditioned webhooks map the task id to its name', async () => {
    const hook = (id: string, taskId: string) => ({
      id,
      requestUrl: 'https://h.example/p',
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      condition: { actorTaskId: taskId },
    });
    const { rows } = await planOf(
      { acts: [], tasks: [{ id: 's-t', name: 'nightly' }], webhooks: [hook('w1', 's-t')] },
      { acts: [], tasks: [{ id: 't-t', name: 'nightly' }], webhooks: [hook('t1', 't-t')] }
    );
    expect(row(rows, 'webhooks').conflicts).toHaveLength(1);
  });

  it('I4: ad-hoc and run-conditioned webhooks are not planned', async () => {
    const base = { requestUrl: 'https://h.example/p', eventTypes: ['ACTOR.RUN.SUCCEEDED'] };
    const { rows } = await planOf(
      {
        acts: [],
        tasks: [],
        webhooks: [
          { id: 'adhoc', ...base, isAdHoc: true, condition: { actorId: 'x' } },
          { id: 'run', ...base, condition: { actorRunId: 'r1' } },
          { id: 'real', requestUrl: 'https://h.example/q', eventTypes: [], condition: {} },
        ],
      },
      { acts: [], tasks: [], webhooks: [] }
    );
    expect(row(rows, 'webhooks').count).toBe(1);
  });

  it('N1: --to-token prints a stderr warning (without the token); env and profile do not', async () => {
    const src = await fake({ tasks: [] });
    const tgt = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: TO_FLAG_TOKEN }, c.io);
    expect(c.err.join('\n')).toMatch(/--to-token/);
    expect(c.err.join('\n')).toMatch(/CRAWLEE_CLOUD_TO_TOKEN/);
    expect(everything(c)).not.toContain(TO_FLAG_TOKEN);

    process.env.CRAWLEE_CLOUD_TO_TOKEN = ENV_TOKEN;
    const c2 = capture();
    await mod.runMigrate({ dryRun: true, to: tgt.url }, c2.io);
    expect(c2.err).toHaveLength(0);
  });

  it('N1: --to-token - reads the token from stdin, without a warning', async () => {
    const src = await fake({ tasks: [] });
    const tgt = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    const io = { ...c.io, readStdin: async () => `${TO_FLAG_TOKEN}\n` };
    expect(await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: '-' }, io)).toBe(0);
    expect(tgt.requests.some((r) => r.auth === `Bearer ${TO_FLAG_TOKEN}`)).toBe(true);
    expect(everything(c)).not.toContain(TO_FLAG_TOKEN);
    expect(c.err).toHaveLength(0);
  });

  it('N1: an empty stdin is an error', async () => {
    const src = await fake({ tasks: [] });
    const tgt = await fake({ tasks: [] });
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    const io = { ...c.io, readStdin: async () => '\n' };
    expect(await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: '-' }, io)).toBe(1);
    expect(tgt.requests).toHaveLength(0);
  });
});
