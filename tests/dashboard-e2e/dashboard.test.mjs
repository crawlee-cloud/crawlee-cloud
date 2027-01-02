/**
 * Browser test of the dashboard. Started by run.mjs, which boots the API and
 * the dashboards and passes the targets in E2E_TARGETS. For each target:
 *
 *   1. an unauthenticated visit to a private page lands on the login page,
 *   2. logging in through the form lands on the overview,
 *   3. every page under packages/dashboard/src/app renders (dynamic routes
 *      get ids seeded through the API), and
 *   4. a run started from the UI shows up, in READY (no runner is running).
 *
 * Every step fails on a console error, an uncaught page error, a failed
 * request or a 4xx/5xx response, unless ALLOWED below lists it with a reason.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { after, before, describe, test } from 'node:test';
import { chromium } from 'playwright';

const API_URL = process.env.E2E_API_URL;
const ADMIN_EMAIL = process.env.E2E_ADMIN_EMAIL;
const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const APP_DIR = process.env.E2E_DASHBOARD_SRC;
const TARGETS = JSON.parse(process.env.E2E_TARGETS ?? '[]');
const OUT_DIR = process.env.E2E_OUT_DIR;

const NAV_TIMEOUT_MS = 30_000;

/**
 * Problems that are expected and not bugs. Each entry: a predicate on a
 * problem `{ kind, text, url, status }` and why it is allowed. Keep this short;
 * a new entry needs a reason a reviewer can check.
 */
const ALLOWED = [
  // None today. Example shape:
  // {
  //   reason: 'Next.js cancels in-flight RSC prefetches when the page navigates',
  //   test: (p) => p.kind === 'requestfailed' && /[?&]_rsc=/.test(p.url),
  // },
];

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

/**
 * Every page route of the app, from the file system, so a new page is covered
 * without touching this test: `(group)` segments are dropped, `[param]`
 * segments are kept as is.
 */
export function listPageRoutes(appDir) {
  const routes = [];
  const walk = (dir, segments) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        const isGroup = /^\(.*\)$/.test(entry.name);
        walk(path.join(dir, entry.name), isGroup ? segments : [...segments, entry.name]);
      } else if (/^page\.(tsx|ts|jsx|js)$/.test(entry.name)) {
        routes.push(`/${segments.join('/')}`);
      }
    }
  };
  walk(appDir, []);
  return routes.sort();
}

/**
 * Fill the `[param]` segments of a route from the seeded resources. A dynamic
 * route without an entry here fails the test, so a new one gets a seed.
 */
function resolveRoute(route, seed) {
  const values = {
    '/actors/[name]': { name: seed.actor.name },
    '/datasets/[id]': { id: seed.datasetId },
    '/key-value-stores/[id]': { id: seed.storeId },
    '/request-queues/[id]': { id: seed.queueId },
    '/runs/[id]': { id: seed.runId },
  };
  if (!route.includes('[')) return route;
  const params = values[route];
  assert.ok(params, `no seeded value for the dynamic route ${route}: add one to resolveRoute()`);
  return route.replace(/\[([^\]]+)\]/g, (_, name) => {
    assert.ok(params[name], `no seeded value for [${name}] in ${route}`);
    return encodeURIComponent(params[name]);
  });
}

// ---------------------------------------------------------------------------
// Seeding through the API
// ---------------------------------------------------------------------------

async function api(method, pathname, { token, body } = {}) {
  const res = await fetch(`${API_URL}${pathname}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`${method} ${pathname}: HTTP ${res.status} ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : null;
}

async function seed() {
  const login = await api('POST', '/v2/auth/login', {
    body: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
  });
  const token = login.data.token;
  const suffix = Date.now().toString(36);

  const actor = (
    await api('POST', '/v2/acts', {
      token,
      body: {
        name: `e2e-actor-${suffix}`,
        title: 'E2E actor',
        // Never pulled: no runner runs in this test.
        defaultRunOptions: { image: `e2e/actor-${suffix}:latest` },
      },
    })
  ).data;

  const datasetId = (await api('POST', `/v2/datasets?name=e2e-dataset-${suffix}`, { token })).data
    .id;
  await api('POST', `/v2/datasets/${datasetId}/items`, {
    token,
    body: [
      { title: 'first', price: 1 },
      { title: 'second', price: 2 },
    ],
  });

  const storeId = (await api('POST', `/v2/key-value-stores?name=e2e-kv-${suffix}`, { token })).data
    .id;
  await api('PUT', `/v2/key-value-stores/${storeId}/records/OUTPUT`, {
    token,
    body: { hello: 'world' },
  });

  const queueId = (await api('POST', `/v2/request-queues?name=e2e-rq-${suffix}`, { token })).data
    .id;
  await api('POST', `/v2/request-queues/${queueId}/requests`, {
    token,
    body: { url: 'https://example.com/', uniqueKey: 'https://example.com/' },
  });

  // Stays READY: no runner.
  const runId = (await api('POST', `/v2/acts/${actor.id}/runs`, { token, body: {} })).data.id;

  // So the list pages render rows, not only their empty states.
  await api('POST', '/v2/webhooks', {
    token,
    body: {
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      requestUrl: 'https://example.com/hook',
      actorId: actor.id,
      description: 'e2e webhook',
    },
  });
  await api('POST', '/v2/schedules', {
    token,
    body: {
      actorId: actor.id,
      name: `e2e-schedule-${suffix}`,
      cronExpression: '0 3 * * *',
      isEnabled: false,
    },
  });

  return { token, actor, datasetId, storeId, queueId, runId };
}

// ---------------------------------------------------------------------------
// Problem collection
// ---------------------------------------------------------------------------

/** Collect console errors, page errors, failed requests and 4xx/5xx responses. */
function watch(page) {
  const problems = [];
  const add = (p) => {
    const allowed = ALLOWED.find((a) => a.test(p));
    if (allowed) console.log(`allowed (${allowed.reason}): ${p.kind} ${p.text} ${p.url}`);
    else problems.push(p);
  };
  page.on('console', (msg) => {
    if (msg.type() === 'error') {
      add({ kind: 'console', text: msg.text(), url: msg.location()?.url ?? '' });
    }
  });
  page.on('pageerror', (err) => add({ kind: 'pageerror', text: String(err), url: page.url() }));
  page.on('requestfailed', (req) =>
    add({ kind: 'requestfailed', text: req.failure()?.errorText ?? '', url: req.url() })
  );
  page.on('response', (res) => {
    if (res.status() >= 400) {
      add({ kind: 'response', text: `HTTP ${res.status()}`, url: res.url(), status: res.status() });
    }
  });
  return {
    /** Fail with every problem seen since the last call, then reset. */
    check(step) {
      const found = problems.splice(0);
      assert.deepEqual(
        found,
        [],
        `${step}: ${found.length} problem(s):\n${found.map((p) => `  ${p.kind} ${p.text} ${p.url}`).join('\n')}`
      );
    },
  };
}

/** Wait until the page has settled: network idle and no Next.js error page. */
async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: NAV_TIMEOUT_MS });
  const errorPage = await page
    .getByText(/Application error|This page could not be found|Internal Server Error/)
    .count();
  assert.equal(errorPage, 0, `${page.url()} rendered an error page`);
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

