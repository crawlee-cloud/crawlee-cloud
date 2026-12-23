/** Metamorph and reboot: what the runner does when the control plane asks it to change a running run. */
import { generateKeyPairSync } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type RunnerConfig } from '../src/config.js';
import type { Identity } from '../src/identity.js';
import { JobSpecError, openJobSpec, type JobSpec } from '../src/jobSpec.js';
import {
  LABEL_DEADLINE,
  LABEL_EPOCH,
  LABEL_INPUT_KEY,
  LABEL_METAMORPH,
  LABEL_RUN,
  LABEL_RUNNER,
  RunManager,
} from '../src/runManager.js';
import { ProxyGateway, type GatewayOptions } from '../src/proxy/gateway.js';
import { LABEL_PROXY } from '../src/proxy/runProxy.js';
import { LABEL_SHIM } from '../src/shim/runShim.js';
import { ApiShim, type ShimOptions } from '../src/shim/server.js';
import type { ContainerRequest } from '../src/docker.js';
import { FakeDocker } from './fakeDocker.js';
import { newSigner, seal } from './seal.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const DIGEST2 = `sha256:${'b'.repeat(64)}`;
const signer = newSigner();
const enc = generateKeyPairSync('x25519').privateKey;
const id: Identity = {
  apiUrl: 'http://api',
  workspaceId: 'ws1',
  runnerId: 'r1',
  signingKey: generateKeyPairSync('ed25519').privateKey,
  encryptionKey: enc,
  jobSpecSigningKey: signer.publicKey,
  enrolledAt: new Date().toISOString(),
};
const cfg = (): RunnerConfig =>
  loadConfig({
    RUNNER_API_URL: 'http://127.0.0.1:9',
    RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*',
    RUNNER_MEMORY_MB: '1024',
    RUNNER_SLOTS: '2',
  });
const VOL = 'ccrun-run1-1-data';
const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
  v: 1,
  runId: 'run1',
  epoch: 1,
  workspaceId: 'ws1',
  runnerId: 'r1',
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  image: { ref: 'ghcr.io/acme/actor', digest: DIGEST, source: 'registry' },
  container: {
    image: `ghcr.io/acme/actor@${DIGEST}`,
    networkMode: 'bridge',
    mounts: [{ type: 'volume', source: VOL, target: '/data' }],
  },
  memoryMb: 512,
  timeoutSecs: null,
  env: { APIFY_TOKEN: 'tok', APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1' },
  input: null,
  storageMode: 'x',
  ...over,
});
/** The spec of a metamorph to a second Actor. */
const next = (over: Partial<JobSpec> = {}, n = 1): JobSpec =>
  spec({
    image: { ref: 'ghcr.io/acme/other', digest: DIGEST2, source: 'registry' },
    container: {
      image: `ghcr.io/acme/other@${DIGEST2}`,
      networkMode: 'bridge',
      mounts: [{ type: 'volume', source: VOL, target: '/data' }],
    },
    input: { contentType: 'application/json', value: '{"a":1}' },
    metamorph: n,
    ...over,
  });
const offer = (s: JobSpec) => ({
  type: 'offer',
  runId: s.runId,
  epoch: s.epoch,
  leaseTtlMs: 180_000,
  jobSpec: seal(s, signer, enc, { runId: s.runId, epoch: s.epoch }),
});
const metamorph = (s: JobSpec, n = 1, sealAs: { metamorph?: number } = { metamorph: n }) => ({
  type: 'metamorph',
  runId: 'run1',
  epoch: 1,
  n,
  jobSpec: seal(s, signer, enc, { runId: 'run1', epoch: 1, ...sealAs }),
});
const reboot = (n = 1) => ({ type: 'reboot', runId: 'run1', epoch: 1, n });

const until = async (f: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
};

/** A Docker whose start or create can be held, to place an abort exactly between two steps. */
class GatedDocker extends FakeDocker {
  holdStart: Promise<void> | null = null;
  holdCreate: Promise<void> | null = null;
  holdInspect: Promise<void> | null = null;
  inspectHits = 0;
  afterStart: ((cid: string) => void) | null = null;
  async startContainer(cid: string): Promise<void> {
    if (this.holdStart !== null) await this.holdStart;
    await super.startContainer(cid);
    this.afterStart?.(cid);
  }
  async inspectContainer(cid: string) {
    if (this.failInspects > 0) {
      this.failInspects -= 1;
      throw new Error('daemon down');
    }
    if (this.failNextInspect) {
      this.failNextInspect = false;
      throw new Error('daemon hiccup');
    }
    if (this.holdInspect !== null) {
      this.inspectHits += 1;
      await this.holdInspect;
    }
    return super.inspectContainer(cid);
  }
  holdWaitOnce: Promise<void> | null = null;
  holdLogsOnce: Promise<void> | null = null;
  failNextInspect = false;
  failInspects = 0;
  async waitContainer(cid: string): Promise<number> {
    const code = await super.waitContainer(cid);
    const h = this.holdWaitOnce;
    this.holdWaitOnce = null;
    if (h !== null) await h;
    return code;
  }
  async followLogs(
    cid: string,
    onChunk: Parameters<FakeDocker['followLogs']>[1],
    since?: number
  ): Promise<void> {
    await super.followLogs(cid, onChunk, since);
    const h = this.holdLogsOnce;
    this.holdLogsOnce = null;
    if (h !== null) await h;
  }
  async createContainer(req: ContainerRequest): Promise<string> {
    if (this.holdCreate !== null) await this.holdCreate;
    return super.createContainer(req);
  }
}

let docker: GatedDocker;
let sent: Array<Record<string, unknown>>;
let fetched: Array<{ url: string; init: RequestInit }>;
const make = () =>
  new RunManager(cfg(), id, docker, (m) => sent.push(m), {
    log: () => {},
    timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
    fetch: (url: string, init: RequestInit) => {
      fetched.push({ url, init });
      return Promise.resolve(new Response(null, { status: 200 }));
    },
  });
