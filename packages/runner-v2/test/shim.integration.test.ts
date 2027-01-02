/**
 * The API shim against a real Docker daemon, with an unmodified Apify SDK Actor. Skipped unless RUNNER_DOCKER_IT=1.
 *
 * The runner side (RunProxies, RunShims, SocketDocker) runs in a helper container with the Docker socket mounted,
 * as a containerised runner would, in both placements (host mode: `--network host`; container mode: an ordinary
 * container named by RUNNER_SELF_CONTAINER that joins the run network). A fake API listens in the helper. The Actor
 * container is an `apify` SDK (installed from npm into a scratch directory, so the test needs network access) that
 * runs `Actor.init`, reads its input, pushes an item and sets a record, using only the env it was given
 * (APIFY_API_BASE_URL points at the shim). Another container on the run network, even with the right token, is
 * dropped; one off the network cannot connect.
 *
 * Needs a local `node:22-alpine` (or set RUNNER_DOCKER_IT_BASE). Builds runner-protocol and runner-v2 (`tsc`)
 * first. Every object it creates is named `rv2it-...` and removed.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const enabled = process.env.RUNNER_DOCKER_IT === '1';
const base = process.env.RUNNER_DOCKER_IT_BASE ?? 'node:22-alpine';
const socket = process.env.RUNNER_DOCKER_SOCKET ?? '/var/run/docker.sock';
const SDK = process.env.RUNNER_DOCKER_IT_SDK ?? 'apify@3.8.0';
const P = String(process.pid);
const img = `rv2it-shim:${P}`;
/** No docker call may hang the run: a build or a pull is the slow one. */
const DOCKER_MS = 300_000;
const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const protocol = resolve(pkg, '../runner-protocol');
const sh = (...a: string[]) =>
  execFileSync('docker', a, { encoding: 'utf8', timeout: DOCKER_MS }).trim();
const quiet = (...a: string[]) => {
  try {
    execFileSync('docker', a, { stdio: 'ignore', timeout: DOCKER_MS });
  } catch {
    /* already gone */
  }
};

/** The Actor: an unmodified SDK program. Only the env tells it where the API is. */
const ACTOR = String.raw`
import { Actor } from 'apify';
import http from 'node:http';
const out = {};
if (process.env.ROLE === 'stranger') {
  out.stranger = await new Promise((res) => {
    const u = new URL(process.env.APIFY_API_BASE_URL);
    const r = http.request({ host: u.hostname, port: u.port, path: '/v2/key-value-stores/kv1/records/INPUT',
      headers: { authorization: 'Bearer ' + process.env.APIFY_TOKEN }, timeout: 5000 },
      (m) => { m.resume(); res({ code: m.statusCode }); });
    r.on('error', (e) => res({ error: e.code || 'error' }));
    r.on('timeout', () => { r.destroy(); res({ error: 'timeout' }); });
    r.end();
  });
  console.log('ACTOR ' + JSON.stringify(out));
  process.exit(0);
}
await Actor.init();
out.input = await Actor.getInput();
await Actor.pushData({ n: 1 });
await Actor.setValue('OUT', { ok: true });
console.log('ACTOR ' + JSON.stringify(out));
await Actor.exit();
`;

