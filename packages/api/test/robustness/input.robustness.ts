/**
 * Input robustness suite (#217, item 3): oversized, malformed and random
 * bodies and query strings against every route of the real API, running with
 * a capped heap. Every invalid request must get a 4xx, nothing may get a 5xx
 * or hang, and the API must stay up.
 *
 * Run with `npm run test:robustness --workspace=@crawlee-cloud/api` after
 * `npm run build`, with the same DATABASE_URL / REDIS_URL / S3_* variables as
 * the integration tests. See test/robustness/README.md.
 *
 * Known failures are listed in expected-failures.json. The run fails on a
 * failure that isn't listed (a regression) and on a listed one that now
 * passes (so the list only shrinks).
 */
import { randomBytes as cryptoRandomBytes } from 'node:crypto';
import { appendFileSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ApiProcess, MAX_BUFFERED_BODY, send, type SendResult } from './api-process.js';
import {
  ALLOWED_5XX,
  BODY_METHODS,
  BODY_SEEDS,
  FIXTURE_NAMES,
  PATH_PARAMS,
  PATH_PARAM_OVERRIDES,
  checkInventory,
  isExcluded,
  pathParams,
  routeId,
  seedKey,
  type FixtureName,
  type RouteEntry,
} from './inventory.js';
import {
  QUERY_PARAMS,
  OVERSIZED_QUERY,
  WHOLE_QUERY_CASES,
  bodyPayloads,
  fieldValues,
  hashString,
  mulberry32,
  mutate,
  queryValues,
  randomBytes,
  randomJson,
  type Expect,
  type Payload,
} from './payloads.js';

const SEED = Number(process.env.ROBUSTNESS_SEED ?? 217);
const FUZZ_RUNS = Number(process.env.ROBUSTNESS_FUZZ_RUNS ?? 20);
const QUERY_VALUES_PER_PARAM = Number(process.env.ROBUSTNESS_QUERY_VALUES_PER_PARAM ?? 2);
const HEAP_MB = Number(process.env.ROBUSTNESS_HEAP_MB ?? 256);
// Heap cap plus new space, code, and a few 10 MiB request buffers in flight.
const MAX_RSS_MB = Number(process.env.ROBUSTNESS_MAX_RSS_MB ?? 768);
const REQUEST_TIMEOUT_MS = Number(process.env.ROBUSTNESS_REQUEST_TIMEOUT_MS ?? 30_000);
// An answer this slow is a failure too: a client can tie the API up with it.
const SLOW_MS = Number(process.env.ROBUSTNESS_SLOW_MS ?? 15_000);
// One line per case, appended as the run goes (for watching a long run).
const PROGRESS_FILE = process.env.ROBUSTNESS_PROGRESS_FILE;
const PORT = Number(process.env.ROBUSTNESS_PORT ?? 3390);
const REPORT_FILE = process.env.ROBUSTNESS_REPORT;
// Comma-separated substrings of case IDs, to rerun a subset while debugging.
// A filtered run never fails on stale expected failures.
const ONLY = process.env.ROBUSTNESS_ONLY?.split(',').filter(Boolean);
// expected-failures.json is for the default draw. Any other run still fails
// on unlisted failures, but not on listed cases it didn't send or that pass.
const DEFAULT_DRAW =
  !ONLY &&
  !process.env.ROBUSTNESS_SEED &&
  !process.env.ROBUSTNESS_FUZZ_RUNS &&
  !process.env.ROBUSTNESS_QUERY_VALUES_PER_PARAM;

const EXPECTED_FILE = new URL('./expected-failures.json', import.meta.url);

type Auth = 'admin' | 'anonymous';

type Outcome =
  | 'pass'
  | '5xx'
  | 'not-4xx'
  | 'bad-envelope'
  | 'oversized-response'
  | 'hang'
  | 'slow'
  | 'crash'
  | 'connection-error';

interface CaseResult {
  id: string;
  outcome: Outcome;
  status?: number;
  ms: number;
  detail?: string;
}

const workDir = mkdtempSync(join(tmpdir(), 'crawlee-robustness-'));
const routesFile = join(workDir, 'routes.json');
const ADMIN_EMAIL_PREFIX = 'robustness-';
const ADMIN_EMAIL_DOMAIN = '@robustness.invalid';
const adminEmail = `${ADMIN_EMAIL_PREFIX}${cryptoRandomBytes(6).toString('hex')}${ADMIN_EMAIL_DOMAIN}`;
const adminPassword = cryptoRandomBytes(18).toString('hex');