const statuses = () => sent.filter((m) => m.type === 'run_status').map((m) => m.status);
const answers = (type: string) => sent.filter((m) => m.type === type);
const calls = (prefix: string) => docker.calls.filter((c) => c.startsWith(prefix));
async function startRun(rm: RunManager, s = spec()) {
  rm.onOffer(offer(s));
  await until(() => statuses().includes('RUNNING'));
  rm.onAck(s.runId, 1);
  await until(() => calls('startContainer').length > 0);
}
const gate = () => {
  let open!: () => void;
  const p = new Promise<void>((r) => (open = r));
  return { p, open };
};

beforeEach(() => {
  docker = new GatedDocker();
  sent = [];
  fetched = [];
  docker.pullResult = (ref) => ({ id: 'sha256:img', repoDigests: [ref], repoTags: [] });
});

describe('openJobSpec with a metamorph number', () => {
  const runner = generateKeyPairSync('x25519').privateKey;
  const o = { runId: 'run1', epoch: 1 };
  const open = (env: ReturnType<typeof seal>, metamorph?: number) =>
    openJobSpec(env, {
      encryptionKey: runner,
      signingPublicKey: signer.publicKey,
      ...o,
      ...(metamorph === undefined ? {} : { metamorph }),
    });
  const why = (f: () => unknown) => {
    try {
      f();
    } catch (e) {
      return e instanceof JobSpecError ? e.reason : 'other';
    }
    return 'none';
  };
  it('opens a metamorph envelope whose spec carries the same n', () => {
    const s = next({}, 2);
    expect(open(seal(s, signer, runner, { ...o, metamorph: 2 }), 2)).toEqual(s);
  });
  it('refuses an envelope sealed for the offer when a metamorph is expected', () => {
    expect(why(() => open(seal(next({}, 2), signer, runner, o), 2))).toBe('cannot_open');
  });
  it('refuses a metamorph envelope as an offer, and another n', () => {
    const env = seal(next({}, 2), signer, runner, { ...o, metamorph: 2 });
    expect(why(() => open(env))).toBe('cannot_open');
    expect(why(() => open(env, 3))).toBe('cannot_open');
  });
  it('refuses a spec whose metamorph differs from n, and an offer spec that carries one', () => {
    expect(why(() => open(seal(next({}, 3), signer, runner, { ...o, metamorph: 2 }), 2))).toBe(
      'spec_metamorph_mismatch'
    );
    expect(
      why(() =>
        open(seal(spec({ metamorph: undefined }), signer, runner, { ...o, metamorph: 2 }), 2)
      )
    ).toBe('spec_metamorph_mismatch');
    expect(why(() => open(seal(next({}, 2), signer, runner, o)))).toBe('spec_has_metamorph');
  });
});

describe('reboot', () => {
  it('restarts the container once with the same volumes, env and labels, and answers with n', async () => {
    const rm = make();
    await startRun(rm);
    const c = docker.first;
    const before = docker.containers.get(c).req;
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
    expect(answers('runner.rebooted')[0]).toEqual({
      type: 'runner.rebooted',
      runId: 'run1',
      epoch: 1,
      n: 1,
    });
    expect(calls(`stopContainer ${c} 10`)).toHaveLength(1);
    expect(calls(`startContainer ${c}`)).toHaveLength(2);
    expect(docker.containers.size).toBe(1);
    expect(docker.containers.get(c).req).toEqual(before);
    expect(docker.volumes.has(VOL)).toBe(true);
    expect(calls('createContainer')).toHaveLength(1);
    expect(statuses()).toEqual(['RUNNING']);
    // the run goes on: it ends when the restarted container does
    docker.finish(c, 0);
    await until(() => statuses().includes('SUCCEEDED'));
  });

  it('a repeat of the same n answers again without restarting', async () => {
    const rm = make();
    await startRun(rm);
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
    rm.onReboot(reboot(1));
    expect(answers('runner.rebooted')).toHaveLength(2);
    expect(answers('runner.rebooted')[1]).toMatchObject({ n: 1 });
    expect(calls('startContainer')).toHaveLength(2);
    expect(calls('stopContainer')).toHaveLength(1);
    // the next number does restart
    rm.onReboot(reboot(2));
    await until(() => answers('runner.rebooted').length === 3);
    expect(answers('runner.rebooted')[2]).toMatchObject({ n: 2 });
    expect(calls('startContainer')).toHaveLength(3);
  });

  it('reports FAILED when the container cannot be started again', async () => {
    const rm = make();
    await startRun(rm);
    docker.startFails = 'no way';
    rm.onReboot(reboot(1));
    await until(() => statuses().includes('FAILED'));
    expect(answers('runner.rebooted')).toHaveLength(0);
    const failed = sent.filter((m) => m.status === 'FAILED')[0];
    expect(String(failed.statusMessage)).toMatch(/restart/);
  });

  it('ignores a request for another epoch or an unknown run', async () => {
    const rm = make();
    await startRun(rm);
    rm.onReboot({ ...reboot(1), epoch: 2 });
    rm.onReboot({ ...reboot(1), runId: 'nope' });
    await new Promise((r) => setTimeout(r, 30));
    expect(answers('runner.rebooted')).toHaveLength(0);
    expect(calls('stopContainer')).toHaveLength(0);
  });

  it('an abort during the restart (between stop and start) ends ABORTED with nothing running', async () => {
    const rm = make();
    await startRun(rm);
    const c = docker.first;
    const g = gate();
    docker.holdStart = g.p;
    rm.onReboot(reboot(1));
    await until(() => calls('stopContainer').length === 1);
    rm.onAbort('run1', 1);
    await until(() => calls('stopContainer').length >= 2);
    g.open();
    await until(() => statuses().includes('ABORTED'));
    expect(answers('runner.rebooted')).toHaveLength(0);
    expect(docker.containers.get(c)?.running ?? false).toBe(false);
  });
});

