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
    if (p === '/v2/users/me') return send(200, { data: { username: 'tester' } });
    if (p === '/v2/acts') return list(data.acts);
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

  it('exits 2 without --dry-run and makes no request', async () => {
    const src = await fake({});
    const mod = await setup({ default: { apiBaseUrl: src.url, token: SRC_TOKEN } }, 'default');
    const c = capture();
    expect(await mod.runMigrate({ to: src.url }, c.io)).toBe(2);
    expect(c.err.join('\n')).toContain('not available yet');
    expect(c.err.join('\n')).toContain('--dry-run');
    expect(src.requests).toHaveLength(0);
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

  it('resolves the target token: saved profile, then --to-token, then the env var', async () => {
    const src = await fake({ tasks: [] });
    const tgt = await fake({ tasks: [] });
    const mod = await setup(
      {
        default: { apiBaseUrl: src.url, token: SRC_TOKEN },
        other: { apiBaseUrl: `${tgt.url}/`, token: TGT_PROFILE_TOKEN },
      },
      'default'
    );
    const authOf = () =>
      new Set(tgt.requests.filter((r) => r.path !== '/health').map((r) => r.auth));

    // 1. matching profile wins over flag and env
    process.env.CRAWLEE_CLOUD_TO_TOKEN = ENV_TOKEN;
    await mod.runMigrate({ dryRun: true, to: tgt.url, toToken: TO_FLAG_TOKEN }, capture().io);
    expect(authOf()).toEqual(new Set([`Bearer ${TGT_PROFILE_TOKEN}`]));

    // 2. no profile match: --to-token before env
    const tgt2 = await fake({ tasks: [] });
    await mod.runMigrate({ dryRun: true, to: tgt2.url, toToken: TO_FLAG_TOKEN }, capture().io);
    expect(tgt2.requests.some((r) => r.auth === `Bearer ${TO_FLAG_TOKEN}`)).toBe(true);
    expect(tgt2.requests.some((r) => r.auth === `Bearer ${ENV_TOKEN}`)).toBe(false);

    // 3. env only
    const tgt3 = await fake({ tasks: [] });
    await mod.runMigrate({ dryRun: true, to: tgt3.url }, capture().io);
    expect(tgt3.requests.some((r) => r.auth === `Bearer ${ENV_TOKEN}`)).toBe(true);

    // 4. nothing: clear error, exit 1
    delete process.env.CRAWLEE_CLOUD_TO_TOKEN;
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
