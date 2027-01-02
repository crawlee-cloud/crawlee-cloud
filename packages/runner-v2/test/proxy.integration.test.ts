/**
 * The proxy gateway against a real Docker daemon. Skipped unless RUNNER_DOCKER_IT=1.
 *
 * The runner side (RunProxies, the gateway, SocketDocker) runs in a helper container with the Docker socket
 * mounted, as a containerised runner would, in both placements:
 *  - host mode: the helper uses the host's network stack (`--network host`), so the gateway binds the run network's
 *    gateway address on the Docker host, as a runner started as a plain process does;
 *  - container mode: the helper is an ordinary container named by RUNNER_SELF_CONTAINER and joins the run network.
 * An Actor container then uses only the APIFY_PROXY_* env it was given to reach the status host and a target
 * (plain and CONNECT), and to be refused the metadata address. Two other containers, one on the run network and one
 * off it, must not be served at all.
 *
 * Needs a local `node:22-alpine` (or set RUNNER_DOCKER_IT_BASE); nothing is pulled and nothing leaves the machine.
 * Builds runner-protocol and runner-v2 (`tsc`) first. Every object it creates is named `rv2it-...` and removed.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const enabled = process.env.RUNNER_DOCKER_IT === '1';
const base = process.env.RUNNER_DOCKER_IT_BASE ?? 'node:22-alpine';
const socket = process.env.RUNNER_DOCKER_SOCKET ?? '/var/run/docker.sock';
const P = String(process.pid);
const img = `rv2it-pxa:${P}`;
const here = dirname(fileURLToPath(import.meta.url));
const pkg = resolve(here, '..');
const protocol = resolve(pkg, '../runner-protocol');
const sh = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8' }).trim();
const quiet = (...a: string[]) => {
  try {
    execFileSync('docker', a, { stdio: 'ignore' });
  } catch {
    /* already gone */
  }
};

/** The Actor: talks to the gateway with nothing but the env it was given. */
const ACTOR = String.raw`
import http from 'node:http';
import net from 'node:net';
const H = process.env.APIFY_PROXY_HOSTNAME;
const PORT = Number(process.env.APIFY_PROXY_PORT);
const PW = process.env.APIFY_PROXY_PASSWORD;
const STATUS = process.env.APIFY_PROXY_STATUS_URL;
const auth = (pw) => 'Basic ' + Buffer.from('groups-x,session-s1:' + pw).toString('base64');
const fwd = (url, pw = PW) => new Promise((res) => {
  const r = http.request({ host: H, port: PORT, method: 'GET', path: url, timeout: 5000,
    headers: { 'proxy-authorization': auth(pw), host: new URL(url).host } }, (m) => {
    let b = ''; m.on('data', (d) => (b += d)); m.on('end', () => res({ code: m.statusCode, body: b }));
  });
  r.on('error', (e) => res({ error: e.code || 'error' }));
  r.on('timeout', () => { r.destroy(); res({ error: 'timeout' }); });
  r.end();
});
const tunnel = (authority, pw = PW) => new Promise((res) => {
  const s = net.connect(PORT, H);
  let buf = '', open = false, done = false;
  const end = (v) => { if (!done) { done = true; s.destroy(); res(v); } };
  s.setTimeout(5000, () => end({ error: 'timeout' }));
  s.on('error', (e) => end({ error: e.code || 'error' }));
  s.on('close', () => end(open ? { code: 200, body: buf } : { error: 'closed' }));
  s.on('connect', () => s.write('CONNECT ' + authority + ' HTTP/1.1\r\nHost: ' + authority +
    '\r\nProxy-Authorization: ' + auth(pw) + '\r\n\r\n'));
  s.on('data', (d) => {
    buf += d;
    if (open) return;
    const i = buf.indexOf('\r\n\r\n');
    if (i < 0) return;
    const code = Number(buf.split(' ')[1]);
    if (code !== 200) return end({ code });
    open = true;
    buf = buf.slice(i + 4);
    s.write('GET /?format=json HTTP/1.1\r\nHost: ' + authority + '\r\nConnection: close\r\n\r\n');
  });
});
const T = process.env.TARGET + ':' + process.env.TPORT;
const out = process.env.ROLE === 'stranger'
  ? { status: await fwd(STATUS + '/?format=json') }
  : {
      status: await fwd(STATUS + '/?format=json'),
      statusTunnel: await tunnel('proxy-status.invalid:80'),
      target: await fwd('http://' + T + '/'),
      targetTunnel: await tunnel(T),
      metadata: await fwd('http://169.254.169.254/latest/meta-data/'),
      metadataTunnel: await tunnel('169.254.169.254:80'),
      badPassword: await fwd(STATUS + '/?format=json', 'wrong'),
    };
console.log('ACTOR ' + JSON.stringify(out));
`;