describe('metamorph', () => {
  it('opens and checks the spec before it stops anything: an image outside the allowlist is FAILED', async () => {
    const rm = make();
    await startRun(rm);
    const c = docker.first;
    const bad = next({
      image: { ref: 'evil.io/x', digest: DIGEST2, source: 'registry' },
      container: { image: `evil.io/x@${DIGEST2}`, networkMode: 'bridge' },
    });
    const before = docker.calls.length;
    rm.onMetamorph(metamorph(bad));
    await until(() => statuses().includes('FAILED'));
    const after = docker.calls.slice(before);
    expect(after.some((x) => x.startsWith('pullImage'))).toBe(false);
    expect(after.some((x) => x.startsWith('createContainer'))).toBe(false);
    expect(after.some((x) => x.startsWith('stopContainer'))).toBe(false);
    // the container is removed as part of FAILED, not before the status is decided
    expect(after.filter((x) => x === `removeContainer ${c}`)).toHaveLength(1);
    expect(answers('runner.metamorphed')).toHaveLength(0);
    expect(String(sent.filter((m) => m.status === 'FAILED')[0].statusMessage)).toMatch(
      /image_not_allowed/
    );
  });

  it('an envelope sealed for the offer, or for another n, or a spec with another n, is FAILED', async () => {
    for (const m of [
      metamorph(next({}, 1), 1, {}), // sealed with the offer's AAD
      metamorph(next({}, 1), 1, { metamorph: 2 }), // another n in the AAD
      metamorph(next({}, 2), 1), // spec.metamorph differs from n
      metamorph(spec(), 1), // no metamorph in the spec at all
    ]) {
      sent = [];
      docker = new GatedDocker();
      docker.pullResult = (ref) => ({ id: 'sha256:img', repoDigests: [ref], repoTags: [] });
      const rm = make();
      await startRun(rm);
      rm.onMetamorph(m);
      await until(() => statuses().includes('FAILED'));
      expect(calls('stopContainer')).toHaveLength(0);
      expect(calls('pullImage')).toHaveLength(1); // the first run's own pull only
      expect(answers('runner.metamorphed')).toHaveLength(0);
    }
  });

  it('a metamorph envelope sent as an offer is declined', () => {
    const rm = make();
    rm.onOffer({
      type: 'offer',
      runId: 'run1',
      epoch: 1,
      leaseTtlMs: 1000,
      jobSpec: seal(next(), signer, enc, { runId: 'run1', epoch: 1, metamorph: 1 }),
    });
    expect(sent.find((m) => m.type === 'decline')?.reason).toBe('cannot_open');
    expect(docker.calls).toEqual([]);
  });

  it('a spec for another run, a volume outside the run and an expired spec are FAILED', async () => {
    for (const over of [
      { runId: 'other' },
      {
        container: {
          image: `ghcr.io/acme/other@${DIGEST2}`,
          mounts: [{ type: 'volume' as const, source: 'runner-data', target: '/x' }],
        },
      },
      { expiresAt: new Date(Date.now() - 1000).toISOString() },
    ]) {
      sent = [];
      docker = new GatedDocker();
      docker.pullResult = (ref) => ({ id: 'sha256:img', repoDigests: [ref], repoTags: [] });
      const rm = make();
      await startRun(rm);
      rm.onMetamorph(metamorph(next(over)));
      await until(() => statuses().includes('FAILED'));
      expect(calls('stopContainer')).toHaveLength(0);
    }
  });

  it('runs the new Actor in the same slot: same volumes and labels, new input record, then metamorphed', async () => {
    const rm = make();
    await startRun(rm, spec({ timeoutSecs: 600 }));
    const old = docker.first;
    const oldReq = docker.containers.get(old).req;
    fetched = [];
    rm.onMetamorph(metamorph(next()));
    await until(() => answers('runner.metamorphed').length === 1);
    expect(answers('runner.metamorphed')[0]).toEqual({
      type: 'runner.metamorphed',
      runId: 'run1',
      epoch: 1,
      n: 1,
    });
    // pull, then stop the old one, then create the new
    const idx = (p: string) => docker.calls.findIndex((c) => c.startsWith(p));
    const pulls = docker.calls
      .map((c, i) => [c, i] as const)
      .filter(([c]) => c.startsWith('pullImage ghcr.io/acme/other'));
    expect(pulls).toHaveLength(1);
    expect(pulls[0][1]).toBeLessThan(idx(`stopContainer ${old}`));
    expect(idx(`stopContainer ${old}`)).toBeLessThan(
      docker.calls.map((c) => c.startsWith('createContainer')).lastIndexOf(true)
    );
    expect(docker.containers.has(old)).toBe(false);
    expect(docker.containers.size).toBe(1);
    const fresh = [...docker.containers.values()][0]!;
    expect(fresh.running).toBe(true);
    expect(fresh.req.image).toBe(`ghcr.io/acme/other@${DIGEST2}`);
    expect(fresh.req.mounts).toEqual(oldReq.mounts);
    expect(fresh.req.labels).toEqual({
      ...oldReq.labels,
      [LABEL_METAMORPH]: '1',
      [LABEL_INPUT_KEY]: 'INPUT-METAMORPH-1',
    });
    expect(fresh.req.memoryMb).toBe(oldReq.memoryMb);
    expect(fresh.req.env.APIFY_INPUT_KEY).toBe('INPUT-METAMORPH-1');
    expect(fresh.req.env.ACTOR_INPUT_KEY).toBe('INPUT-METAMORPH-1');
    expect(docker.volumes.has(VOL)).toBe(true);
    expect(calls('createVolume')).toHaveLength(1); // the run's volume was kept, not made again
    // the input went to the key-value store under the new key
    expect(fetched).toHaveLength(1);
    expect(fetched[0].url).toMatch(/\/v2\/key-value-stores\/kv1\/records\/INPUT-METAMORPH-1$/);
    expect(fetched[0].init.method).toBe('PUT');
    // the run goes on and ends with the new container
    expect(statuses()).toEqual(['RUNNING']);
    docker.finish(fresh.id, 0);
    await until(() => statuses().includes('SUCCEEDED'));
  });

  it('a repeat of an applied n answers again and does nothing else', async () => {
    const rm = make();
    await startRun(rm);
    const m = metamorph(next());
    rm.onMetamorph(m);
    await until(() => answers('runner.metamorphed').length === 1);
    const n = docker.calls.length;
    rm.onMetamorph(m);
    expect(answers('runner.metamorphed')).toHaveLength(2);
    expect(docker.calls.length).toBe(n);
    expect(fetched).toHaveLength(1);
  });

  it('a pull that fails is FAILED, and the old container was not stopped before it', async () => {
    const rm = make();
    await startRun(rm);
    docker.pullFails = 'denied';
    rm.onMetamorph(metamorph(next()));
    await until(() => statuses().includes('FAILED'));
    expect(calls('stopContainer')).toHaveLength(0);
    expect(answers('runner.metamorphed')).toHaveLength(0);
  });

  it('an abort between stopping the old container and creating the new one ends ABORTED', async () => {
    const rm = make();
    await startRun(rm);
    const old = docker.first;
    const g = gate();
    docker.holdCreate = g.p;
    rm.onMetamorph(metamorph(next()));
    await until(() => calls('stopContainer').length === 1);
    rm.onAbort('run1', 1);
    await new Promise((r) => setTimeout(r, 20));
    g.open();
    await until(() => statuses().includes('ABORTED'));
    expect(answers('runner.metamorphed')).toHaveLength(0);
    expect([...docker.containers.values()].some((c) => c.running)).toBe(false);
    expect(docker.containers.get(old)?.running ?? false).toBe(false);
  });

  it('an abort between creating and starting the new container ends ABORTED', async () => {
    const rm = make();
    await startRun(rm);
    const g = gate();
    docker.holdStart = g.p;
    rm.onMetamorph(metamorph(next()));
    await until(() => calls('createContainer').length === 2);
    rm.onAbort('run1', 1);
    await new Promise((r) => setTimeout(r, 20));
    g.open();
    await until(() => statuses().includes('ABORTED'));
    expect([...docker.containers.values()].some((c) => c.running)).toBe(false);
  });
});