const ROUTES = listPageRoutes(APP_DIR);
let browser;
let seeded;

before(async () => {
  assert.ok(TARGETS.length > 0, 'E2E_TARGETS is empty; start this test with run.mjs');
  browser = await chromium.launch();
  seeded = await seed();
});

after(async () => {
  await browser?.close();
});

test('the route list covers the known pages', () => {
  // Guards the walker itself: if it found nothing, every page test below
  // would pass vacuously.
  for (const route of ['/', '/login', '/runs', '/runs/[id]', '/actors/[name]']) {
    assert.ok(ROUTES.includes(route), `${route} missing from ${ROUTES.join(', ')}`);
  }
});

for (const target of TARGETS) {
  describe(`${target.name} dashboard (${target.baseUrl})`, () => {
    let context;
    let page;
    let problems;
    // Browser path of a dashboard route: `/` is the bare prefix when prefixed.
    const pathOf = (route) => (route === '/' ? target.prefix || '/' : `${target.prefix}${route}`);
    const url = (route) => `${target.baseUrl}${route === '/' ? '' : route}`;

    before(async () => {
      context = await browser.newContext();
      page = await context.newPage();
      page.setDefaultTimeout(NAV_TIMEOUT_MS);
      problems = watch(page);
    });

    after(async () => {
      if (OUT_DIR && page) {
        await page
          .screenshot({ path: path.join(OUT_DIR, `last-${target.name}.png`), fullPage: true })
          .catch(() => {});
      }
      await context?.close();
    });

    test('an unauthenticated visit to a private page lands on the login page', async () => {
      await page.goto(url('/runs'));
      await page.waitForURL((u) => u.pathname === pathOf('/login'));
      await settle(page);
      await page.getByLabel(/email/i).waitFor();
      problems.check('unauthenticated visit');
    });

    test('logging in through the form lands on the overview', async () => {
      await page.goto(url('/login'));
      await page.getByLabel(/email/i).fill(ADMIN_EMAIL);
      await page.getByLabel(/password/i).fill(ADMIN_PASSWORD);
      await page.getByRole('button', { name: /sign in|log in|login/i }).click();
      // prefixPath('/') is `/dashboard/`; either form is the overview.
      await page.waitForURL((u) => [pathOf('/'), `${target.prefix}/`].includes(u.pathname));
      await settle(page);
      problems.check('login');
    });

    for (const route of ROUTES.filter((r) => r !== '/login')) {
      test(`page ${route} renders without errors`, async () => {
        const resolved = resolveRoute(route, seeded);
        await page.goto(url(resolved));
        await settle(page);
        const here = new URL(page.url()).pathname;
        assert.equal(here, pathOf(resolved), `${resolved} redirected to ${page.url()}`);
        problems.check(`page ${resolved}`);
      });
    }

    test('a run started from the UI shows up in READY', async () => {
      await page.goto(url(`/runs/new?actor=${seeded.actor.id}`));
      await settle(page);
      await page.locator('select#actor').selectOption(seeded.actor.id);
      await page.getByRole('button', { name: /execute/i }).click();
      await page.waitForURL(
        (u) => /\/runs\/[^/]+$/.test(u.pathname) && !u.pathname.endsWith('/new')
      );
      const runId = new URL(page.url()).pathname.split('/').pop();
      assert.notEqual(runId, seeded.runId);
      assert.ok(new URL(page.url()).pathname.startsWith(pathOf('/runs/')), page.url());
      await settle(page);
      await page.getByText('READY').first().waitFor();

      const run = await api('GET', `/v2/actor-runs/${runId}`, { token: seeded.token });
      assert.equal(run.data.actId, seeded.actor.id);
      assert.equal(run.data.status, 'READY');

      await page.goto(url('/runs'));
      await settle(page);
      await page.locator(`a[href$="/runs/${runId}"]`).first().waitFor();
      problems.check('start a run');
    });
  });
}