/** The runner side, in a container next to the Actor's. */
const HARNESS = String.raw`
import http from 'node:http';
import net from 'node:net';
import { SocketDocker } from '/app/dist/docker.js';
import { RunProxies } from '/app/dist/proxy/runProxy.js';
import { RunShims } from '/app/dist/shim/runShim.js';
const P = process.env.P;
const IMG = process.env.IMG;
const TOKEN = 'rv2it-token-' + P;
const docker = new SocketDocker('/var/run/docker.sock');
const labels = { 'crawlee-cloud.runner': 'rv2it', 'crawlee-cloud.run': 'rv2it-' + P, 'crawlee-cloud.epoch': '1' };
const logs = [];
const seen = [];
const api = http.createServer((q, r) => {
  const b = [];
  q.on('data', (d) => b.push(d));
  q.on('end', () => {
    seen.push({ method: q.method, url: q.url, auth: q.headers.authorization, extra: q.headers['x-it-extra'], len: Buffer.concat(b).length });
    r.setHeader('content-type', 'application/json');
    if (q.url.includes('/records/INPUT')) return r.end(JSON.stringify({ hello: 'world' }));
    if (q.method === 'POST' || q.method === 'PUT') { r.statusCode = 201; return r.end('{}'); }
    r.end(JSON.stringify({ data: { id: 'rv2it-run', name: 'x', options: {}, status: 'RUNNING', chargedEventCounts: {} } }));
  });
});
await new Promise((r) => api.listen(0, '127.0.0.1', r));
const upstream = 'http://127.0.0.1:' + api.address().port;
const proxies = new RunProxies(docker, {
  runnerId: 'rv2it', selfContainer: process.env.SELF || null, controlPlaneHost: 'control.invalid',
  inContainer: () => false, log: (m) => logs.push(m),
});
const shims = new RunShims(proxies, { upstream, extraHeaders: { 'x-it-extra': 'yes' }, log: (m) => logs.push(m) });
const made = [];
let h = null;
const result = {};
try {
  h = await shims.open('rv2it-api-' + P + '-' + process.env.MODE, labels, null, () => {});
  const req = (name, env) => ({ name: name + '-' + P, image: IMG, env, labels, memoryMb: 256, pidsLimit: 128,
    networkMode: 'bridge', mounts: [] });
  const sdk = {
    APIFY_IS_AT_HOME: '1', APIFY_TOKEN: TOKEN, APIFY_ACTOR_RUN_ID: 'rv2it-run',
    APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1', APIFY_DEFAULT_DATASET_ID: 'ds1', ...h.env,
  };
  const actor = await docker.createContainer(req('rv2it-actor', sdk));
  made.push(actor);
  await shims.attach(h, actor, false);
  const onNet = await docker.createContainer(req('rv2it-s1', { ...sdk, ROLE: 'stranger' }));
  made.push(onNet);
  await shims.attach(h, onNet, false);
  const offNet = await docker.createContainer(req('rv2it-s2', { ...sdk, ROLE: 'stranger' }));
  made.push(offNet);
  await docker.startContainer(actor);
  await shims.pin(h, actor);
  // only now: until the pin, anyone on the run network would be served
  await docker.startContainer(onNet);
  await docker.startContainer(offNet);
  const read = async (id) => {
    const out = [];
    const done = docker.followLogs(id, (_s, d) => out.push(d.toString()));
    const code = await docker.waitContainer(id);
    await done;
    const line = out.join('').split('\n').find((l) => l.startsWith('ACTOR '));
    return { code, ...(line ? JSON.parse(line.slice(6)) : { noOutput: out.join('').slice(0, 800) }) };
  };
  result.actor = await read(actor);
  result.onNet = await read(onNet);
  result.offNet = await read(offNet);
  result.env = h.env;
  result.host = h.host;
  result.port = h.shim.address.port;
} catch (e) {
  result.error = String(e && e.message);
} finally {
  for (const id of made) await docker.removeContainer(id).catch(() => {});
  if (h) await h.shim.close();
  await proxies.release(null, labels);
}
result.seen = seen;
result.networksLeft = (await docker.listNetworks(labels)).length;
if (h) {
  result.afterClose = await new Promise((res) => {
    const s = net.connect(result.port, h.host);
    // bounded: where the removed network's address is dropped rather than refused (GitHub's runners),
    // an unbounded connect waits out the kernel's SYN retries (about 130 s)
    s.setTimeout(5000, () => { s.destroy(); res('timeout'); });
    s.on('connect', () => { s.destroy(); res('open'); });
    s.on('error', (e) => res(e.code || 'error'));
  });
}
result.logs = logs;
console.log('RESULT ' + JSON.stringify(result));
process.exit(0);
`;

interface Seen {
  method: string;
  url: string;
  auth?: string;
  extra?: string;
  len: number;
}
interface Result {
  error?: string;
  actor: { code: number; input?: unknown; noOutput?: string };
  onNet: { stranger?: { code?: number; error?: string } };
  offNet: { stranger?: { code?: number; error?: string } };
  env: Record<string, string>;
  host: string;
  port: number;
  seen: Seen[];
  networksLeft: number;
  afterClose: string;
  logs: string[];
}