describe('deadlines are not reset', () => {
  it('the timeout keeps its original deadline across a reboot and a metamorph', async () => {
    const rm = make();
    await startRun(rm, spec({ timeoutSecs: 25 })); // 25 x 20 ms
    const deadline = docker.containers.get(docker.first).req.labels[LABEL_DEADLINE];
    expect(deadline).toBeTruthy();
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
    rm.onMetamorph(metamorph(next({ timeoutSecs: 100_000 })));
    await until(() => answers('runner.metamorphed').length === 1);
    const fresh = [...docker.containers.values()][0]!;
    expect(fresh.req.labels[LABEL_DEADLINE]).toBe(deadline);
    expect(rm.leases()).toEqual([{ runId: 'run1', epoch: 1 }]);
    await until(() => statuses().includes('TIMED_OUT'), 3000);
    expect(Date.now()).toBeGreaterThanOrEqual(Number(deadline) - 5);
    expect(fresh.running).toBe(false);
  });
});

describe('a transform never outlives the run (fix round 1)', () => {
  it('a request that lands while supervise looks at a container that exited by itself changes nothing', async () => {
    const rm = make();
    await startRun(rm);
    const c = docker.first;
    const g = gate();
    docker.holdInspect = g.p;
    docker.finish(c, 0);
    await until(() => docker.inspectHits > 0);
    rm.onReboot(reboot(1));
    rm.onMetamorph(metamorph(next()));
    g.open();
    await until(() => statuses().includes('SUCCEEDED'));
    expect(statuses()).toEqual(['RUNNING', 'SUCCEEDED']);
    expect(calls('startContainer')).toHaveLength(1);
    expect(calls('createContainer')).toHaveLength(1);
    expect(calls('stopContainer')).toHaveLength(0);
    expect(answers('runner.rebooted')).toHaveLength(0);
    expect(answers('runner.metamorphed')).toHaveLength(0);
    expect([...docker.containers.values()].some((x) => x.running)).toBe(false);
    expect(docker.containers.size).toBe(1);
  });

  it('a reboot that races an exit 0 in the same moment keeps SUCCEEDED and does not restart', async () => {
    const rm = make();
    await startRun(rm);
    docker.finish(docker.first, 0);
    rm.onReboot(reboot(1));
    await until(() => statuses().includes('SUCCEEDED'));
    await new Promise((r) => setTimeout(r, 30));
    expect(statuses()).toEqual(['RUNNING', 'SUCCEEDED']);
    expect(calls('startContainer')).toHaveLength(1);
    expect(answers('runner.rebooted')).toHaveLength(0);
  });

  it('a metamorph that races an exit 0 keeps SUCCEEDED and creates no new container', async () => {
    const rm = make();
    await startRun(rm);
    docker.finish(docker.first, 0);
    rm.onMetamorph(metamorph(next()));
    await until(() => statuses().includes('SUCCEEDED'));
    await new Promise((r) => setTimeout(r, 30));
    expect(statuses()).toEqual(['RUNNING', 'SUCCEEDED']);
    expect(calls('createContainer')).toHaveLength(1);
    expect(answers('runner.metamorphed')).toHaveLength(0);
    expect([...docker.containers.values()].some((x) => x.running)).toBe(false);
  });

  it('a revoke while the new container starts leaves no container behind', async () => {
    const rm = make();
    await startRun(rm);
    const g = gate();
    docker.holdStart = g.p;
    rm.onMetamorph(metamorph(next()));
    await until(() => calls('createContainer').length === 2);
    rm.onRevoked('run1', 1);
    g.open();
    await until(() => docker.containers.size === 0);
    expect(answers('runner.metamorphed')).toHaveLength(0);
    expect(rm.leases()).toEqual([]);
  });
});

