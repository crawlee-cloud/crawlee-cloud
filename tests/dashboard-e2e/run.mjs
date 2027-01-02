/**
 * Dashboard browser test: boots the built API and two production builds of
 * the dashboard, then runs dashboard.test.mjs (node:test + Playwright) against
 * both. See README.md.
 *
 *   DATABASE_URL=... REDIS_URL=... S3_...=... npm run test:dashboard-e2e
 *
 * Targets:
 *   root      the dashboard served at http://localhost:<E2E_DASHBOARD_PORT>/
 *   prefixed  the dashboard behind proxy.mjs at
 *             http://localhost:<E2E_PROXY_PORT>/dashboard, which strips the
 *             prefix (as DigitalOcean App Platform does) and sends every other
 *             path to the API
 *
 * Each dashboard is built with `next build` and run from its standalone
 * output, as docker/Dockerfile.dashboard does. NEXT_PUBLIC_* values are
 * inlined at build time, hence one build per target. The regular
 * packages/dashboard/.next is moved aside during the builds and put back.
 */
import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startProxy } from './proxy.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..', '..');
const DASHBOARD_DIR = path.join(REPO_ROOT, 'packages', 'dashboard');
const API_ENTRY = path.join(REPO_ROOT, 'packages', 'api', 'dist', 'index.js');
const OUT_DIR = path.join(HERE, '.out');

const PREFIX = '/dashboard';
const API_PORT = Number(process.env.E2E_API_PORT ?? 3240);
const DASHBOARD_PORT = Number(process.env.E2E_DASHBOARD_PORT ?? 3241);
const PROXY_PORT = Number(process.env.E2E_PROXY_PORT ?? 3242);
const PREFIXED_DASHBOARD_PORT = Number(process.env.E2E_PREFIXED_DASHBOARD_PORT ?? 3243);
const SKIP_BUILD = process.env.E2E_SKIP_BUILD === '1';

const API_URL = `http://localhost:${API_PORT}`;
const DASHBOARD_URL = `http://localhost:${DASHBOARD_PORT}`;
const PROXY_URL = `http://localhost:${PROXY_PORT}`;

/** The two dashboard builds. `env` is what Next inlines at build time. */
const BUILDS = [
  { name: 'root', env: { NEXT_PUBLIC_API_URL: API_URL } },
  {
    name: 'prefixed',
    env: {
      // Same origin as the dashboard, like the DigitalOcean spec (${APP_URL}).
      NEXT_PUBLIC_API_URL: PROXY_URL,
      NEXT_PUBLIC_ROUTE_PREFIX: PREFIX,
      NEXT_PUBLIC_ASSET_PREFIX: PREFIX,
    },
  },
];

/** Child processes to stop on exit. */
const children = [];
const closers = [];

function log(msg) {
  console.log(`[dashboard-e2e] ${msg}`);
}

/** Run a command to completion; output goes to `logFile`. */
function exec(cmd, args, { cwd, env, logFile }) {
  return new Promise((resolve, reject) => {
    const out = fs.openSync(logFile, 'w');
    const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', out, out] });
    child.on('error', reject);
    child.on('exit', (code) => {
      fs.closeSync(out);
      if (code === 0) resolve();
      else reject(new Error(`${cmd} ${args.join(' ')} exited with ${code}; see ${logFile}`));
    });
  });
}

/** Start a long-running process; output goes to `logFile`. */
function startProcess(name, cmd, args, { cwd, env, logFile }) {
  const out = fs.openSync(logFile, 'w');
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', out, out] });
  child.on('exit', (code, signal) => {
    if (!child.stopping) log(`${name} exited (${code ?? signal}); see ${logFile}`);
  });
  children.push(child);
  return child;
}

async function waitForHttp(url, child, name, timeoutMs = 60_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`${name} exited during startup`);
    try {
      const res = await fetch(url, { redirect: 'manual', signal: AbortSignal.timeout(5000) });
      if (res.status < 500) return;
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`${name} did not answer at ${url} within ${timeoutMs / 1000}s`);
}

/** `next build` with the build's env, then copy the standalone server out. */
async function buildDashboard(build) {
  const dest = path.join(OUT_DIR, 'builds', build.name);
  log(`building the ${build.name} dashboard`);
  await exec('npx', ['next', 'build'], {
    cwd: DASHBOARD_DIR,
    env: { ...process.env, NEXT_TELEMETRY_DISABLED: '1', ...build.env },
    logFile: path.join(OUT_DIR, `build-${build.name}.log`),
  });
  fs.rmSync(dest, { recursive: true, force: true });
  const next = path.join(DASHBOARD_DIR, '.next');
  // Same layout as the production image (docker/Dockerfile.dashboard).
  fs.cpSync(path.join(next, 'standalone'), dest, { recursive: true, verbatimSymlinks: true });
  fs.cpSync(path.join(next, 'static'), path.join(dest, 'packages/dashboard/.next/static'), {
    recursive: true,
  });
  fs.cpSync(path.join(DASHBOARD_DIR, 'public'), path.join(dest, 'packages/dashboard/public'), {
    recursive: true,
  });
}