describe.skipIf(!enabled)('API shim against a real daemon', () => {
  let dir = '';

  beforeAll(() => {
    execFileSync('npx', ['tsc', '-p', protocol], { stdio: 'inherit', timeout: DOCKER_MS });
    execFileSync('npx', ['tsc', '-p', pkg], { stdio: 'inherit', timeout: DOCKER_MS });
    dir = mkdtempSync(join(tmpdir(), 'rv2it-shim-'));
    const app = join(dir, 'app');
    mkdirSync(app, { recursive: true });
    writeFileSync(
      join(app, 'package.json'),
      '{"name":"rv2it-actor","private":true,"type":"module"}'
    );
    execFileSync('npm', ['install', SDK, '--no-audit', '--no-fund', '--ignore-scripts'], {
      cwd: app,
      stdio: 'inherit',
      timeout: DOCKER_MS,
    });
    writeFileSync(join(app, 'actor.mjs'), ACTOR);
    writeFileSync(join(dir, 'harness.mjs'), HARNESS);
    writeFileSync(
      join(dir, 'Dockerfile'),
      `FROM ${base}\nCOPY app /app\nWORKDIR /app\nCMD ["node","/app/actor.mjs"]\n`
    );
    sh('build', '-q', '-t', img, dir);
  }, 300_000);

  afterAll(() => {
    for (const m of ['host', 'container']) quiet('rm', '-f', `rv2it-sh-${m}-${P}`);
    for (const n of ['actor', 's1', 's2']) quiet('rm', '-f', `rv2it-${n}-${P}`);
    for (const m of ['host', 'container']) quiet('network', 'rm', `rv2it-api-${P}-${m}`);
    quiet('rmi', '-f', img);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const run = (mode: 'host' | 'container'): Result => {
    const name = `rv2it-sh-${mode}-${P}`;
    const out = sh(
      'run',
      '--name',
      name,
      ...(mode === 'host' ? ['--network', 'host'] : []),
      '-v',
      `${socket}:/var/run/docker.sock`,
      '-v',
      `${join(pkg, 'dist')}:/app/dist:ro`,
      '-v',
      `${protocol}:/app/node_modules/@crawlee-cloud/runner-protocol:ro`,
      '-v',
      `${join(dir, 'harness.mjs')}:/app/harness.mjs:ro`,
      '-e',
      `P=${P}`,
      '-e',
      `IMG=${img}`,
      '-e',
      `MODE=${mode}`,
      '-e',
      `SELF=${mode === 'container' ? name : ''}`,
      base,
      'node',
      '/app/harness.mjs'
    );
    quiet('rm', '-f', name);
    const line = out.split('\n').find((l) => l.startsWith('RESULT '));
    if (!line) throw new Error(`no result: ${out.slice(0, 2000)}`);
    return JSON.parse(line.slice(7)) as Result;
  };

  const check = (r: Result) => {
    expect(r.error).toBeUndefined();
    expect(Object.keys(r.env).sort()).toEqual(['APIFY_API_BASE_URL']);
    // the SDK program ran to the end through the shim: its input came back, its writes reached the API
    expect(r.actor.noOutput).toBeUndefined();
    expect(r.actor.code).toBe(0);
    expect(r.actor.input).toEqual({ hello: 'world' });
    expect(
      r.seen.some((s) => s.method === 'POST' && s.url.includes('/datasets/') && s.len > 0)
    ).toBe(true);
    expect(r.seen.some((s) => s.method === 'PUT' && s.url.includes('/records/OUT'))).toBe(true);
    // the run's token arrived as sent, and the runner's extra header with it, on every request
    for (const s of r.seen) {
      expect(s.auth).toMatch(/^Bearer rv2it-token-/);
      expect(s.extra).toBe('yes');
    }
    // another container on the run network, even with the token, is dropped; one off it cannot get there
    expect(r.onNet.stranger?.code).toBeUndefined();
    expect(r.onNet.stranger?.error).toBeDefined();
    expect(r.offNet.stranger?.code).toBeUndefined();
    expect(r.offNet.stranger?.error).toBeDefined();
    // all gone afterwards
    expect(r.networksLeft).toBe(0);
    expect(r.afterClose).not.toBe('open');
    // counts only
    const logs = r.logs.join('\n');
    expect(logs).toMatch(/API shim closed: requests=\d+/);
    expect(logs).not.toContain('rv2it-token');
    expect(logs).not.toContain(r.host);
  };

  it('host mode: the shim on the run network gateway address serves the Actor only', () => {
    check(run('host'));
  }, 180_000);

  it('container mode: the runner container joins the run network and serves the Actor only', () => {
    check(run('container'));
  }, 180_000);
});