describe('request handling (fix round 1)', () => {
  it('ignores a second request while one is in progress', async () => {
    const rm = make();
    await startRun(rm);
    const g = gate();
    const log: string[] = [];
    docker.holdStart = g.p;
    rm.onReboot(reboot(1));
    await until(() => calls('stopContainer').length === 1);
    rm.onReboot(reboot(2));
    rm.onMetamorph(metamorph(next()));
    g.open();
    await until(() => answers('runner.rebooted').length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(log).toEqual([]);
    expect(answers('runner.rebooted')).toHaveLength(1);
    expect(answers('runner.metamorphed')).toHaveLength(0);
    expect(calls('stopContainer')).toHaveLength(1);
    expect(calls('startContainer')).toHaveLength(2);
    expect(calls('createContainer')).toHaveLength(1);
  });

  it('a request that arrives before the container has started is carried out exactly once after the start', async () => {
    const rm = make();
    const g = gate();
    docker.holdStart = g.p;
    rm.onOffer(offer(spec()));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => calls('createContainer').length === 1);
    rm.onReboot(reboot(1));
    expect(calls('stopContainer')).toHaveLength(0);
    g.open();
    await until(() => answers('runner.rebooted').length === 1);
    await new Promise((r) => setTimeout(r, 30));
    expect(answers('runner.rebooted')).toHaveLength(1);
    expect(calls('stopContainer')).toHaveLength(1);
    expect(calls('startContainer')).toHaveLength(2);
  });

  it('a metamorph with no input leaves the input keys alone and stores nothing', async () => {
    const rm = make();
    await startRun(rm);
    fetched = [];
    rm.onMetamorph(metamorph(next({ input: null })));
    await until(() => answers('runner.metamorphed').length === 1);
    const fresh = [...docker.containers.values()][0]!;
    expect(fresh.req.env.APIFY_INPUT_KEY).toBeUndefined();
    expect(fresh.req.env.ACTOR_INPUT_KEY).toBeUndefined();
    expect(fetched).toHaveLength(0);
  });

  it('a metamorph that names a new volume which already exists is refused before the old container is stopped', async () => {
    const rm = make();
    await startRun(rm);
    const extra = 'ccrun-run1-1-extra';
    await docker.createVolume(extra, {});
    rm.onMetamorph(
      metamorph(
        next({
          container: {
            image: `ghcr.io/acme/other@${DIGEST2}`,
            networkMode: 'bridge',
            mounts: [{ type: 'volume', source: extra, target: '/x' }],
          },
        })
      )
    );
    await until(() => statuses().includes('FAILED'));
    expect(calls('stopContainer')).toHaveLength(0);
    expect(String(sent.filter((m) => m.status === 'FAILED')[0].statusMessage)).toMatch(
      /volume_exists/
    );
  });

  it('after a reboot the logs are followed from the restart, even when the container already exited again', async () => {
    const rm = make();
    await startRun(rm);
    docker.afterStart = (cid) => {
      docker.emit(cid, 'stdout', 'after the restart\n');
      docker.finish(cid, 0);
    };
    rm.onReboot(reboot(1));
    await until(() => statuses().includes('SUCCEEDED'));
    expect(typeof docker.sinces.at(-1)).toBe('number');
    const logged = sent
      .filter((m) => m.type === 'log')
      .map((m) => String(m.data))
      .join('');
    expect(logged).toContain('after the restart');
  });
});

describe('recovery (fix round 1)', () => {
  const labels = {
    [LABEL_RUNNER]: 'r1',
    [LABEL_RUN]: 'run1',
    [LABEL_EPOCH]: '1',
    'crawlee-cloud.memory-mb': '512',
  };
  async function crashedRun(n?: number) {
    await docker.createVolume(VOL, labels);
    const cid = await docker.createContainer({
      name: 'ccrun-run1-1',
      image: `ghcr.io/acme/actor@${DIGEST}`,
      env: {},
      labels: { ...labels, ...(n ? { [LABEL_METAMORPH]: String(n) } : {}) },
      memoryMb: 512,
      pidsLimit: 1,
      mounts: [{ type: 'volume', source: VOL, target: '/data' }],
    });
    await docker.startContainer(cid);
    return cid;
  }

  it("a metamorph after a recovery may mount the run's own volume", async () => {
    await crashedRun();
    const rm = make();
    await rm.recover();
    rm.onMetamorph(metamorph(next({}, 1), 1));
    await until(() => answers('runner.metamorphed').length === 1);
    expect(statuses()).not.toContain('FAILED');
    expect(calls('createVolume')).toHaveLength(1); // only the test's own
    expect(docker.volumes.has(VOL)).toBe(true);
  });

  it('a metamorph carried out before the crash and sent again afterwards is only answered again', async () => {
    await crashedRun(2);
    const rm = make();
    await rm.recover();
    const n = docker.calls.length;
    rm.onMetamorph(metamorph(next({}, 2), 2));
    expect(answers('runner.metamorphed')).toEqual([
      { type: 'runner.metamorphed', runId: 'run1', epoch: 1, n: 2 },
    ]);
    expect(docker.calls.length).toBe(n);
  });
});