async function buildDashboards() {
  const next = path.join(DASHBOARD_DIR, '.next');
  const aside = path.join(DASHBOARD_DIR, '.next-before-e2e');
  const hadBuild = fs.existsSync(next);
  fs.rmSync(aside, { recursive: true, force: true });
  if (hadBuild) fs.renameSync(next, aside);
  try {
    for (const build of BUILDS) await buildDashboard(build);
  } finally {
    fs.rmSync(next, { recursive: true, force: true });
    if (hadBuild) fs.renameSync(aside, next);
  }
}

function startDashboard(name, port) {
  const server = path.join(OUT_DIR, 'builds', name, 'packages', 'dashboard', 'server.js');
  if (!fs.existsSync(server)) {
    throw new Error(`${server} is missing; run without E2E_SKIP_BUILD=1 first`);
  }
  const child = startProcess(`${name} dashboard`, process.execPath, [server], {
    cwd: path.dirname(server),
    env: {
      ...process.env,
      NODE_ENV: 'production',
      PORT: String(port),
      HOSTNAME: '127.0.0.1',
      NEXT_TELEMETRY_DISABLED: '1',
    },
    logFile: path.join(OUT_DIR, `dashboard-${name}.log`),
  });
  return waitForHttp(`http://127.0.0.1:${port}/login`, child, `${name} dashboard`);
}

async function stopAll() {
  for (const close of closers) await close().catch(() => {});
  await Promise.all(
    children.map(
      (child) =>
        new Promise((resolve) => {
          if (child.exitCode !== null || child.signalCode !== null) return resolve();
          child.stopping = true;
          child.once('exit', resolve);
          child.kill('SIGTERM');
          setTimeout(() => child.kill('SIGKILL'), 10_000).unref();
        })
    )
  );
}

async function main() {
  for (const name of ['DATABASE_URL', 'REDIS_URL', 'S3_ENDPOINT', 'S3_BUCKET']) {
    if (!process.env[name]) throw new Error(`${name} is not set (see README.md)`);
  }
  if (!fs.existsSync(API_ENTRY)) throw new Error(`${API_ENTRY} is missing; run npm run build`);
  fs.mkdirSync(OUT_DIR, { recursive: true });

  if (SKIP_BUILD) log('E2E_SKIP_BUILD=1: reusing the dashboard builds in .out/builds');
  else await buildDashboards();

  log('running the database migrations');
  await exec('npm', ['run', 'db:migrate', '--workspace=@crawlee-cloud/api'], {
    cwd: REPO_ROOT,
    env: process.env,
    logFile: path.join(OUT_DIR, 'migrate.log'),
  });

  // Random per boot: the API creates the admin only if its email is new.
  const adminEmail = `e2e-admin-${randomBytes(6).toString('hex')}@example.com`;
  const adminPassword = randomBytes(18).toString('hex');
  log(`starting the API on ${API_URL}`);
  const api = startProcess('API', process.execPath, [API_ENTRY], {
    cwd: path.dirname(API_ENTRY),
    env: {
      ...process.env,
      NODE_ENV: 'development',
      PORT: String(API_PORT),
      API_SECRET: process.env.API_SECRET ?? randomBytes(32).toString('hex'),
      ADMIN_EMAIL: adminEmail,
      ADMIN_PASSWORD: adminPassword,
      // Both browser origins: the root dashboard, and the proxy (the prefixed
      // dashboard calls the API on its own origin, so it needs no CORS, but
      // the login page's fetch still carries an Origin header).
      CORS_ORIGINS: `${DASHBOARD_URL},${PROXY_URL}`,
    },
    logFile: path.join(OUT_DIR, 'api.log'),
  });
  await waitForHttp(`${API_URL}/health`, api, 'API');

  log(`starting the dashboards on ${DASHBOARD_URL} and ${PROXY_URL}${PREFIX}`);
  await Promise.all([
    startDashboard('root', DASHBOARD_PORT),
    startDashboard('prefixed', PREFIXED_DASHBOARD_PORT),
  ]);
  const proxy = await startProxy({
    port: PROXY_PORT,
    prefix: PREFIX,
    dashboard: `http://127.0.0.1:${PREFIXED_DASHBOARD_PORT}`,
    api: `http://127.0.0.1:${API_PORT}`,
  });
  closers.push(proxy.close);

  const targets = [
    { name: 'root', baseUrl: DASHBOARD_URL, prefix: '' },
    { name: 'prefixed', baseUrl: `${PROXY_URL}${PREFIX}`, prefix: PREFIX },
  ];
  const only = process.env.E2E_TARGET;
  log('running dashboard.test.mjs');
  const test = spawn(
    process.execPath,
    ['--test', '--test-reporter=spec', path.join(HERE, 'dashboard.test.mjs')],
    {
      cwd: HERE,
      stdio: 'inherit',
      env: {
        ...process.env,
        E2E_API_URL: API_URL,
        E2E_ADMIN_EMAIL: adminEmail,
        E2E_ADMIN_PASSWORD: adminPassword,
        E2E_DASHBOARD_SRC: path.join(DASHBOARD_DIR, 'src', 'app'),
        E2E_TARGETS: JSON.stringify(only ? targets.filter((t) => t.name === only) : targets),
        E2E_OUT_DIR: OUT_DIR,
      },
    }
  );
  return new Promise((resolve) => test.on('exit', (code) => resolve(code ?? 1)));
}

let code = 1;
try {
  code = await main();
} catch (err) {
  console.error(`[dashboard-e2e] ${err instanceof Error ? err.message : String(err)}`);
  code = 1;
} finally {
  await stopAll();
}
process.exit(code);