/** The runner side, in a container next to the Actor's. */
const HARNESS = String.raw`
import http from 'node:http';
import net from 'node:net';
import { isRefusedAddress } from '@crawlee-cloud/runner-protocol';
import { SocketDocker } from '/app/dist/docker.js';
import { ProxyGateway } from '/app/dist/proxy/gateway.js';
import { RunProxies } from '/app/dist/proxy/runProxy.js';
const P = process.env.P;
const IMG = process.env.IMG;
const docker = new SocketDocker('/var/run/docker.sock');
const labels = { 'crawlee-cloud.runner': 'rv2it', 'crawlee-cloud.run': 'rv2it-' + P, 'crawlee-cloud.epoch': '1' };
const logs = [];
// the target lives here, on the gateway's own address: the one destination this test lets through
let targetIp = null;
const proxies = new RunProxies(docker, {
  runnerId: 'rv2it',
  selfContainer: process.env.SELF || null,
  controlPlaneHost: 'control.invalid',
  inContainer: () => false,
  log: (m) => logs.push(m),
  // the gateway's own address is one of the host's, refused like any other: let only the target through
  factory: (o) => new ProxyGateway({
    ...o,
    isRefused: (ip) => ip !== targetIp && isRefusedAddress(ip),
    localAddresses: () => [...(o.localAddresses?.() ?? [])].filter((ip) => ip !== targetIp),
  }),
});
const made = [];
let h = null;
const result = {};
try {
  h = await proxies.open('rv2it-px-' + P + '-' + process.env.MODE, labels, { mode: 'direct' }, () => {});
  targetIp = h.host;
  const server = http.createServer((q, r) => r.end('target-ok'));
  await new Promise((r) => server.listen(0, '0.0.0.0', r));
  const tport = server.address().port;
  server.unref();
  const req = (name, env) => ({ name: name + '-' + P, image: IMG, env, labels, memoryMb: 128, pidsLimit: 64,
    networkMode: 'bridge', mounts: [] });
  const actor = await docker.createContainer(req('rv2it-actor', { ...h.env, TARGET: h.host, TPORT: String(tport) }));
  made.push(actor);
  await proxies.attach(h, actor);
  const onNet = await docker.createContainer(req('rv2it-s1', { ...h.env, ROLE: 'stranger' }));
  made.push(onNet);
  await proxies.attach(h, onNet);
  const offNet = await docker.createContainer(req('rv2it-s2', { ...h.env, ROLE: 'stranger' }));
  made.push(offNet);
  await docker.startContainer(actor);
  await proxies.pin(h, actor);
  // only now: until the pin, anyone on the run network would be served
  await docker.startContainer(onNet);
  await docker.startContainer(offNet);
  const read = async (id) => {
    const out = [];
    const done = docker.followLogs(id, (_s, d) => out.push(d.toString()));
    await docker.waitContainer(id);
    await done;
    const line = out.join('').split('\n').find((l) => l.startsWith('ACTOR '));
    return line ? JSON.parse(line.slice(6)) : { noOutput: out.join('').slice(0, 500) };
  };
  result.actor = await read(actor);
  result.onNet = await read(onNet);
  result.offNet = await read(offNet);
  result.envKeys = Object.keys(h.env).sort();
  result.host = h.host;
  result.port = h.gateway.address.port;
} catch (e) {
  result.error = String(e && e.message);
} finally {
  for (const id of made) await docker.removeContainer(id).catch(() => {});
  await proxies.release(h, labels);
}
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
`;