describe('proxy runs (fix round 1)', () => {
  let made: Array<ProxyGateway>;
  const gw = (o: GatewayOptions) => {
    const g = new ProxyGateway({ ...o, host: '127.0.0.1' });
    made.push(g);
    return g;
  };
  const makeP = () =>
    new RunManager(cfg(), id, docker, (m) => sent.push(m), {
      log: () => {},
      timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
      proxyGateway: gw,
      inContainer: () => false,
    });
  beforeEach(() => {
    made = [];
  });
  afterEach(() => {
    for (const g of made) void g.close().catch(() => {});
  });

  it('a run with no gateway refuses a spec that asks for one, before anything is stopped', async () => {
    const rm = makeP();
    await startRun(rm);
    rm.onMetamorph(metamorph(next({ proxy: { mode: 'direct' } })));
    await until(() => statuses().includes('FAILED'));
    expect(calls('stopContainer')).toHaveLength(0);
    expect(String(sent.filter((m) => m.status === 'FAILED')[0].statusMessage)).toMatch(
      /spec_proxy_changed/
    );
  });

  it('a run with a gateway refuses a spec without one, and one with another mode', async () => {
    for (const proxy of [undefined, { mode: 'upstream', upstreams: ['http://u:p@h.example:80'] }]) {
      sent = [];
      docker = new GatedDocker();
      docker.pullResult = (ref) => ({ id: 'sha256:img', repoDigests: [ref], repoTags: [] });
      const rm = makeP();
      await startRun(rm, spec({ proxy: { mode: 'direct' } }));
      rm.onMetamorph(metamorph(next(proxy ? { proxy: proxy as never } : {})));
      await until(() => statuses().includes('FAILED'));
      expect(calls('stopContainer')).toHaveLength(0);
      expect(String(sent.filter((m) => m.status === 'FAILED')[0].statusMessage)).toMatch(
        /spec_proxy_changed/
      );
    }
  });

  it('a matching spec joins the new container to the run network and keeps the gateway env and label', async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    rm.onMetamorph(metamorph(next({ proxy: { mode: 'direct' } })));
    await until(() => answers('runner.metamorphed').length === 1);
    expect(calls('connectNetwork')).toHaveLength(2);
    const fresh = [...docker.containers.values()][0]!;
    expect(fresh.req.labels[LABEL_PROXY]).toBe('direct');
    expect(fresh.req.env.APIFY_PROXY_HOSTNAME).toBeTruthy();
    expect(fresh.req.env.APIFY_PROXY_PASSWORD).toMatch(/^[0-9a-f]{64}$/);
  });

  it('a reboot whose pre-stop inspect fails still pins the gateway to the container', async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    const pins: string[][] = [];
    const g = made[0];
    const orig = g.setAllowedClients.bind(g);
    g.setAllowedClients = (ips: string[]) => {
      pins.push(ips);
      return orig(ips);
    };
    docker.failNextInspect = true;
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
    expect(pins.length).toBeGreaterThan(0);
    expect(pins.at(-1)).toHaveLength(1);
  });

  it('a container with no network is not attached and gets no gateway env', async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    rm.onMetamorph(
      metamorph(
        next({
          container: {
            image: `ghcr.io/acme/other@${DIGEST2}`,
            networkMode: 'none',
            mounts: [{ type: 'volume', source: VOL, target: '/data' }],
          },
        })
      )
    );
    await until(() => answers('runner.metamorphed').length === 1);
    expect(calls('connectNetwork')).toHaveLength(1);
    const fresh = [...docker.containers.values()][0]!;
    expect(fresh.req.labels[LABEL_PROXY]).toBeUndefined();
    expect(fresh.req.env.APIFY_PROXY_HOSTNAME).toBeUndefined();
  });
});

describe('a request right after a transition (fix round 2)', () => {
  it('is carried out when the old container wait wakes late', async () => {
    const rm = make();
    await startRun(rm);
    const w = gate();
    const l = gate();
    docker.holdWaitOnce = w.p;
    docker.holdLogsOnce = l.p;
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
    w.open();
    await new Promise((r) => setTimeout(r, 40));
    rm.onReboot(reboot(2));
    l.open();
    await until(() => answers('runner.rebooted').length === 2);
    expect(statuses()).not.toContain('SUCCEEDED');
    expect(calls('startContainer')).toHaveLength(3);
  });
});