const api = new ApiProcess({
  port: PORT,
  heapMb: HEAP_MB,
  routesFile,
  env: {
    ...(process.env as Record<string, string>),
    NODE_ENV: process.env.NODE_ENV ?? 'development',
    API_SECRET: process.env.API_SECRET ?? cryptoRandomBytes(32).toString('hex'),
    CORS_ORIGINS: process.env.CORS_ORIGINS ?? 'http://localhost:3000',
    ADMIN_EMAIL: adminEmail,
    ADMIN_PASSWORD: adminPassword,
    // Background jobs only add noise to the log and the RSS peak.
    RETENTION_ENABLED: 'false',
    SCALER_ENABLED: 'false',
    LOG_LEVEL: process.env.ROBUSTNESS_LOG_LEVEL ?? 'warn',
  },
});

let routes: RouteEntry[] = [];
let token = '';
const fixtures = {} as Record<FixtureName, string>;
const results: CaseResult[] = [];

async function call(
  method: string,
  path: string,
  body?: unknown,
  auth = true
): Promise<{ status: number; json: any }> {
  const r = await send(api.baseUrl, {
    method,
    path,
    headers: {
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(auth ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body !== undefined ? Buffer.from(JSON.stringify(body)) : undefined,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  if (r.kind !== 'response') throw new Error(`${method} ${path}: ${r.kind}`);
  const text = r.body.toString('utf8');
  let json: any;
  try {
    json = JSON.parse(text);
  } catch {
    json = text;
  }
  return { status: r.status, json };
}

async function create(method: string, path: string, body: unknown): Promise<string> {
  const r = await call(method, path, body);
  const id = r.json?.data?.id as string | undefined;
  if (r.status >= 300 || !id) {
    throw new Error(`fixture ${method} ${path} -> ${String(r.status)} ${JSON.stringify(r.json)}`);
  }
  return id;
}

async function createFixtures(): Promise<void> {
  const login = await call('POST', '/v2/auth/login', {
    email: adminEmail,
    password: adminPassword,
  });
  const jwt = login.json?.data?.token as string;
  if (!jwt) throw new Error(`admin login failed: ${JSON.stringify(login.json)}`);
  // The JWT, not an API key: API keys authenticate as role `user`, and the
  // admin-only routes would then answer 403 before reading any input.
  token = jwt;
  const key = await call('POST', '/v2/auth/api-keys', { name: 'robustness' });
  fixtures.keyId = key.json?.data?.id as string;

  const suffix = cryptoRandomBytes(4).toString('hex');
  fixtures.actorId = await create('POST', '/v2/acts', {
    name: `robustness-${suffix}`,
    defaultRunOptions: { image: 'alpine:3' },
  });
  const actor = `/v2/acts/${fixtures.actorId}`;
  fixtures.versionId = await create('POST', `${actor}/versions`, { versionNumber: '0.0' });
  fixtures.buildId = await create('POST', `${actor}/builds`, {});
  fixtures.runId = await create('POST', `${actor}/runs`, { a: 1 });
  fixtures.logRunId = await create('POST', `${actor}/runs`, { a: 2 });
  fixtures.datasetId = await create('POST', '/v2/datasets', { name: `robustness-${suffix}` });
  fixtures.storeId = await create('POST', '/v2/key-value-stores', { name: `robustness-${suffix}` });
  fixtures.key = 'robustness-key';
  const record = await call(
    'PUT',
    `/v2/key-value-stores/${fixtures.storeId}/records/${fixtures.key}`,
    { a: 1 }
  );
  if (record.status >= 300) throw new Error(`fixture record -> ${String(record.status)}`);
  fixtures.queueId = await create('POST', '/v2/request-queues', { name: `robustness-${suffix}` });
  const request = await call('POST', `/v2/request-queues/${fixtures.queueId}/requests`, {
    url: 'https://example.com/fixture',
  });
  fixtures.requestId = request.json?.data?.requestId as string;
  if (!fixtures.requestId) throw new Error(`fixture request: ${JSON.stringify(request.json)}`);
  fixtures.webhookId = await create('POST', '/v2/webhooks', {
    eventTypes: ['ACTOR.RUN.FAILED'],
    requestUrl: 'https://robustness.invalid/hook',
    isEnabled: false,
  });
  fixtures.scheduleId = await create('POST', '/v2/schedules', {
    actorId: fixtures.actorId,
    name: 'robustness',
    cronExpression: '0 0 1 1 *',
    isEnabled: false,
  });
  for (const name of FIXTURE_NAMES) {
    if (!fixtures[name]) throw new Error(`fixture ${name} was not created`);
  }
}

/**
 * Concrete path for a route. DELETE routes get IDs that don't exist, so the
 * fixtures the other routes need survive: their query handling is what's
 * tested there.
 */
function concretePath(route: RouteEntry): string {
  let path = route.url;
  for (const param of pathParams(route.url)) {
    const fixture = PATH_PARAM_OVERRIDES[seedKey(route)]?.[param] ?? PATH_PARAMS[param];
    const value = route.method === 'DELETE' ? `robustness-missing-${param}` : fixtures[fixture];
    path = path.replace(`:${param}`, encodeURIComponent(value));
  }
  return path;
}

const runTag = cryptoRandomBytes(4).toString('hex');

function fillSeed(seed: unknown): unknown {
  return JSON.parse(
    JSON.stringify(seed)
      .replace(/"\$([A-Za-z]+)"/g, (m, name: string) =>
        name in fixtures ? JSON.stringify(fixtures[name as FixtureName]) : m
      )
      .replace(/\$tag/g, runTag)
  ) as unknown;
}

interface Case {
  id: string;
  route: RouteEntry;
  auth: Auth;
  /** Built when the case runs: the big bodies would not all fit in memory at once. */
  make: () => Payload;
  query?: string;
}

interface Named {
  name: string;
  make: () => Payload;
}

function jsonText(name: string, text: string, expect: Expect): Payload {
  return { name, body: Buffer.from(text), contentType: 'application/json', expect };
}

const VALUE_MARK = '"__robustness_value__"';

function bodyCases(route: RouteEntry): Named[] {
  const seed = fillSeed(BODY_SEEDS[seedKey(route)]);
  const out: Named[] = bodyPayloads().map((p) => ({ name: p.name, make: () => p }));
  if (seed === null) {
    // The handler reads no body; the body-level cases are all there is.
  } else {
    out.push({ name: 'seed', make: () => jsonText('seed', JSON.stringify(seed), 'not-5xx') });
  }
  if (seed !== null && typeof seed === 'object') {
    const target = (Array.isArray(seed) ? seed[0] : seed) as Record<string, unknown>;
    for (const field of Object.keys(target)) {
      for (const v of fieldValues()) {
        const name = `field:${field}:${v.name}`;
        out.push({
          name,
          make: () => {
            const copy: Record<string, unknown> = { ...target, [field]: '__robustness_value__' };
            const text = JSON.stringify(Array.isArray(seed) ? [copy] : copy).replace(
              VALUE_MARK,
              () => v.json()
            );
            return jsonText(name, text, 'not-5xx');
          },
        });
      }
    }
    // Prototype keys next to valid fields, where a handler might spread them.
    out.push({
      name: 'seed-with-proto-key',
      make: () =>
        jsonText(
          'seed-with-proto-key',
          JSON.stringify(seed).replace(/^(\[?)\{/, '$1{"__proto__":{"x":1},'),
          '4xx'
        ),
    });
  }
  // Drawn now, in order, so every case ID maps to the same body for a seed.
  const rnd = mulberry32(SEED ^ hashString(seedKey(route)));
  for (let i = 0; i < FUZZ_RUNS; i++) {
    const value = seed !== null && rnd() < 0.6 ? mutate(seed, rnd) : randomJson(rnd);
    const name = `fuzz#${String(i)}`;
    const text = JSON.stringify(value);
    out.push({ name, make: () => jsonText(name, text, 'not-5xx') });
  }
  const types = ['application/octet-stream', 'text/plain', 'application/json'];
  for (let i = 0; i < types.length; i++) {
    const name = `random-bytes#${String(i)}`;
    const body = randomBytes(rnd, 1 + Math.floor(rnd() * 4096));
    // Random bytes are never valid JSON (they'd need to parse by chance).
    const expect: Expect = types[i] === 'application/json' ? '4xx' : 'not-5xx';
    out.push({ name, make: () => ({ name, body, contentType: types[i], expect }) });
  }
  return out;
}

/**
 * Query cases for one route: the whole-query ones, every parameter set to
 * each hostile value at once, and each parameter alone with
 * QUERY_VALUES_PER_PARAM of its values, drawn per route (all of them would be
 * ~300 requests a route). `token` always gets the same two, which the
 * anonymous pass reuses.
 */
function queryCases(route: RouteEntry): { name: string; qs: string }[] {
  const out = [...WHOLE_QUERY_CASES];
  const shared = QUERY_PARAMS.filter((p) => p !== 'token' && p !== 'waitForFinish');
  // Not `long`: every parameter 8000 characters long is over Node's 16 KiB
  // header limit, which the `oversized-query` case covers once.
  for (const v of queryValues('limit').filter((x) => x.name !== 'long')) {
    const qs = shared.map((p) => queryValues(p).find((x) => x.name === v.name).qs).join('&');
    out.push({ name: `query:all:${v.name}`, qs });
  }
  const rnd = mulberry32(SEED ^ hashString(`query ${routeId(route)}`));
  for (const param of QUERY_PARAMS) {
    let values = queryValues(param);
    if (param === 'token') {
      values = values.filter((v) => v.name === 'long' || v.name === 'repeated');
    } else {
      values = values
        .map((v) => ({ v, k: rnd() }))
        .sort((a, b) => a.k - b.k)
        .slice(0, QUERY_VALUES_PER_PARAM)
        .map((x) => x.v);
    }
    for (const v of values) out.push({ name: `query:${param}:${v.name}`, qs: v.qs });
  }
  return out;
}

/** Body cases sent without credentials: authentication must still fail cleanly. */
const ANONYMOUS_BODY_CASES = new Set([
  'no-body',
  'invalid-json',
  'huge-array',
  'deep-arrays-200k',
  'over-body-limit',
  'gzip-bomb',
  'proto-key',
  'seed',
  'fuzz#0',
  'fuzz#1',
  'random-bytes#1',
]);
const ANONYMOUS_QUERY_CASES = new Set([
  'proto-keys',
  'many-params',
  'query:token:long',
  'query:token:repeated',
]);

function buildCases(): Case[] {
  const cases: Case[] = [];
  const health: RouteEntry = { method: 'GET', url: '/health/live' };
  cases.push({
    id: `${routeId(health)} :: oversized-query :: anonymous`,
    route: health,
    auth: 'anonymous',
    make: () => ({ name: 'oversized-query', expect: '4xx' }),
    query: OVERSIZED_QUERY,
  });
  for (const route of routes) {
    if (isExcluded(route)) continue;
    const queries = queryCases(route);
    const rid = routeId(route);
    const add = (auth: Auth, c: Named, query?: string) =>
      cases.push({ id: `${rid} :: ${c.name} :: ${auth}`, route, auth, make: c.make, query });

    const body = BODY_METHODS.has(route.method);
    if (body) {
      for (const c of bodyCases(route)) {
        add('admin', c);
        if (ANONYMOUS_BODY_CASES.has(c.name)) add('anonymous', c);
      }
    }
    // Query cases send the seed body, so they reach the same handler code.
    const seed = body ? fillSeed(BODY_SEEDS[seedKey(route)]) : null;
    const seedText = seed === null ? undefined : JSON.stringify(seed);
    for (const q of queries) {
      const c: Named = {
        name: q.name,
        make: () =>
          seedText === undefined
            ? { name: q.name, expect: 'not-5xx' }
            : jsonText(q.name, seedText, 'not-5xx'),
      };
      add('admin', c, q.qs);
      if (ANONYMOUS_QUERY_CASES.has(q.name)) add('anonymous', c, q.qs);
    }
  }
  return cases;
}

/** Routes that answer without credentials; found by asking, not listed by hand. */
const publicRoutes = new Set<string>();

async function findPublicRoutes(): Promise<void> {
  for (const route of routes) {
    if (isExcluded(route)) continue;
    const seed = BODY_METHODS.has(route.method) ? fillSeed(BODY_SEEDS[seedKey(route)]) : undefined;
    const r = await call(route.method, concretePath(route), seed ?? undefined, false);
    if (r.status !== 401 && r.status !== 403) publicRoutes.add(routeId(route));
  }
}

function checkEnvelope(body: Buffer, truncated: boolean): string | undefined {
  if (truncated) {
    // Only the start was kept; the envelope's keys come first.
    return /^\{"error":\{"type":"[^"]*","message":"/.test(body.subarray(0, 4096).toString('utf8'))
      ? undefined
      : `no {error:{type,message}} at the start of a ${String(body.length)}+ byte answer`;
  }
  let parsed: any;
  try {
    parsed = JSON.parse(body.toString('utf8'));
  } catch {
    return `not JSON: ${body.toString('utf8').slice(0, 120)}`;
  }
  const e = parsed?.error;
  if (typeof e?.type !== 'string' || typeof e?.message !== 'string') {
    return `no {error:{type,message}}: ${JSON.stringify(parsed).slice(0, 160)}`;
  }
  return undefined;
}

async function runCase(c: Case): Promise<CaseResult> {
  const payload = c.make();
  const headers: Record<string, string> = {};
  if (c.auth === 'admin') headers.authorization = `Bearer ${token}`;
  if (payload.contentType) headers['content-type'] = payload.contentType;
  if (payload.contentEncoding) headers['content-encoding'] = payload.contentEncoding;
  const path = concretePath(c.route) + (c.query ? `?${c.query}` : '');
  const r: SendResult = await send(api.baseUrl, {
    method: c.route.method,
    path,
    headers,
    body: payload.body,
    chunked: payload.chunked,
    timeoutMs: REQUEST_TIMEOUT_MS,
  });
  api.sampleRss();

  if (r.kind === 'timeout' || r.kind === 'error') {
    const up = await api.healthy();
    if (!up) {
      // Give the exit event a moment to land, for the OOM message.
      await new Promise((res) => setTimeout(res, 500));
      const exit = api.exit;
      const detail = exit
        ? `exit code=${String(exit.code)} signal=${String(exit.signal)}\n${lastLines(exit.tail)}`
        : 'API stopped answering /health/live';
      await api.restart();
      return { id: c.id, outcome: 'crash', ms: r.ms, detail };
    }
    if (r.kind === 'timeout') {
      return { id: c.id, outcome: 'hang', ms: r.ms, detail: `no answer in ${String(r.ms)}ms` };
    }
    if (payload.mayReset && /EPIPE|ECONNRESET/.test(r.message)) {
      return { id: c.id, outcome: 'pass', ms: r.ms, detail: r.message };
    }
    return { id: c.id, outcome: 'connection-error', ms: r.ms, detail: r.message };
  }

  const anonymousProtected = c.auth === 'anonymous' && !publicRoutes.has(routeId(c.route));
  const expect: Expect = anonymousProtected ? '4xx' : payload.expect;
  const base = { id: c.id, status: r.status, ms: r.ms };
  const text = () => r.body.toString('utf8').slice(0, 200);
  const allowed = ALLOWED_5XX[routeId(c.route)];
  if (r.status >= 500 && allowed?.status !== r.status) {
    return { ...base, outcome: '5xx', detail: text() };
  }
  if (r.ms > SLOW_MS) return { ...base, outcome: 'slow', detail: `answered in ${String(r.ms)}ms` };
  if (expect === '4xx' && (r.status < 400 || r.status >= 500)) {
    return { ...base, outcome: 'not-4xx', detail: text() };
  }
  const sent = payload.body?.length ?? 0;
  if (r.status >= 400 && r.size > MAX_BUFFERED_BODY && r.size > 4 * sent) {
    // An error answer several times the size of the request: each invalid
    // item or key became its own issue in `details`. (An answer that quotes
    // a big invalid value back, once or twice, is not counted.)
    return { ...base, outcome: 'oversized-response', detail: `${String(r.size)} bytes` };
  }
  if (r.status >= 400 && allowed?.status !== r.status) {
    const problem = checkEnvelope(r.body, r.size > r.body.length);
    if (problem) return { ...base, outcome: 'bad-envelope', detail: problem };
  }
  return { ...base, outcome: 'pass' };
}

function lastLines(s: string): string {
  return s
    .split('\n')
    .filter((l) => l.trim() !== '')
    .slice(-6)
    .join('\n');
}

function loadExpected(): Record<string, string> {
  const raw = JSON.parse(readFileSync(EXPECTED_FILE, 'utf8')) as {
    failures: Record<string, string>;
  };
  return raw.failures;
}

/**
 * Dataset, key-value store and request queue names are unique across ALL
 * users (see the PR findings), so names an earlier run's admin created would
 * make this run's creates fail in ways that depend on the database's
 * history. Earlier runs' storages are removed first; nothing else is touched.
 */
async function removeEarlierRunsStorages(): Promise<void> {
  const client = new pg.Client({ connectionString: process.env.DATABASE_URL });
  await client.connect();
  try {
    const owners = `SELECT id FROM users WHERE email LIKE $1`;
    const pattern = `${ADMIN_EMAIL_PREFIX}%${ADMIN_EMAIL_DOMAIN}`;
    for (const table of ['datasets', 'key_value_stores', 'request_queues']) {
      await client.query(`DELETE FROM ${table} WHERE user_id IN (${owners})`, [pattern]);
    }
  } finally {
    await client.end();
  }
}

describe('input robustness', () => {
  beforeAll(async () => {
    api.migrate();
    await removeEarlierRunsStorages();
    await api.start();
    routes = (JSON.parse(readFileSync(routesFile, 'utf8')) as RouteEntry[]).filter(
      (r, i, all) => all.findIndex((o) => o.method === r.method && o.url === r.url) === i
    );
    await createFixtures();
    await findPublicRoutes();
  }, 180_000);

  afterAll(async () => {
    await api.stop();
    rmSync(workDir, { recursive: true, force: true });
  });

  it('covers every route of the running API', () => {
    const problems = checkInventory(routes);
    expect(problems).toEqual({
      missingSeeds: [],
      unknownParams: [],
      unsupportedMethods: [],
      staleSeeds: [],
      staleExclusions: [],
    });
  });

  it('answers every hostile request with a 4xx (or, where the input can be valid, no 5xx), without hanging or crashing', async () => {
    let cases = buildCases();
    if (ONLY) cases = cases.filter((c) => ONLY.some((s) => c.id.includes(s)));
    const started = Date.now();
    for (const [i, c] of cases.entries()) {
      const r = await runCase(c);
      results.push(r);
      if (PROGRESS_FILE) {
        appendFileSync(
          PROGRESS_FILE,
          `${String(i + 1)}/${String(cases.length)} ${r.outcome} ${String(r.status ?? '-')} ${String(r.ms)}ms ${r.id}\n`
        );
      }
    }

    const expected = loadExpected();
    const failed = results.filter((r) => r.outcome !== 'pass');
    const unexpected = failed.filter((r) => !(r.id in expected));
    const ran = new Set(results.map((r) => r.id));
    const failedIds = new Set(failed.map((r) => r.id));
    const stale = !DEFAULT_DRAW
      ? []
      : Object.keys(expected).filter((id) => !ran.has(id) || !failedIds.has(id));

    const byOutcome: Record<string, number> = {};
    for (const r of failed) byOutcome[r.outcome] = (byOutcome[r.outcome] ?? 0) + 1;
    const summary = {
      seed: SEED,
      cases: results.length,
      seconds: Math.round((Date.now() - started) / 1000),
      failures: failed.length,
      byOutcome,
      restarts: api.restarts,
      peakRssMb: Math.round(api.peakRss / 1024 / 1024),
      unexpected: unexpected.length,
      stale: stale.length,
    };
    console.log(`input robustness: ${JSON.stringify(summary)}`);
    if (REPORT_FILE) {
      writeFileSync(
        REPORT_FILE,
        JSON.stringify({ summary, failures: failed, stale }, null, 2) + '\n'
      );
    }
    for (const r of unexpected.slice(0, 50)) {
      console.log(`UNEXPECTED ${r.outcome} ${String(r.status ?? '')} ${r.id}\n  ${r.detail ?? ''}`);
    }
    expect(
      unexpected.map((r) => `${r.id} -> ${r.outcome} ${String(r.status ?? '')}`),
      'failures not in expected-failures.json (regressions)'
    ).toEqual([]);
    expect(stale, 'expected-failures.json entries that pass now: remove them').toEqual([]);
  }, 3_600_000);

  it('is still up afterwards, and stayed under the memory bound', async () => {
    expect(await api.live()).toBe(200);
    if (api.peakRss > 0) {
      expect(Math.round(api.peakRss / 1024 / 1024)).toBeLessThanOrEqual(MAX_RSS_MB);
    }
  });
});