interface Reply {
  code?: number;
  body?: string;
  error?: string;
}
interface Result {
  error?: string;
  actor: Record<string, Reply>;
  onNet: Record<string, Reply>;
  offNet: Record<string, Reply>;
  envKeys: string[];
  host: string;
  port: number;
  networksLeft: number;
  afterClose: string;
  logs: string[];
}

describe.skipIf(!enabled)('proxy gateway against a real daemon', () => {
  let dir = '';

  beforeAll(() => {
    execFileSync('npx', ['tsc', '-p', protocol], { stdio: 'inherit' });
    execFileSync('npx', ['tsc', '-p', pkg], { stdio: 'inherit' });
    dir = mkdtempSync(join(tmpdir(), 'rv2it-px-'));
    writeFileSync(join(dir, 'actor.mjs'), ACTOR);
    writeFileSync(join(dir, 'harness.mjs'), HARNESS);
    writeFileSync(
      join(dir, 'Dockerfile'),
      `FROM ${base}\nCOPY actor.mjs /actor.mjs\nCMD ["node","/actor.mjs"]\n`
    );
    sh('build', '-q', '-t', img, dir);
  }, 180_000);

  afterAll(() => {
    for (const m of ['host', 'container']) quiet('rm', '-f', `rv2it-gw-${m}-${P}`);
    for (const n of ['actor', 's1', 's2']) quiet('rm', '-f', `rv2it-${n}-${P}`);
    for (const m of ['host', 'container']) quiet('network', 'rm', `rv2it-px-${P}-${m}`);
    quiet('rmi', '-f', img);
    if (dir) rmSync(dir, { recursive: true, force: true });
  });

  const run = (mode: 'host' | 'container'): Result => {
    const name = `rv2it-gw-${mode}-${P}`;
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
    expect(r.envKeys).toEqual([
      'APIFY_PROXY_HOSTNAME',
      'APIFY_PROXY_PASSWORD',
      'APIFY_PROXY_PORT',
      'APIFY_PROXY_STATUS_URL',
    ]);
    const a = r.actor;
    // what the Apify SDK checks before it uses a proxy
    expect(a.status?.code).toBe(200);
    expect(JSON.parse(a.status?.body ?? '{}')).toMatchObject({ connected: true });
    expect(a.statusTunnel?.code).toBe(200);
    expect(a.statusTunnel?.body).toContain('"connected":true');
    expect(a.target).toEqual({ code: 200, body: 'target-ok' });
    expect(a.targetTunnel?.code).toBe(200);
    expect(a.targetTunnel?.body).toContain('target-ok');
    expect(a.metadata?.code).toBe(403);
    expect(a.metadataTunnel?.code).toBe(403);
    expect(a.badPassword?.code).toBe(407);
    // another container on the run network, even with the password, is dropped; one off it cannot get there
    expect(r.onNet.status?.code).toBeUndefined();
    expect(r.onNet.status?.error).toBeDefined();
    expect(r.offNet.status?.code).toBeUndefined();
    expect(r.offNet.status?.error).toBeDefined();
    // all gone afterwards
    expect(r.networksLeft).toBe(0);
    expect(r.afterClose).not.toBe('open');
    // counts only
    const logs = r.logs.join('\n');
    expect(logs).toMatch(/proxy gateway closed: requests=\d+ tunnels=\d+/);
    expect(logs).not.toContain('target-ok');
    expect(logs).not.toContain('169.254');
    expect(logs).not.toContain(r.host);
  };

  it('host mode: the gateway on the run network gateway address serves the Actor only', () => {
    check(run('host'));
  }, 120_000);

  it('container mode: the runner container joins the run network and serves the Actor only', () => {
    check(run('container'));
  }, 120_000);
});