describe('review findings (fix round 3)', () => {
  let made: Array<ProxyGateway>;
  const makeP = () =>
    new RunManager(cfg(), id, docker, (m) => sent.push(m), {
      log: () => {},
      timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
      proxyGateway: (o: GatewayOptions) => {
        const g = new ProxyGateway({ ...o, host: '127.0.0.1' });
        made.push(g);
        return g;
      },
      inContainer: () => false,
    });
  beforeEach(() => {
    made = [];
  });
  afterEach(() => {
    for (const g of made) void g.close().catch(() => {});
  });
  const noNetwork = () =>
    next({
      container: {
        image: `ghcr.io/acme/other@${DIGEST2}`,
        networkMode: 'none',
        mounts: [{ type: 'volume', source: VOL, target: '/data' }],
      },
    });

  it('I1: a reboot after a metamorph to a container with no network does not pin the gateway', async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    rm.onMetamorph(metamorph(noNetwork()));
    await until(() => answers('runner.metamorphed').length === 1);
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
    expect(statuses()).not.toContain('FAILED');
    expect(calls('startContainer')).toHaveLength(3);
  });

  it('I1: a reboot of a container on the run network still pins the gateway', async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    const pins: string[][] = [];
    const orig = made[0].setAllowedClients.bind(made[0]);
    made[0].setAllowedClients = (ips: string[]) => {
      pins.push(ips);
      return orig(ips);
    };
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
    expect(pins.at(-1)).toHaveLength(1);
  });

  it('I2: a reboot whose inspect keeps failing is not carried out, and the container is left alone', async () => {
    const rm = make();
    await startRun(rm);
    docker.failInspects = 2;
    rm.onReboot(reboot(1));
    await new Promise((r) => setTimeout(r, 60));
    expect(calls('stopContainer')).toHaveLength(0);
    expect(answers('runner.rebooted')).toHaveLength(0);
    expect(statuses()).toEqual(['RUNNING']);
  });

  it('I2: a metamorph whose inspect keeps failing is not carried out, and nothing is stopped or created', async () => {
    const rm = make();
    await startRun(rm);
    docker.failInspects = 2;
    rm.onMetamorph(metamorph(next()));
    await new Promise((r) => setTimeout(r, 80));
    expect(calls('stopContainer')).toHaveLength(0);
    expect(calls('createContainer')).toHaveLength(1);
    expect(answers('runner.metamorphed')).toHaveLength(0);
    expect(statuses()).toEqual(['RUNNING']);
  });

  it('I2: one failed inspect is retried', async () => {
    const rm = make();
    await startRun(rm);
    docker.failInspects = 1;
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
  });

  describe('recovered run', () => {
    const base = { [LABEL_RUNNER]: 'r1', [LABEL_RUN]: 'run1', [LABEL_EPOCH]: '1' };
    async function crashed(extra: Record<string, string>) {
      await docker.createVolume(VOL, base);
      const cid = await docker.createContainer({
        name: 'ccrun-run1-1',
        image: `ghcr.io/acme/actor@${DIGEST}`,
        env: {},
        labels: { ...base, ...extra },
        memoryMb: 512,
        pidsLimit: 1,
        mounts: [{ type: 'volume', source: VOL, target: '/data' }],
      });
      await docker.startContainer(cid);
      return cid;
    }

    it('I3: a metamorph of a run recovered without its memory label is refused before anything is stopped', async () => {
      await crashed({});
      const rm = make();
      await rm.recover();
      const before = docker.calls.length;
      rm.onMetamorph(metamorph(next()));
      await until(() => statuses().includes('FAILED'));
      expect(String(sent.filter((m) => m.status === 'FAILED')[0].statusMessage)).toMatch(
        /spec_memory_unknown/
      );
      const after = docker.calls.slice(before);
      expect(after.some((x) => x.startsWith('stopContainer'))).toBe(false);
      expect(after.some((x) => x.startsWith('createContainer'))).toBe(false);
      expect(answers('runner.metamorphed')).toHaveLength(0);
    });

    it('I5: a metamorph without input after a recovery keeps the input key of the container before the crash', async () => {
      await crashed({
        'crawlee-cloud.memory-mb': '512',
        [LABEL_METAMORPH]: '1',
        [LABEL_INPUT_KEY]: 'INPUT-METAMORPH-1',
      });
      const rm = make();
      await rm.recover();
      rm.onMetamorph(metamorph(next({ input: null }, 2), 2));
      await until(() => answers('runner.metamorphed').length === 1);
      const fresh = [...docker.containers.values()][0]!;
      expect(fresh.req.env.APIFY_INPUT_KEY).toBe('INPUT-METAMORPH-1');
      expect(fresh.req.env.ACTOR_INPUT_KEY).toBe('INPUT-METAMORPH-1');
      expect(fresh.req.labels[LABEL_INPUT_KEY]).toBe('INPUT-METAMORPH-1');
    });
  });

  it('I4: the old container is removed as soon as it is stopped, so a crash before the input is stored leaves none', async () => {
    const g = gate();
    const rm = new RunManager(cfg(), id, docker, (m) => sent.push(m), {
      log: () => {},
      timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
      fetch: () => g.p.then(() => new Response(null, { status: 200 })),
    });
    await startRun(rm);
    const old = docker.first;
    rm.onMetamorph(metamorph(next()));
    await until(() => calls('stopContainer').length === 1);
    await new Promise((r) => setTimeout(r, 30));
    // the input is still being stored (the crash happens here)
    expect(docker.containers.has(old)).toBe(false);
    const rm2 = make();
    expect(await rm2.recover()).toBe(0);
    g.open();
  });

  it('I5: a metamorph without input after one with input keeps the key of that input', async () => {
    const rm = make();
    await startRun(rm);
    rm.onMetamorph(metamorph(next({}, 1), 1));
    await until(() => answers('runner.metamorphed').length === 1);
    rm.onMetamorph(metamorph(next({ input: null }, 2), 2));
    await until(() => answers('runner.metamorphed').length === 2);
    const fresh = [...docker.containers.values()][0]!;
    expect(fresh.req.env.APIFY_INPUT_KEY).toBe('INPUT-METAMORPH-1');
    expect(fresh.req.env.ACTOR_INPUT_KEY).toBe('INPUT-METAMORPH-1');
    expect(fresh.req.labels[LABEL_INPUT_KEY]).toBe('INPUT-METAMORPH-1');
  });

  const stale = {
    APIFY_TOKEN: 'tok',
    APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1',
    ACTOR_MEMORY_MBYTES: '9999',
    APIFY_MEMORY_MBYTES: '9999',
    ACTOR_TIMEOUT_AT: '2000-01-01T00:00:00.000Z',
  };

  it("I6: the new container's memory and deadline are the run's, whatever the spec's env says", async () => {
    const rm = make();
    await startRun(rm, spec({ timeoutSecs: 1000, env: stale }));
    rm.onMetamorph(metamorph(next({ env: stale })));
    await until(() => answers('runner.metamorphed').length === 1);
    const fresh = [...docker.containers.values()][0]!;
    expect(fresh.req.env.ACTOR_MEMORY_MBYTES).toBe('512');
    expect(fresh.req.env.APIFY_MEMORY_MBYTES).toBe('512');
    expect(fresh.req.env.ACTOR_TIMEOUT_AT).toBe(
      new Date(Number(fresh.req.labels[LABEL_DEADLINE])).toISOString()
    );
  });

  it('I6: a run with no timeout gets no deadline in the new env', async () => {
    const rm = make();
    await startRun(rm);
    rm.onMetamorph(
      metamorph(next({ env: { ...stale, ACTOR_TIMEOUT_AT: '2000-01-01T00:00:00.000Z' } }))
    );
    await until(() => answers('runner.metamorphed').length === 1);
    const fresh = [...docker.containers.values()][0]!;
    expect(fresh.req.env.ACTOR_TIMEOUT_AT).toBeUndefined();
  });
});

describe('the API shim through a metamorph and a reboot', () => {
  const shimCfg = (): RunnerConfig =>
    loadConfig({
      RUNNER_API_URL: 'http://127.0.0.1:9',
      RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*',
      RUNNER_MEMORY_MB: '1024',
      RUNNER_SLOTS: '2',
      RUNNER_API_SHIM: '1',
    });
  let shims: ApiShim[];
  let closes: Map<ApiShim, number>;
  let gws: ProxyGateway[];
  const makeSh = () =>
    new RunManager(shimCfg(), id, docker, (m) => sent.push(m), {
      log: () => {},
      timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
      proxyGateway: (o: GatewayOptions) => {
        const g = new ProxyGateway({ ...o, host: '127.0.0.1' });
        gws.push(g);
        return g;
      },
      apiShim: (o: ShimOptions) => {
        const s = new ApiShim({ ...o, host: '127.0.0.1' });
        const close = s.close.bind(s);
        s.close = () => {
          closes.set(s, (closes.get(s) ?? 0) + 1);
          return close();
        };
        shims.push(s);
        return s;
      },
      inContainer: () => false,
    });
  const allowed = (s: ApiShim) =>
    [...((s as unknown as { allowed: Set<string> | null }).allowed ?? [])].sort();
  const newest = () => [...docker.containers.values()].at(-1)!;
  const ipOf = (cid: string) => {
    for (const n of docker.networks.values()) {
      const ip = n.members.get(cid);
      if (ip) return ip;
    }
    return undefined;
  };
  beforeEach(() => {
    shims = [];
    closes = new Map();
    gws = [];
  });
  afterEach(() => {
    for (const g of gws) void g.close().catch(() => {});
    for (const s of shims) void s.close().catch(() => {});
  });

  for (const withProxy of [false, true]) {
    const proxy = withProxy ? { proxy: { mode: 'direct' as const } } : {};
    describe(withProxy ? 'a run with a proxy' : 'a run without a proxy', () => {
      it('keeps its one shim: same URL, label, network and exactly the new container served', async () => {
        const rm = makeSh();
        await startRun(rm, spec(proxy));
        const oldId = docker.first;
        const oldEnv = docker.containers.get(oldId).req.env;
        expect(shims).toHaveLength(1);
        rm.onMetamorph(metamorph(next(proxy)));
        await until(() => answers('runner.metamorphed').length === 1);
        expect(shims).toHaveLength(1);
        const fresh = newest();
        expect(fresh.id).not.toBe(oldId);
        expect(fresh.req.env.APIFY_API_BASE_URL).toBe(oldEnv.APIFY_API_BASE_URL);
        expect(fresh.req.labels[LABEL_SHIM]).toBe('1');
        expect(docker.networks.size).toBe(1);
        const [net] = [...docker.networks.values()];
        const ip = net!.members.get(fresh.id);
        expect(ip).toBeTruthy();
        expect(allowed(shims[0])).toEqual([ip]);
        // joined once (the proxy's network is the shim's)
        expect(calls(`connectNetwork ${net!.id} ${fresh.id}`)).toHaveLength(1);
        expect(closes.get(shims[0]) ?? 0).toBe(0);
      });

      it('closes the shim exactly once when the run ends after a metamorph', async () => {
        const rm = makeSh();
        await startRun(rm, spec(proxy));
        rm.onMetamorph(metamorph(next(proxy)));
        await until(() => answers('runner.metamorphed').length === 1);
        docker.finish(newest().id, 0);
        await until(() => statuses().includes('SUCCEEDED'));
        expect(closes.get(shims[0])).toBe(1);
      });
    });
  }

  it('a failed metamorph closes the shim exactly once', async () => {
    const rm = makeSh();
    await startRun(rm, spec());
    docker.startFails = 'no way';
    rm.onMetamorph(metamorph(next()));
    await until(() => statuses().includes('FAILED'));
    expect(shims).toHaveLength(1);
    expect(closes.get(shims[0])).toBe(1);
  });

  it('after a runner restart following a metamorph the shim is back, serving the new container', async () => {
    const rm = makeSh();
    await startRun(rm, spec());
    const port = shims[0].address?.port;
    rm.onMetamorph(metamorph(next()));
    await until(() => answers('runner.metamorphed').length === 1);
    const fresh = newest();
    rm.dispose();
    await shims[0].close();
    const before = shims.length;
    const rm2 = makeSh();
    expect(await rm2.recover()).toBe(1);
    await until(() => shims.length === before + 1);
    const back = shims.at(-1);
    await until(() => allowed(back).length === 1);
    expect(back.address?.port).toBe(port);
    expect(allowed(back)).toEqual([ipOf(fresh.id)]);
    rm2.dispose();
  });

  it('a reboot pins the shim to the container after the restart', async () => {
    const rm = makeSh();
    await startRun(rm, spec());
    const pins: string[][] = [];
    const orig = shims[0].setAllowedClients.bind(shims[0]);
    shims[0].setAllowedClients = (ips: string[]) => {
      pins.push(ips);
      return orig(ips);
    };
    const c = docker.first;
    rm.onReboot(reboot(1));
    await until(() => answers('runner.rebooted').length === 1);
    expect(pins.length).toBeGreaterThan(0);
    expect(pins.at(-1)).toEqual([ipOf(c)]);
    expect(allowed(shims[0])).toEqual([ipOf(c)]);
  });

  it('a metamorph that needs a shim the run does not have is refused (spec_shim_changed), the old container keeps running', async () => {
    const rm = makeSh();
    await startRun(rm, spec({ env: {} }));
    expect(shims).toHaveLength(0);
    const old = docker.first;
    rm.onMetamorph(metamorph(next({ env: { APIFY_TOKEN: 'tok' } })));
    await until(() => statuses().includes('FAILED'));
    expect(String(sent.filter((m) => m.status === 'FAILED')[0].statusMessage)).toMatch(
      /spec_shim_changed/
    );
    expect(calls('stopContainer')).toHaveLength(0);
    expect(calls('pullImage')).toHaveLength(1); // the run's own
    expect(calls(`startContainer ${old}`)).toHaveLength(1);
    expect(answers('runner.metamorphed')).toHaveLength(0);
  });

  it('a metamorph from a shim run to a container with no network is allowed, and gets no shim', async () => {
    const rm = makeSh();
    await startRun(rm, spec());
    rm.onMetamorph(
      metamorph(
        next({
          container: {
            image: `ghcr.io/acme/other@${DIGEST2}`,
            networkMode: 'none',
            mounts: [{ type: 'volume', source: VOL, target: '/data' }],
          },
        })
      )
    );
    await until(() => answers('runner.metamorphed').length === 1);
    const fresh = newest();
    expect(fresh.req.labels[LABEL_SHIM]).toBeUndefined();
    expect(fresh.req.env.APIFY_API_BASE_URL).toBeUndefined();
  });
});
