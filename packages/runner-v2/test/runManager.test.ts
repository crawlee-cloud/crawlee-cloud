import { generateKeyPairSync } from 'node:crypto';
import { readFileSync } from 'node:fs';
import net from 'node:net';
import { hostname } from 'node:os';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type RunnerConfig } from '../src/config.js';
import type { Identity } from '../src/identity.js';
import type { JobSpec } from '../src/jobSpec.js';
import { BucketHealth, type SelfTestClient } from '../src/bucket/selfTest.js';
import { LABEL_RUN, LABEL_RUNNER, LABEL_EPOCH, RunManager } from '../src/runManager.js';
import { ProxyGateway, type GatewayOptions } from '../src/proxy/gateway.js';
import { LABEL_PROXY, ProxySetupError, RunProxies } from '../src/proxy/runProxy.js';
import { LABEL_SHIM } from '../src/shim/runShim.js';
import { ApiShim, type ShimOptions } from '../src/shim/server.js';
import { validatePullReport, type JobSpecProxy } from '@crawlee-cloud/runner-protocol';
import { FakeDocker } from './fakeDocker.js';
import { newSigner, seal } from './seal.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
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
const cfg = (extra: Record<string, string> = {}): RunnerConfig =>
  loadConfig({
    RUNNER_API_URL: 'http://127.0.0.1:9',
    RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*,crawlee-cloud/actor-*',
    RUNNER_MEMORY_MB: '1024',
    RUNNER_SLOTS: '2',
    // the shim has its own tests below; the rest run without it
    RUNNER_API_SHIM: '0',
    ...extra,
  });
const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
  v: 1,
  runId: 'run1',
  epoch: 1,
  workspaceId: 'ws1',
  runnerId: 'r1',
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  image: { ref: 'ghcr.io/acme/actor', digest: DIGEST, source: 'registry' },
  container: { image: `ghcr.io/acme/actor@${DIGEST}`, networkMode: 'bridge' },
  memoryMb: 512,
  timeoutSecs: null,
  env: { APIFY_TOKEN: 'tok' },
  input: null,
  storageMode: 'x',
  ...over,
});
const offer = (s: JobSpec, extra: Record<string, unknown> = {}) => ({
  type: 'offer',
  runId: s.runId,
  epoch: s.epoch,
  leaseTtlMs: 180_000,
  jobSpec: seal(s, signer, enc, { runId: s.runId, epoch: s.epoch }),
  ...extra,
});
const until = async (f: () => boolean, ms = 2000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
};

let docker: FakeDocker;
let sent: Array<Record<string, unknown>>;
let fetched: Array<{ url: string; init: RequestInit }>;
let fetchStatus = 200;
const make = (c = cfg(), identity = id) =>
  new RunManager(c, identity, docker, (m) => sent.push(m), {
    log: () => {},
    timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
    fetch: (url: string, init: RequestInit) => {
      fetched.push({ url, init });
      return Promise.resolve(new Response(null, { status: fetchStatus }));
    },
  });
const types = () => sent.map((m) => m.type);
const statuses = () => sent.filter((m) => m.type === 'run_status').map((m) => m.status);
const declined = () => sent.find((m) => m.type === 'decline')?.reason;
/** Offer, wait for the accept and the RUNNING status, acknowledge it. */
async function startRun(rm: RunManager, s = spec()) {
  rm.onOffer(offer(s));
  await until(() => statuses().includes('RUNNING'));
  rm.onAck(s.runId, 1);
  await until(
    () => docker.containers.size > 0 && docker.calls.some((c) => c.startsWith('startContainer'))
  );
}

beforeEach(() => {
  docker = new FakeDocker();
  sent = [];
  fetched = [];
  fetchStatus = 200;
  docker.pullResult = (ref) => ({ id: 'sha256:img', repoDigests: [ref], repoTags: [] });
});

describe('RunManager: declines', () => {
  it.each([
    ['no spec', () => ({ type: 'offer', runId: 'run1', epoch: 1, leaseTtlMs: 1000 }), 'no_spec'],
    ['wrong runner', () => offer(spec({ runnerId: 'other' })), 'spec_other_runner'],
    [
      'expired',
      () => offer(spec({ expiresAt: new Date(Date.now() - 1000).toISOString() })),
      'spec_expired',
    ],
    [
      "image not on this machine's list",
      () => {
        const s = spec({
          image: { ref: 'evil.io/x', digest: DIGEST, source: 'registry' },
          container: { image: `evil.io/x@${DIGEST}` },
        });
        return offer(s);
      },
      'image_not_allowed',
    ],
    [
      'a bind mount',
      () =>
        offer(
          spec({
            container: {
              image: `ghcr.io/acme/actor@${DIGEST}`,
              mounts: [{ type: 'bind', source: '/etc', target: '/x' }],
            } as never,
          })
        ),
      'refused',
    ],
    [
      'a volume outside this run',
      () =>
        offer(
          spec({
            container: {
              image: `ghcr.io/acme/actor@${DIGEST}`,
              mounts: [{ type: 'volume', source: 'runner-data', target: '/x' }],
            },
          })
        ),
      'refused',
    ],
    ['more memory than the machine', () => offer(spec({ memoryMb: 4096 })), 'no_memory'],
  ])('%s', (_n, make1, reason) => {
    const rm = make();
    rm.onOffer(make1());
    expect(declined()).toBe(reason);
    expect(docker.calls).toEqual([]);
    expect(rm.leases()).toEqual([]);
  });

  it('a malformed offer, and a spec sealed to another offer', () => {
    const rm = make();
    rm.onOffer({ type: 'offer', runId: 'run1', epoch: 1, leaseTtlMs: 5, jobSpec: { v: 2 } });
    expect(declined()).toBe('bad_offer');
    sent = [];
    const s = spec();
    rm.onOffer({ ...offer(s), epoch: 2 });
    expect(declined()).toBe('cannot_open');
  });

  it('an identity without the pinned key declines and says why', () => {
    const logs: string[] = [];
    const rm = new RunManager(
      cfg(),
      { ...id, jobSpecSigningKey: undefined },
      docker,
      (m) => sent.push(m),
      {
        log: (m) => logs.push(m),
      }
    );
    rm.onOffer(offer(spec()));
    expect(declined()).toBe('no_signing_key');
    expect(logs.join('\n')).toMatch(/enroll it again/);
  });

  it('a local image that is not there, and a volume that already exists, are declined before the accept', async () => {
    const rm = make();
    const local = spec({
      image: { ref: 'crawlee-cloud/actor-a', digest: 'sha256:' + 'b'.repeat(64), source: 'local' },
      container: { image: `crawlee-cloud/actor-a@sha256:${'b'.repeat(64)}` },
    });
    rm.onOffer(offer(local));
    await until(() => declined() !== undefined);
    expect(declined()).toBe('image_not_present');
    expect(types()).not.toContain('accept');
    sent = [];
    docker.volumes.set('ccrun-run2-1-data', {});
    const s = spec({
      runId: 'run2',
      container: {
        image: `ghcr.io/acme/actor@${DIGEST}`,
        mounts: [{ type: 'volume', source: 'ccrun-run2-1-data', target: '/d' }],
      },
    });
    rm.onOffer(offer(s));
    await until(() => declined() !== undefined);
    expect(declined()).toBe('volume_exists');
    expect(docker.volumes.has('ccrun-run2-1-data')).toBe(true); // never touched
  });

  it('declines when the slots are taken, and when draining', async () => {
    const rm = make(cfg({ RUNNER_SLOTS: '1' }));
    await startRun(rm);
    expect(rm.capacity()).toEqual({ slots: 1, memoryMb: 1024 }); // the total, not what is free
    sent = [];
    rm.onOffer(offer(spec({ runId: 'run2' })));
    expect(declined()).toBe('no_slot');
    sent = [];
    rm.setDraining(true);
    rm.onOffer(offer(spec({ runId: 'run3' })));
    expect(declined()).toBe('draining');
  });
});

describe('RunManager: a run', () => {
  it('accepts, waits for the ack of seq 1, then pulls, creates and starts', async () => {
    const rm = make();
    rm.onOffer(offer(spec()));
    await until(() => statuses().includes('RUNNING'));
    expect(types().slice(0, 2)).toEqual(['accept', 'run_status']);
    expect(sent[1]).toMatchObject({ seq: 1, status: 'RUNNING', runId: 'run1', epoch: 1 });
    await new Promise((r) => setTimeout(r, 40));
    expect(docker.calls).toEqual([]); // nothing before the ack
    rm.onAck('run1', 1);
    await until(() => docker.calls.some((c) => c.startsWith('startContainer')));
    expect(docker.calls.map((c) => c.split(' ')[0])).toEqual([
      'pullImage',
      'inspectImage',
      'createContainer',
      'startContainer',
    ]);
    const c = [...docker.containers.values()][0]!;
    expect(c.req.image).toBe(`ghcr.io/acme/actor@${DIGEST}`);
    expect(c.req.memoryMb).toBe(512);
    expect(c.req.pidsLimit).toBe(1024);
    expect(c.req.labels).toEqual({
      [LABEL_RUNNER]: 'r1',
      [LABEL_RUN]: 'run1',
      [LABEL_EPOCH]: '1',
      'crawlee-cloud.memory-mb': '512',
      'crawlee-cloud.segments': '0',
      'crawlee-cloud.dataset': '',
      'crawlee-cloud.storage': 'host',
    });
    expect(c.req.env).toEqual({ APIFY_TOKEN: 'tok' });
    expect(rm.capacity()).toEqual({ slots: 2, memoryMb: 1024 }); // total, not free
    expect(rm.leases()).toEqual([{ runId: 'run1', epoch: 1 }]);
  });

  it('no ack: gives the run up without starting anything', async () => {
    const rm = make();
    rm.onOffer(offer(spec()));
    await until(() => rm.leases().length === 0, 1500);
    expect(docker.calls).toEqual([]);
  });

  it('streams logs in batches, then SUCCEEDED on exit 0, and removes the container and volumes', async () => {
    const rm = make();
    await startRun(
      rm,
      spec({
        container: {
          image: `ghcr.io/acme/actor@${DIGEST}`,
          mounts: [
            { type: 'volume', source: 'ccrun-run1-1-abc', target: '/d' },
            { type: 'tmpfs', target: '/tmp' },
          ],
        },
      })
    );
    const cid = docker.first;
    docker.emit(cid, 'stdout', 'hello ');
    docker.emit(cid, 'stderr', 'wörld\n');
    await until(() => sent.some((m) => m.type === 'log'));
    docker.finish(cid, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    const log = sent
      .filter((m) => m.type === 'log')
      .map((m) => m.data)
      .join('');
    expect(log).toBe('hello wörld\n');
    expect(sent.find((m) => m.type === 'log')).toMatchObject({ runId: 'run1', epoch: 1 });
    // the container and volumes stay until the API has acknowledged the final status
    expect(docker.containers.size).toBe(1);
    expect(docker.volumes.size).toBe(1);
    const done = sent.filter((m) => m.type === 'run_status').at(-1);
    expect(done.seq).toBe(2);
    expect(rm.leases()).toHaveLength(1); // listed until acked
    rm.onAck('run1', 2);
    await until(() => rm.leases().length === 0);
    await until(() => docker.containers.size === 0 && docker.volumes.size === 0);
  });

  it('FAILED on a non-zero exit, with the out-of-memory case named', async () => {
    const rm = make();
    await startRun(rm);
    docker.finish(docker.first, 137, true);
    await until(() => statuses().includes('FAILED'));
    expect(sent.at(-1).statusMessage).toMatch(/out of memory/);
    sent = [];
    docker.containers.clear();
    docker.calls = [];
    const rm2 = make();
    await startRun(rm2, spec({ runId: 'run2' }));
    docker.finish(docker.first, 3);
    await until(() => statuses().includes('FAILED'));
    expect(sent.at(-1).statusMessage).toMatch(/code 3/);
  });

  it('TIMED_OUT: stops with a 10 s grace after timeoutSecs', async () => {
    const rm = make();
    await startRun(rm, spec({ timeoutSecs: 1 }));
    // the timeout itself takes 1 s, so allow a busy CI machine more than the default 2 s
    await until(() => statuses().includes('TIMED_OUT'), 10_000);
    expect(docker.calls).toContain(`stopContainer c1 10`);
    rm.onAck('run1', 2);
    await until(() => docker.containers.size === 0);
  });

  it('ABORTED on an abort; an abort for another epoch does nothing', async () => {
    const rm = make();
    await startRun(rm);
    rm.onAbort('run1', 9);
    await new Promise((r) => setTimeout(r, 30));
    expect(statuses()).toEqual(['RUNNING']);
    rm.onAbort('run1', 1);
    await until(() => statuses().includes('ABORTED'));
  });

  it('a revoked lease kills the container at once and reports nothing', async () => {
    const rm = make();
    await startRun(rm);
    rm.onRevoked('run1', 1);
    await until(() => rm.leases().length === 0);
    // removed (forced), not just killed: a start that is still on its way gets a 404
    expect(docker.calls).toContain('removeContainer c1');
    expect(statuses()).toEqual(['RUNNING']);
    expect(docker.containers.size).toBe(0);
  });

  it('a pull that fails, or that leaves the wrong digest, is FAILED and nothing runs', async () => {
    docker.pullFails = 'denied';
    const rm = make();
    rm.onOffer(offer(spec()));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    expect(docker.containers.size).toBe(0);
    sent = [];
    docker.pullFails = null;
    docker.pullResult = (ref) => ({
      id: 'x',
      repoDigests: [ref.split('@')[0] + '@sha256:' + 'c'.repeat(64)],
      repoTags: [],
    });
    rm.onOffer(offer(spec({ runId: 'run2' })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run2', 1);
    await until(() => statuses().includes('FAILED'));
    expect(sent.at(-1).statusMessage).toMatch(/digest/);
    expect(docker.containers.size).toBe(0);
  });

  it('runs a local image by its ID, never pulling it', async () => {
    const imageId = 'sha256:' + 'b'.repeat(64);
    docker.images.set(imageId, {
      id: imageId,
      repoDigests: [],
      repoTags: ['crawlee-cloud/actor-a:latest'],
    });
    const rm = make();
    await startRun(
      rm,
      spec({
        image: { ref: 'crawlee-cloud/actor-a', digest: imageId, source: 'local' },
        container: { image: `crawlee-cloud/actor-a@${imageId}` },
      })
    );
    expect(docker.calls.some((c) => c.startsWith('pullImage'))).toBe(false);
    expect([...docker.containers.values()][0]!.req.image).toBe(imageId);
  });

  it('declines a local image the machine does not hold under the spec repository', async () => {
    const imageId = 'sha256:' + 'b'.repeat(64);
    // the ID exists on this machine, but it is another image (say the runner's own), tagged elsewhere
    docker.images.set(imageId, { id: imageId, repoDigests: [], repoTags: ['runner:latest'] });
    const rm = make();
    rm.onOffer(
      offer(
        spec({
          image: { ref: 'crawlee-cloud/actor-a', digest: imageId, source: 'local' },
          container: { image: `crawlee-cloud/actor-a@${imageId}` },
        })
      )
    );
    await until(() => sent.some((m) => m.type === 'decline'));
    expect(sent.find((m) => m.type === 'decline').reason).toBe('image_not_allowed');
    expect(docker.containers.size).toBe(0);
    expect(rm.activeCount).toBe(0);
  });

  it('never sends the token or access headers to an address the spec names', async () => {
    const rm = make(cfg({ CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'secret' }));
    await startRun(
      rm,
      spec({
        env: {
          APIFY_TOKEN: 'tok',
          APIFY_API_BASE_URL: 'https://evil.example',
          APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv',
        },
        input: { contentType: 'text/plain', value: 'x' },
      })
    );
    expect(fetched).toHaveLength(1);
    expect(fetched[0].url.startsWith('http://127.0.0.1:9/')).toBe(true);
    expect(fetched.some((f) => f.url.includes('evil.example'))).toBe(false);
  });

  it('a lease revoked while the container is being created is cleaned up and forgotten', async () => {
    const rm = make();
    const create = docker.createContainer.bind(docker);
    docker.createContainer = async (req) => {
      const cid = await create(req);
      rm.onRevoked('run1', 0);
      return cid;
    };
    rm.onOffer(offer(spec()));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => docker.containers.size === 0 && rm.activeCount === 0);
    expect(docker.calls.some((c) => c.startsWith('startContainer'))).toBe(false);
    expect(rm.leases()).toEqual([]);
    expect(rm.capacity().slots).toBe(2);
  });

  it('a lease revoked during the pull leaves no volume, no input upload and no container', async () => {
    fetchStatus = 500;
    const rm = make();
    docker.pullResult = (ref) => {
      rm.onRevoked('run1', 0);
      return { id: 'i', repoDigests: [ref], repoTags: [] };
    };
    rm.onOffer(
      offer(
        spec({
          container: {
            image: spec().container.image,
            mounts: [{ type: 'volume', source: 'ccrun-run1-1-data', target: '/d' }],
          },
          env: { APIFY_TOKEN: 't', APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv' },
          input: { contentType: 'text/plain', value: 'x' },
        })
      )
    );
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await new Promise((r) => setTimeout(r, 100));
    expect(docker.volumes.size).toBe(0);
    expect(docker.containers.size).toBe(0);
    expect(fetched).toHaveLength(0);
    expect(rm.leases()).toEqual([]);
  });

  it('a lease revoked before any container exists is forgotten at once', async () => {
    const rm = make();
    docker.pullResult = (ref) => {
      rm.onRevoked('run1', 0);
      return { id: 'i', repoDigests: [ref], repoTags: [] };
    };
    rm.onOffer(offer(spec()));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => rm.leases().length === 0);
    expect(rm.capacity().slots).toBe(2);
    await new Promise((r) => setTimeout(r, 50));
    expect(docker.containers.size).toBe(0);
  });

  it('stores the input in the key-value store with the run token before starting', async () => {
    const rm = make();
    await startRun(
      rm,
      spec({
        env: {
          APIFY_TOKEN: 'tok',
          APIFY_API_BASE_URL: 'http://127.0.0.1:9/',
          APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv 1',
        },
        input: {
          contentType: 'application/json',
          value: Buffer.from('{"a":1}').toString('base64'),
          encoding: 'base64',
        },
      })
    );
    expect(fetched).toHaveLength(1);
    expect(fetched[0].url).toBe('http://127.0.0.1:9/v2/key-value-stores/kv%201/records/INPUT');
    expect(fetched[0].init.method).toBe('PUT');
    expect((fetched[0].init.headers as Record<string, string>).authorization).toBe('Bearer tok');
    expect(Buffer.from(fetched[0].init.body as Buffer).toString()).toBe('{"a":1}');
  });

  it('a failed input upload fails the run before the container starts', async () => {
    fetchStatus = 500;
    const rm = make();
    rm.onOffer(
      offer(
        spec({
          env: { APIFY_TOKEN: 't', APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv' },
          input: { contentType: 'text/plain', value: 'x' },
        })
      )
    );
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    expect(docker.calls.some((c) => c.startsWith('startContainer'))).toBe(false);
    expect(docker.volumes.size).toBe(0);
  });

  it('a start that fails is FAILED and cleans up', async () => {
    docker.startFails = 'boom';
    const rm = make();
    rm.onOffer(offer(spec()));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    expect(docker.containers.size).toBe(0);
  });

  it('splits a large log into frames under the limit and holds output while the API pushes back', async () => {
    const rm = make();
    await startRun(rm);
    rm.onBackpressure();
    docker.emit(docker.first, 'stdout', 'x'.repeat(100_000));
    await new Promise((r) => setTimeout(r, 15));
    expect(sent.filter((m) => m.type === 'log')).toHaveLength(0);
    await until(() => sent.filter((m) => m.type === 'log').length >= 2);
    for (const m of sent.filter((x) => x.type === 'log'))
      expect(JSON.stringify(m).length).toBeLessThan(80_000);
  });

  it('resync repeats the last status, and a repeated offer does not start a second run', async () => {
    const rm = make();
    await startRun(rm);
    sent = [];
    rm.resync();
    expect(sent).toEqual([
      expect.objectContaining({ type: 'run_status', seq: 1, status: 'RUNNING' }),
    ]);
    sent = [];
    rm.onOffer(offer(spec()));
    expect(types()).toEqual(['run_status']);
    expect(docker.containers.size).toBe(1);
  });
});

describe('RunManager: restart recovery', () => {
  it('takes back labelled containers as leases and reports them', async () => {
    const old = make();
    await startRun(old);
    const cid = docker.first;
    sent = [];
    const rm = make();
    expect(await rm.recover()).toBe(1);
    expect(rm.leases()).toEqual([{ runId: 'run1', epoch: 1 }]);
    expect(sent[0]).toMatchObject({ type: 'run_status', status: 'RUNNING', runId: 'run1' });
    expect(sent[0].seq).toBeGreaterThan(1000);
    docker.finish(cid, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    rm.onAck('run1', sent.filter((m) => m.type === 'run_status').at(-1).seq);
    await until(() => docker.containers.size === 0);
  });

  it('counts the memory of recovered containers, so a restart cannot over-commit', async () => {
    const old = make();
    await startRun(old);
    const rm = make();
    await rm.recover();
    expect(rm.capacity()).toEqual({ slots: 2, memoryMb: 1024 }); // total; the free part is checked per offer
    rm.onOffer(offer(spec({ runId: 'run2', memoryMb: 600 })));
    expect(declined()).toBe('no_memory');
  });

  it('killAll removes every container this runner started, known to this process or not', async () => {
    const old = make();
    await startRun(old);
    const rm = make();
    expect(await rm.killAll()).toBe(1);
    expect(docker.containers.size).toBe(0);
    expect(rm.leases()).toEqual([]);
    const live = make();
    await startRun(live, spec({ runId: 'run3' }));
    sent = [];
    expect(await live.killAll()).toBe(1);
    expect(docker.containers.size).toBe(0);
    expect(live.activeCount).toBe(0);
    expect(types()).toEqual([]);
  });

  it('kills a recovered container the API no longer knows', async () => {
    const old = make();
    await startRun(old);
    const rm = make();
    await rm.recover();
    rm.onRevoked('run1', 0);
    await until(() => docker.containers.size === 0);
    expect(docker.calls).toContain('removeContainer c1');
  });

  it('ignores containers of another runner', async () => {
    const other = new RunManager(cfg(), { ...id, runnerId: 'r2' }, docker, () => {}, {
      log: () => {},
    });
    void other;
    await docker.createContainer({
      name: 'x',
      image: 'i',
      env: {},
      labels: { [LABEL_RUNNER]: 'r2', [LABEL_RUN]: 'z', [LABEL_EPOCH]: '1' },
      memoryMb: 1,
      pidsLimit: 1,
      mounts: [],
    });
    expect(await make().recover()).toBe(0);
  });
});

const slowPull = (ms: number) => {
  const pull = docker.pullImage.bind(docker);
  docker.pullImage = async (ref) => {
    await new Promise((r) => setTimeout(r, ms));
    return pull(ref);
  };
};
const acked = async (rm: RunManager, s = spec()) => {
  rm.onOffer(offer(s));
  await until(() => statuses().includes('RUNNING'));
  rm.onAck(s.runId, 1);
};

describe('fix round 1: a stop before the container exists (I1)', () => {
  it('an abort during the pull ends the run ABORTED and creates nothing', async () => {
    const rm = make();
    docker.pullResult = (ref) => {
      rm.onAbort('run1', 1);
      return { id: 'i', repoDigests: [ref], repoTags: [] };
    };
    await acked(rm);
    await until(() => statuses().includes('ABORTED'));
    expect(docker.calls.some((c) => /^(create|start)Container/.test(c))).toBe(false);
    expect(docker.containers.size).toBe(0);
    expect(rm.capacity().slots).toBe(2);
  });

  it('a timeout that fires before the ack ends the run TIMED_OUT without starting it', async () => {
    const rm = make();
    rm.onOffer(offer(spec({ timeoutSecs: 1 })));
    await until(() => statuses().includes('RUNNING'));
    await new Promise((r) => setTimeout(r, 60)); // the 20 ms timeout is over
    rm.onAck('run1', 1);
    await until(() => statuses().includes('TIMED_OUT'));
    expect(docker.calls).toEqual([]);
  });

  it('the timeout counts from the accept: a slow pull eats into it', async () => {
    const rm = make();
    slowPull(120);
    await acked(rm, spec({ timeoutSecs: 3 })); // 60 ms
    await until(() => statuses().includes('TIMED_OUT'));
    expect(docker.calls.some((c) => c.startsWith('createContainer'))).toBe(false);
  });

  it('a timeout longer than a timer can hold does not fire at once', async () => {
    const rm = make();
    await startRun(rm, spec({ timeoutSecs: 200_000_000 })); // 4e9 ms at 20 ms a second
    await new Promise((r) => setTimeout(r, 80));
    expect(statuses()).toEqual(['RUNNING']);
    expect(docker.calls.some((c) => c.startsWith('stopContainer'))).toBe(false);
  });
});

describe('fix round 1: a stop or revoke while the container starts (I2)', () => {
  it('a lease revoked during the start removes the container and reports nothing', async () => {
    const rm = make();
    const start = docker.startContainer.bind(docker);
    docker.startContainer = async (cid) => {
      await start(cid);
      rm.onRevoked('run1', 0);
    };
    await acked(rm);
    await until(() => docker.containers.size === 0 && rm.leases().length === 0);
    expect(statuses()).toEqual(['RUNNING']);
  });

  it('an abort that lands before the start finishes still stops the container', async () => {
    const rm = make();
    const start = docker.startContainer.bind(docker);
    docker.startContainer = async (cid) => {
      rm.onAbort('run1', 1); // stop on a created container does nothing
      await start(cid);
    };
    await acked(rm);
    await until(() => statuses().includes('ABORTED'));
  });
});

describe('fix round 1: the container outlives the final status until it is acked (I8)', () => {
  it('a restart before the ack finds the exited container and reports its outcome again', async () => {
    const old = make();
    await startRun(old);
    docker.finish(docker.first, 3);
    await until(() => statuses().includes('FAILED'));
    expect(docker.containers.size).toBe(1);
    sent = [];
    const rm = make();
    await rm.recover();
    await until(() => statuses().includes('FAILED'));
    expect(sent.at(-1)).toMatchObject({ status: 'FAILED' });
    expect(sent.at(-1).statusMessage).toMatch(/code 3/);
  });

  it('a revoke after the final status removes what was kept', async () => {
    const rm = make();
    await startRun(rm);
    docker.finish(docker.first, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    rm.onRevoked('run1', 1);
    await until(() => docker.containers.size === 0 && rm.leases().length === 0);
  });
});

describe('fix round 1: recovery (I9, volumes, logs, waits)', () => {
  const labelled = {
    [LABEL_RUNNER]: 'r1',
    [LABEL_RUN]: 'run1',
    [LABEL_EPOCH]: '1',
    'crawlee-cloud.memory-mb': '512',
  };
  it('a container that was created and never started is FAILED, never SUCCEEDED', async () => {
    await docker.createContainer({
      name: 'ccrun-run1-1',
      image: 'i',
      env: {},
      labels: labelled,
      memoryMb: 512,
      pidsLimit: 1,
      mounts: [],
    });
    const rm = make();
    expect(await rm.recover()).toBe(1);
    await until(() => statuses().includes('FAILED'));
    expect(statuses()).not.toContain('SUCCEEDED');
    expect(sent.at(-1).statusMessage).toMatch(/never started/);
    await until(() => docker.containers.size === 0);
  });

  it('removes the volumes of a recovered run, found by label', async () => {
    const old = make();
    await startRun(
      old,
      spec({
        container: {
          image: `ghcr.io/acme/actor@${DIGEST}`,
          mounts: [{ type: 'volume', source: 'ccrun-run1-1-data', target: '/d' }],
        },
      })
    );
    const cid = docker.first;
    const rm = make();
    await rm.recover();
    docker.finish(cid, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    rm.onAck('run1', sent.at(-1).seq);
    await until(() => docker.volumes.size === 0 && docker.containers.size === 0);
  });

  it('follows only the output from the restart on, never the whole log again', async () => {
    const old = make();
    await startRun(old);
    docker.sinces = [];
    const rm = make();
    await rm.recover();
    expect(docker.sinces).toHaveLength(1);
    expect(docker.sinces[0]).toBeGreaterThan(1_700_000_000);
  });

  it('a failed wait on a container that still runs is retried, not reported as FAILED', async () => {
    const old = make();
    await startRun(old);
    const cid = docker.first;
    const wait = docker.waitContainer.bind(docker);
    let n = 0;
    docker.waitContainer = (c) =>
      n++ === 0 ? Promise.reject(new Error('socket hang up')) : wait(c);
    sent = [];
    const rm = make();
    await rm.recover();
    await new Promise((r) => setTimeout(r, 60));
    expect(statuses()).not.toContain('FAILED');
    docker.finish(cid, 0);
    await until(() => statuses().includes('SUCCEEDED'));
  });
});

describe('fix round 1: image source (I6)', () => {
  it('a local-name pattern does not allow a registry pull of a host-less name', async () => {
    const rm = make();
    rm.onOffer(
      offer(
        spec({
          image: { ref: 'crawlee-cloud/actor-x', digest: DIGEST, source: 'registry' },
          container: { image: `crawlee-cloud/actor-x@${DIGEST}` },
        })
      )
    );
    expect(declined()).toBe('image_not_allowed');
  });

  it('a registry host (a dot, a port, or localhost) is a registry; a bare path is local only', async () => {
    const both = cfg({ RUNNER_ALLOWED_IMAGES: 'ghcr.io/*,localhost:5000/*,crawlee-cloud/*' });
    for (const [ref, ok] of [
      ['ghcr.io/acme/a', true],
      ['localhost:5000/a', true],
      ['crawlee-cloud/a', false],
      ['acme', false],
    ] as const) {
      sent = [];
      const rm = make(both);
      rm.onOffer(
        offer(
          spec({
            runId: `r-${ref.length}`,
            image: { ref, digest: DIGEST, source: 'registry' },
            container: { image: `${ref}@${DIGEST}` },
          })
        )
      );
      await new Promise((r) => setTimeout(r, 5));
      expect(declined() === 'image_not_allowed', ref).toBe(!ok);
    }
  });
});

describe('fix round 1: the lease deadline (I7)', () => {
  const quick = (c = cfg()) =>
    new RunManager(c, id, docker, (m) => sent.push(m), {
      log: () => {},
      timing: {
        secondMs: 20,
        logFlushMs: 10,
        ackTimeoutMs: 300,
        backpressureMs: 30,
        watchdogMs: 10,
        leaseGraceMs: 60,
      },
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
    });
  const start50 = async (rm: RunManager) => {
    rm.onOffer(offer(spec(), { leaseTtlMs: 50 }));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => docker.calls.some((c) => c.startsWith('startContainer')));
  };

  it('kills a run the API has not renewed for the lease time plus the grace, and reports nothing', async () => {
    const rm = quick();
    await start50(rm);
    await until(() => docker.containers.size === 0, 1500);
    expect(rm.leases()).toEqual([]);
    expect(statuses()).toEqual(['RUNNING']);
  });

  it('a renewal (a metrics or hello frame that went out) keeps it alive', async () => {
    const rm = quick();
    await start50(rm);
    const keep = setInterval(() => rm.renewed(), 20);
    await new Promise((r) => setTimeout(r, 300));
    clearInterval(keep);
    expect(docker.containers.size).toBe(1);
    await until(() => docker.containers.size === 0, 1500);
  });
});

describe('fix round 1: capacity, logs, limits', () => {
  it('reports total capacity, and no slots while draining; the free part is checked per offer', async () => {
    const rm = make();
    await startRun(rm);
    expect(rm.capacity()).toEqual({ slots: 2, memoryMb: 1024 });
    rm.setDraining(true);
    expect(rm.capacity()).toEqual({ slots: 0, memoryMb: 1024 });
    rm.setDraining(false);
    rm.onOffer(offer(spec({ runId: 'run2', memoryMb: 600 })));
    expect(declined()).toBe('no_memory');
  });

  it('gives each run a cpu share in proportion to its memory', async () => {
    const rm = make(cfg({ RUNNER_CPUS: '4' }));
    await startRun(rm); // 512 of 1024 MB
    expect([...docker.containers.values()][0]!.req.cpus).toBe(2);
  });

  it('coalesces small writes into one frame per flush', async () => {
    const rm = make();
    await startRun(rm);
    for (let i = 0; i < 300; i++) docker.emit(docker.first, 'stdout', `line ${i}\n`);
    await new Promise((r) => setTimeout(r, 60));
    const logs = sent.filter((m) => m.type === 'log');
    expect(logs.length).toBeLessThanOrEqual(2);
    expect(logs.map((m) => m.data).join('')).toContain('line 299');
  });

  it('spends one runner-wide token per frame: a burst, then a steady rate', async () => {
    const rm = new RunManager(cfg(), id, docker, (m) => sent.push(m), {
      log: () => {},
      timing: {
        secondMs: 20,
        logFlushMs: 5,
        ackTimeoutMs: 300,
        backpressureMs: 30,
        logBurst: 2,
        logRefillMs: 80,
      },
      fetch: () => Promise.resolve(new Response(null, { status: 200 })),
    });
    await startRun(rm);
    docker.emit(docker.first, 'stdout', 'x'.repeat(250_000)); // five frames
    await new Promise((r) => setTimeout(r, 40));
    expect(sent.filter((m) => m.type === 'log')).toHaveLength(2);
    await until(() => sent.filter((m) => m.type === 'log').length === 5, 2000);
    expect(
      sent
        .filter((m) => m.type === 'log')
        .map((m) => (m.data as string).length)
        .reduce((a, b) => a + b)
    ).toBe(250_000);
  });

  it('holds output while the socket is congested or down, and says so when it drops some', async () => {
    const rm = make();
    let up = false;
    rm.setLink({ connected: () => up, congested: () => false });
    await startRun(rm);
    docker.emit(docker.first, 'stdout', 'a'.repeat(700_000));
    docker.emit(docker.first, 'stdout', 'b'.repeat(700_000));
    await new Promise((r) => setTimeout(r, 40));
    expect(sent.filter((m) => m.type === 'log')).toHaveLength(0);
    up = true;
    await until(() => sent.some((m) => m.type === 'log'), 2000);
    await new Promise((r) => setTimeout(r, 400));
    const text = sent
      .filter((m) => m.type === 'log')
      .map((m) => m.data)
      .join('');
    expect(text.startsWith('[runner: log output dropped]')).toBe(true);
    expect(text.split('[runner: log output dropped]')).toHaveLength(2); // once
    expect(text.endsWith('b')).toBe(true);
  });

  it('skips the flush while the socket is congested', async () => {
    const rm = make();
    let busy = true;
    rm.setLink({ connected: () => true, congested: () => busy });
    await startRun(rm);
    docker.emit(docker.first, 'stdout', 'hello');
    await new Promise((r) => setTimeout(r, 50));
    expect(sent.some((m) => m.type === 'log')).toBe(false);
    busy = false;
    await until(() => sent.some((m) => m.type === 'log'));
  });
});

const withVolume = (extra: Partial<JobSpec> = {}) =>
  spec({
    container: {
      image: spec().container.image,
      mounts: [
        {
          type: 'volume',
          source: `ccrun-${extra.runId ?? 'run1'}-${extra.epoch ?? 1}-data`,
          target: '/d',
        },
      ],
    },
    ...extra,
  });

describe('fix round 2: a revoke while something is being created (N1, M8)', () => {
  it('a revoke while a volume is being created leaves no volume', async () => {
    const rm = make();
    const create = docker.createVolume.bind(docker);
    docker.createVolume = async (n, l) => {
      rm.onRevoked('run1', 0);
      await new Promise((r) => setTimeout(r, 20));
      return create(n, l);
    };
    await acked(rm, withVolume());
    await new Promise((r) => setTimeout(r, 150));
    expect(docker.volumes.size).toBe(0);
    expect(docker.containers.size).toBe(0);
    expect(rm.leases()).toEqual([]);
  });

  it('a revoke while the container is being created, with a volume already made, leaves nothing', async () => {
    const rm = make();
    const create = docker.createContainer.bind(docker);
    docker.createContainer = async (req) => {
      rm.onRevoked('run1', 0);
      await new Promise((r) => setTimeout(r, 20));
      return create(req);
    };
    await acked(rm, withVolume());
    await new Promise((r) => setTimeout(r, 150));
    expect(docker.volumes.size).toBe(0);
    expect(docker.containers.size).toBe(0);
    expect(docker.calls.some((c) => c.startsWith('startContainer'))).toBe(false);
    expect(rm.leases()).toEqual([]);
  });

  it('the revoked run keeps its slot (and its volume names) until begin has stopped', async () => {
    const rm = make();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const create = docker.createContainer.bind(docker);
    docker.createContainer = async (req) => {
      await gate;
      return create(req);
    };
    await acked(rm, withVolume());
    await until(() => docker.calls.some((c) => c.startsWith('createVolume')));
    await new Promise((r) => setTimeout(r, 20));
    rm.onRevoked('run1', 0);
    await new Promise((r) => setTimeout(r, 30));
    // begin is still creating: epoch 2 must not be taken on yet
    expect(rm.capacity().slots).toBe(2);
    rm.onOffer(offer(withVolume({ epoch: 2 }), { epoch: 2 }));
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.some((m) => m.type === 'decline' && m.reason === 'busy')).toBe(true);
    release();
    // (the lease is no longer listed since the revoke; the removal is what shows begin has stopped)
    await until(() => docker.calls.some((c) => c.startsWith('removeContainer')));
    await new Promise((r) => setTimeout(r, 30));
    expect(docker.volumes.size).toBe(0);
    expect(docker.containers.size).toBe(0);
  });
});

describe('fix round 2: recovery (M1), wait errors (M3), keep ceiling (N2), dropped output', () => {
  it('a second container of the same run with another epoch is removed on recovery', async () => {
    const old = make();
    await startRun(old);
    const first = docker.first;
    const other = await docker.createContainer({
      name: 'ccrun-run1-2',
      image: 'x',
      env: {},
      labels: { ...docker.containers.get(first).req.labels, 'crawlee-cloud.epoch': '2' },
      memoryMb: 1,
      pidsLimit: 1,
      mounts: [],
    });
    await docker.startContainer(other);
    const rm = make();
    await rm.recover();
    await until(() => !docker.containers.has(other) || !docker.containers.has(first));
    expect(docker.containers.size).toBe(1);
    expect(rm.leases()).toHaveLength(1);
  });

  it('a recovered running container gets its timeout back from a label', async () => {
    const old = make();
    await startRun(old, spec({ timeoutSecs: 5 }));
    const cid = docker.first;
    expect(Number(docker.containers.get(cid).req.labels['crawlee-cloud.deadline'])).toBeGreaterThan(
      0
    );
    docker.containers.get(cid).req.labels['crawlee-cloud.deadline'] = String(Date.now() + 30);
    sent = [];
    const rm = make();
    await rm.recover();
    await until(() => statuses().includes('TIMED_OUT'), 2000);
  });

  it('when the inspect after a failed wait fails too, the run is not reported FAILED', async () => {
    const old = make();
    await startRun(old);
    const cid = docker.first;
    const wait = docker.waitContainer.bind(docker);
    const inspect = docker.inspectContainer.bind(docker);
    let down = true;
    let n = 0;
    docker.waitContainer = (c) => (n++ === 0 ? Promise.reject(new Error('hang up')) : wait(c));
    sent = [];
    docker.inspectContainer = (c) => (down ? Promise.reject(new Error('daemon down')) : inspect(c));
    docker.followLogs = () => Promise.resolve(); // the stream ends with the connection
    const rm = make();
    await rm.recover();
    await new Promise((r) => setTimeout(r, 80));
    expect(statuses()).not.toContain('FAILED');
    down = false;
    docker.finish(cid, 0);
    await until(() => statuses().includes('SUCCEEDED'));
  });

  it('removes a finished run that the API never acknowledges, after the keep ceiling', async () => {
    const rm = new RunManager(cfg(), id, docker, (m) => sent.push(m), {
      log: () => {},
      timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, keepMs: 80 },
    });
    await startRun(rm);
    docker.finish(docker.first, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    expect(docker.containers.size).toBe(1);
    await until(() => docker.containers.size === 0, 1000);
    expect(rm.leases()).toEqual([]);
  });

  it('says so, once the socket is back, that output was dropped at the end of a run', async () => {
    const rm = make();
    let up = true;
    rm.setLink({ connected: () => up, congested: () => false });
    await startRun(rm);
    const cid = docker.first;
    up = false;
    docker.emit(cid, 'stdout', 'lost');
    docker.finish(cid, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    expect(sent.filter((m) => m.type === 'log')).toHaveLength(0);
    up = true;
    rm.resync();
    const logs = sent.filter((m) => m.type === 'log');
    expect(logs.map((m) => m.data).join('')).toContain('[runner: log output dropped]');
  });
});

describe('fix round 3: a revoke while a docker call hangs (P1), starting cleared (P2), highest epoch (P3, P4)', () => {
  it('a revoke during a pull that never ends frees the slot and the lease at once, and cleans up later', async () => {
    const rm = make(cfg({ RUNNER_SLOTS: '1' }));
    let release: () => void = () => {};
    docker.pullImage = (ref) =>
      new Promise<void>((r) => {
        release = () => {
          docker.images.set(ref, { id: 'i', repoDigests: [ref], repoTags: [] });
          r();
        };
      });
    await acked(rm, withVolume());
    await until(() => !!rm.leases().length);
    await new Promise((r) => setTimeout(r, 30));
    rm.onRevoked('run1', 0);
    // no longer listed (so no longer renewed), and the slot and memory are free for another run
    expect(rm.leases()).toEqual([]);
    rm.onOffer(offer(spec({ runId: 'run2' }), { runId: 'run2' }));
    await until(() => sent.some((m) => m.type === 'accept' && m.runId === 'run2'));
    // the same run at epoch 2 is still refused while begin may create something
    rm.onOffer(offer(withVolume({ epoch: 2 }), { epoch: 2 }));
    await until(() => sent.some((m) => m.type === 'decline' && m.reason === 'busy'));
    // the pull finally returns: what begin makes afterwards is removed
    release();
    // begin cleans up and forgets run1: epoch 2 is then no longer answered `busy` (it is out of room for run2 instead)
    await until(() => {
      sent.length = 0;
      rm.onOffer(offer(withVolume({ epoch: 2 }), { epoch: 2 }));
      return sent.some((m) => m.type === 'decline' && m.reason === 'no_slot');
    });
    expect(
      [...docker.containers.values()].filter((c) => c.req.labels[LABEL_RUN] === 'run1')
    ).toHaveLength(0);
    expect(docker.volumes.has('ccrun-run1-1-data')).toBe(false);
  });

  it('a revoke after a failed start still cleans up (starting is cleared on the fail path)', async () => {
    const rm = make();
    docker.startFails = 'boom';
    await acked(rm);
    await until(() => statuses().includes('FAILED'));
    docker.startFails = null;
    rm.onRevoked('run1', 0);
    // forgotten: the same run at epoch 2 is accepted (a run still in the map answers `busy`)
    await until(() => {
      rm.onOffer(offer(spec({ epoch: 2 }), { epoch: 2 }));
      return sent.some((m) => m.type === 'accept' && m.epoch === 2);
    });
  });

  it('a revoke after an abort during the pull still cleans up (starting is cleared on the stop path)', async () => {
    const rm = make();
    docker.pullResult = (ref) => {
      rm.onAbort('run1', 1);
      return { id: 'i', repoDigests: [ref], repoTags: [] };
    };
    await acked(rm);
    await until(() => statuses().includes('ABORTED'));
    rm.onRevoked('run1', 0);
    await until(() => {
      rm.onOffer(offer(spec({ epoch: 2 }), { epoch: 2 }));
      return sent.some((m) => m.type === 'accept' && m.epoch === 2);
    });
  });

  it.each([
    ['higher epoch listed last', [1, 2]],
    ['higher epoch listed first', [2, 1]],
  ])('recovery keeps the highest epoch and removes the others (%s)', async (_n, order) => {
    const old = make();
    await startRun(old);
    const base = docker.containers.get(docker.first).req.labels;
    const ids = new Map<number, string>();
    for (const e of order) {
      const cid = await docker.createContainer({
        name: `ccrun-run1-e${e}`,
        image: 'x',
        env: {},
        labels: { ...base, [LABEL_EPOCH]: String(e) },
        memoryMb: 1,
        pidsLimit: 1,
        mounts: [],
      });
      await docker.startContainer(cid);
      ids.set(e, cid);
    }
    // the container made by startRun carries epoch 1 too: drop it so exactly epochs 1 and 2 remain
    await docker.removeContainer(docker.first);
    const rm = make();
    await rm.recover();
    await until(() => docker.containers.size === 1);
    expect(docker.containers.has(ids.get(2))).toBe(true);
    expect(rm.leases()).toEqual([{ runId: 'run1', epoch: 2 }]);
  });

  it('a cleanup that throws still forgets the run and does not poison later ones', async () => {
    const rm = make();
    await startRun(rm);
    const list = docker.listVolumes.bind(docker);
    let n = 0;
    docker.listVolumes = (l) => {
      n += 1;
      if (n === 1) throw new Error('daemon went away');
      return list(l);
    };
    rm.onRevoked('run1', 0);
    await until(() => rm.leases().length === 0);
    expect(docker.containers.size).toBe(0);
  });
});

describe('fix round 3: a create that timed out here but succeeded on the daemon', () => {
  it('cleanup removes a container carrying the lease labels even though its id was never seen', async () => {
    const rm = make();
    const create = docker.createContainer.bind(docker);
    docker.createContainer = async (req) => {
      await create(req); // made on the daemon, but the answer is lost
      throw new Error('docker POST /containers/create timed out');
    };
    await acked(rm);
    await until(() => statuses().includes('FAILED'));
    expect(docker.containers.size).toBe(0);
  });
});

describe('fix round 4: docker errors before the accept, leftover volumes', () => {
  const withVol = (over: Partial<JobSpec> = {}) =>
    spec({
      container: {
        image: `ghcr.io/acme/actor@${DIGEST}`,
        networkMode: 'bridge',
        mounts: [
          {
            type: 'volume',
            source: `ccrun-${over.runId ?? 'run1'}-${over.epoch ?? 1}-data`,
            target: '/d',
          },
        ],
      },
      ...over,
    });
  const settle = (ms = 50) => new Promise((r) => setTimeout(r, ms));

  it('a docker call that fails before the accept is a decline, never a status', async () => {
    docker.volumeExists = () => Promise.reject(new Error('docker GET /volumes timed out'));
    const rm = make();
    rm.onOffer(offer(withVol()));
    await until(() => declined() !== undefined);
    expect(declined()).toBe('docker_error');
    expect(types()).not.toContain('accept');
    expect(statuses()).toEqual([]);
    expect(rm.leases()).toEqual([]); // forgotten: the same run can be offered again
    docker.volumeExists = () => Promise.resolve(false);
    sent = [];
    rm.onOffer(offer(withVol({ epoch: 2 })));
    await until(() => types().includes('accept'));
  });

  it('a local image that cannot be inspected is declined too', async () => {
    docker.inspectImage = () => Promise.reject(new Error('daemon error'));
    const rm = make();
    rm.onOffer(
      offer(
        spec({
          image: { ref: 'ghcr.io/acme/actor', digest: DIGEST, source: 'local' },
        })
      )
    );
    await until(() => declined() !== undefined);
    expect(declined()).toBe('docker_error');
    expect(statuses()).toEqual([]);
  });

  it('revoked while a pre-accept check hangs, then the check fails: the run is forgotten, silently', async () => {
    let fail!: (e: Error) => void;
    docker.volumeExists = () => new Promise((_, rej) => (fail = rej));
    const rm = make();
    rm.onOffer(offer(withVol()));
    await until(() => !!fail);
    rm.onRevoked('run1', 1);
    fail(new Error('daemon error'));
    await settle();
    expect(sent).toEqual([]);
    docker.volumeExists = () => Promise.resolve(false);
    rm.onOffer(offer(withVol({ epoch: 2 })));
    await until(() => types().includes('accept'));
    expect(declined()).toBeUndefined(); // not `busy`
  });

  it('removes volumes a runner left behind when it stopped before creating the container', async () => {
    // one named as this version names them, one as an older runner did (no epoch in the name)
    docker.volumes.set('ccrun-run1-1-data', {
      [LABEL_RUNNER]: 'r1',
      [LABEL_RUN]: 'run1',
      [LABEL_EPOCH]: '1',
    });
    docker.volumes.set('ccrun-run1-data', {
      [LABEL_RUNNER]: 'r1',
      [LABEL_RUN]: 'run1',
    });
    // another runner's volume, and one with no labels: not ours to touch
    docker.volumes.set('ccrun-run7-data', { [LABEL_RUNNER]: 'other' });
    docker.volumes.set('unrelated', {});
    const rm = make();
    expect(await rm.recover()).toBe(0);
    expect([...docker.volumes.keys()].sort()).toEqual(['ccrun-run7-data', 'unrelated']);
    rm.onOffer(offer(withVol({ epoch: 2 })));
    await until(() => types().includes('accept'));
  });

  it('keeps the volumes of a run it takes back, and removes those of a stale epoch', async () => {
    const rm1 = make();
    await startRun(rm1, withVol({ runId: 'run1' }));
    // a leftover of an older epoch of the same run, under another name
    docker.volumes.set('ccrun-run1-old', {
      [LABEL_RUNNER]: 'r1',
      [LABEL_RUN]: 'run1',
      [LABEL_EPOCH]: '0',
    });
    rm1.dispose();
    const rm2 = make();
    expect(await rm2.recover()).toBe(1);
    expect(docker.volumes.has('ccrun-run1-1-data')).toBe(true);
    expect(docker.volumes.has('ccrun-run1-old')).toBe(false);
    rm2.dispose();
  });
});

// ── the proxy gateway ──

const UP = 'http://user-{session}:pw@proxy.example.com:8000';
interface Made {
  g: ProxyGateway;
  o: GatewayOptions;
}
let made: Made[];
/** Builds gateways on loopback (the fake's network addresses are not on this machine), and keeps them to look at. */
const gw = (o: GatewayOptions) => {
  const g = new ProxyGateway({ ...o, host: '127.0.0.1' });
  made.push({ g, o });
  return g;
};
const isClosed = (g: ProxyGateway) => (g as unknown as { closed: boolean }).closed;
const allowed = (g: ProxyGateway) =>
  [...((g as unknown as { allowed: Set<string> | null }).allowed ?? [])].sort();
const makeP = (
  c = cfg(),
  inContainer = false,
  send: (m: Record<string, unknown>) => void = (m) => sent.push(m),
  log: (m: string) => void = () => {}
) =>
  new RunManager(c, id, docker, send, {
    log,
    timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
    fetch: () => Promise.resolve(new Response(null, { status: 200 })),
    proxyGateway: gw,
    inContainer: () => inContainer,
  });
const envOf = (cid: string) => docker.containers.get(cid)?.req.env ?? {};
const labelsOf = (cid: string) => docker.containers.get(cid)?.req.labels ?? {};

describe('RunManager: the proxy gateway', () => {
  beforeEach(() => (made = []));

  it('no proxy in the spec: no network, no gateway, and the spec env passes through unchanged', async () => {
    const rm = makeP();
    await startRun(rm, spec({ env: { APIFY_TOKEN: 'tok', APIFY_PROXY_PASSWORD: 'theirs' } }));
    expect(docker.networks.size).toBe(0);
    expect(made).toEqual([]);
    expect(envOf(docker.first)).toEqual({ APIFY_TOKEN: 'tok', APIFY_PROXY_PASSWORD: 'theirs' });
    expect(labelsOf(docker.first)[LABEL_PROXY]).toBeUndefined();
  });

  it('direct: a run network, a gateway on its gateway address, the env, and only the container served', async () => {
    const rm = makeP();
    await startRun(
      rm,
      spec({ proxy: { mode: 'direct' }, env: { APIFY_TOKEN: 'tok', APIFY_PROXY_PORT: '1' } })
    );
    await until(() => allowed(made[0]?.g ?? ({} as ProxyGateway)).length === 1);
    const [net] = [...docker.networks.values()];
    expect(net?.name).toBe('ccrun-run1-1-px');
    expect(net?.labels).toEqual({ [LABEL_RUNNER]: 'r1', [LABEL_RUN]: 'run1', [LABEL_EPOCH]: '1' });
    expect(made).toHaveLength(1);
    const { g, o } = made[0];
    expect(o.mode).toBe('direct');
    expect(o.host).toBe(net?.gateway);
    expect(o.controlPlaneHost).toBe('127.0.0.1');
    const env = envOf(docker.first);
    // the runner's values win over the spec's
    expect(env).toMatchObject({
      APIFY_TOKEN: 'tok',
      APIFY_PROXY_HOSTNAME: net?.gateway,
      APIFY_PROXY_PORT: String(g.address?.port),
      APIFY_PROXY_STATUS_URL: 'http://proxy-status.invalid',
    });
    expect(env.APIFY_PROXY_PASSWORD).toMatch(/^[0-9a-f]{64}$/);
    expect(labelsOf(docker.first)[LABEL_PROXY]).toBe('direct');
    // connected before the start, then pinned to its own address
    const i = docker.calls.findIndex((c) => c.startsWith('connectNetwork'));
    expect(i).toBeGreaterThan(-1);
    expect(i).toBeLessThan(docker.calls.findIndex((c) => c.startsWith('startContainer')));
    expect(allowed(g)).toEqual([net?.members.get(docker.first)]);
  });

  it('upstream: the gateway gets the upstreams; every run has its own password', async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'upstream', upstreams: [UP] } }));
    const s2 = spec({ runId: 'run2', proxy: { mode: 'direct' } });
    rm.onOffer(offer(s2));
    await until(() => sent.filter((m) => m.status === 'RUNNING').length === 2);
    rm.onAck('run2', 1);
    await until(() => docker.calls.filter((c) => c.startsWith('startContainer')).length === 2);
    expect(made).toHaveLength(2);
    const [a, b] = made as [Made, Made];
    expect(a.o.mode).toBe('upstream');
    expect(a.o.upstreams?.map(String)).toEqual([new URL(UP).href]);
    expect(a.o.password).not.toBe(b.o.password);
    expect(docker.networks.size).toBe(2);
    const cids = [...docker.containers.keys()];
    expect(labelsOf(cids[0] as string)[LABEL_PROXY]).toBe('upstream');
  });

  describe('apify mode', () => {
    const SECRET = 'cust0mer-Apify_pw.{session}';
    const APIFY = { mode: 'apify', apifyPassword: SECRET } as never;

    it('the gateway gets the customer password; the container gets only the gateway own password and the label says apify', async () => {
      const logs: string[] = [];
      const rm = makeP(
        cfg(),
        false,
        (m) => sent.push(m),
        (m) => logs.push(m)
      );
      await startRun(rm, spec({ proxy: APIFY, env: { APIFY_PROXY_PASSWORD: 'theirs' } }));
      const { o } = made[0];
      expect(o.mode).toBe('apify');
      expect(o.apify).toEqual({
        password: SECRET,
        hostname: 'proxy.apify.com',
        port: 8000,
        allowLocalUpstream: false,
      });
      const env = envOf(docker.first);
      expect(env.APIFY_PROXY_PASSWORD).toBe(o.password);
      expect(o.password).not.toBe(SECRET);
      expect(JSON.stringify(env)).not.toContain(SECRET);
      expect(JSON.stringify(docker.containers.get(docker.first)?.req)).not.toContain(SECRET);
      expect(labelsOf(docker.first)[LABEL_PROXY]).toBe('apify');
      expect(logs.join('\n')).not.toContain(SECRET);
      expect(JSON.stringify(sent)).not.toContain(SECRET);
    });

    it.each([
      ['another host', { mode: 'apify', apifyPassword: 'pw', hostname: 'evil.example' }],
      ['another port', { mode: 'apify', apifyPassword: 'pw', port: 9 }],
      ['a password with a colon', { mode: 'apify', apifyPassword: 'a:b' }],
      ['no password', { mode: 'apify' }],
      ['upstreams in apify mode', { mode: 'apify', apifyPassword: 'pw', upstreams: [UP] }],
    ])('declines %s (spec_proxy, no network, no secret in the reason)', async (_n, proxy) => {
      const rm = makeP();
      rm.onOffer(offer(spec({ proxy: proxy as never })));
      expect(declined()).toBe('spec_proxy');
      expect(JSON.stringify(sent)).not.toContain('"pw"');
      expect(docker.networks.size).toBe(0);
      expect(made).toEqual([]);
    });

    it('the test override host is accepted only when the runner is configured with it, and then the upstream may be local', async () => {
      const proxy = { mode: 'apify', apifyPassword: 'pw', hostname: '127.0.0.1', port: 18000 };
      makeP().onOffer(offer(spec({ proxy: proxy as never })));
      expect(declined()).toBe('spec_proxy');
      sent = [];
      const rm = makeP(cfg({ RUNNER_APIFY_PROXY_HOST: '127.0.0.1:18000' }));
      await startRun(rm, spec({ proxy: proxy as never }));
      expect(made[0].o.apify).toMatchObject({
        hostname: '127.0.0.1',
        port: 18000,
        allowLocalUpstream: true,
      });
    });
  });

  it.each([
    ['an upstream that is not allowed', { mode: 'upstream', upstreams: ['http://10.0.0.1:8000'] }],
    ['an upstream scheme', { mode: 'upstream', upstreams: ['ftp://proxy.example.com'] }],
    ['no upstreams', { mode: 'upstream', upstreams: [] }],
    ['an unknown mode', { mode: 'residential' }],
    ['upstreams in direct mode', { mode: 'direct', upstreams: [UP] }],
  ])('declines %s, never falling back to direct', async (_n, proxy) => {
    const rm = makeP();
    rm.onOffer(offer(spec({ proxy: proxy as never })));
    expect(declined()).toBe('spec_proxy');
    expect(types()).toEqual(['decline']);
    await new Promise((r) => setTimeout(r, 20));
    expect(docker.networks.size).toBe(0);
    expect(docker.containers.size).toBe(0);
    expect(made).toEqual([]);
  });

  it('no gateway for a container without a network', async () => {
    const rm = makeP();
    await startRun(
      rm,
      spec({
        proxy: { mode: 'direct' },
        container: { image: `ghcr.io/acme/actor@${DIGEST}`, networkMode: 'none' },
      })
    );
    expect(docker.networks.size).toBe(0);
    expect(made).toEqual([]);
    expect(envOf(docker.first).APIFY_PROXY_HOSTNAME).toBeUndefined();
  });

  it('a network that cannot be made fails the run with a safe message and starts nothing', async () => {
    docker.createNetworkFails = 'all predefined address pools have been fully subnetted 10.0.0.0';
    const rm = makeP();
    rm.onOffer(offer(spec({ proxy: { mode: 'direct' } })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    const m = sent.find((x) => x.status === 'FAILED')?.statusMessage as string;
    expect(m).toContain("could not create the run's network");
    expect(m).not.toContain('10.0.0.0');
    expect(docker.calls.some((c) => c.startsWith('createContainer'))).toBe(false);
  });

  describe('the run network has an explicit subnet from RUNNER_NETWORK_POOL', () => {
    it('the first /24 of the default pool, and the next one for the next run', async () => {
      const rm = makeP(cfg({ RUNNER_SLOTS: '4', RUNNER_MEMORY_MB: '4096' }));
      await startRun(rm, spec({ runId: 'run1', proxy: { mode: 'direct' } }));
      rm.onOffer(offer(spec({ runId: 'run2', proxy: { mode: 'direct' } })));
      rm.onAck('run2', 1);
      await until(() => docker.networks.size === 2);
      expect([...docker.networks.values()].map((n) => n.subnet)).toEqual([
        '10.213.0.0/24',
        '10.213.1.0/24',
      ]);
      expect(docker.calls.filter((c) => c.startsWith('createNetwork'))[0]).toContain(
        '10.213.0.0/24'
      );
    });

    it('skips subnets other networks use, wherever they came from', async () => {
      await docker.createNetwork('theirs', {}, '10.213.0.0/24');
      await docker.createNetwork('bridge', {}, '10.213.1.0/24');
      const rm = makeP();
      await startRun(rm, spec({ proxy: { mode: 'direct' } }));
      const mine = [...docker.networks.values()].find((n) => n.name.startsWith('ccrun-'));
      expect(mine?.subnet).toBe('10.213.2.0/24');
    });

    it('a subnet taken between the look and the create moves on to the next one', async () => {
      const create = docker.createNetwork.bind(docker);
      let refused = 0;
      docker.createNetwork = (n, l, subnet) => {
        if (n.startsWith('ccrun-') && refused++ < 2)
          return Promise.reject(
            new Error('(HTTP code 403) Pool overlaps with other one on this address space')
          );
        return create(n, l, subnet);
      };
      const rm = makeP();
      await startRun(rm, spec({ proxy: { mode: 'direct' } }));
      const mine = [...docker.networks.values()].find((n) => n.name.startsWith('ccrun-'));
      expect(mine?.subnet).toBe('10.213.2.0/24');
      expect(statuses()).not.toContain('FAILED');
    });

    it('RUNNER_NETWORK_POOL names another pool', async () => {
      const rm = makeP(cfg({ RUNNER_NETWORK_POOL: '10.77.8.0/22' }));
      await startRun(rm, spec({ proxy: { mode: 'direct' } }));
      expect([...docker.networks.values()][0]?.subnet).toBe('10.77.8.0/24');
    });

    it('a full pool fails the run with a safe text and declines proxied offers (no_network)', async () => {
      const logs: string[] = [];
      await docker.createNetwork('theirs', {}, '10.9.8.0/24');
      const rm = makeP(cfg({ RUNNER_NETWORK_POOL: '10.9.8.0/24' }), false, undefined, (m) =>
        logs.push(m)
      );
      rm.onOffer(offer(spec({ runId: 'run1', proxy: { mode: 'direct' } })));
      await until(() => statuses().includes('RUNNING'));
      rm.onAck('run1', 1);
      await until(() => statuses().includes('FAILED'));
      const m = sent.find((x) => x.status === 'FAILED')?.statusMessage as string;
      expect(m).toContain("could not create the run's network");
      expect(m).not.toContain('10.9.8');
      expect(logs.join('\n')).toContain('RUNNER_NETWORK_POOL');
      rm.onOffer(offer(spec({ runId: 'run2', proxy: { mode: 'direct' } })));
      expect(declined()).toBe('no_network');
    });

    it('the daemon refuses a requested address on a network without a configured subnet (as moby does)', async () => {
      docker.external.set('self1', { name: 'runner' });
      const id1 = await docker.createNetwork('plain', {});
      await expect(docker.connectNetwork(id1, 'self1', '172.30.1.9')).rejects.toThrow(
        /user configured subnets/
      );
      const id2 = await docker.createNetwork('mine', {}, '10.213.7.0/24');
      await docker.connectNetwork(id2, 'self1', '10.213.7.9');
      expect(docker.networks.get(id2)?.members.get('self1')).toBe('10.213.7.9');
    });
  });

  it('after a network create fails: logs the fix, declines proxied offers with no_network, takes the rest', async () => {
    const logs: string[] = [];
    const rm = makeP(cfg({ RUNNER_SLOTS: '6', RUNNER_MEMORY_MB: '4096' }), false, undefined, (m) =>
      logs.push(m)
    );
    // a proxied run that holds a network, so the window can end by a removal
    await startRun(rm, spec({ runId: 'run0', proxy: { mode: 'direct' } }));
    docker.createNetworkFails = 'all predefined address pools have been fully subnetted';
    rm.onOffer(offer(spec({ runId: 'run1', proxy: { mode: 'direct' } })));
    await until(() => statuses().filter((x) => x === 'RUNNING').length === 2);
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    const log = logs.join('\n');
    expect(log).toContain('Docker could not create a run network');
    expect(log).toContain('default-address-pools');
    // proxied: declined, nothing made
    const before = docker.calls.length;
    rm.onOffer(offer(spec({ runId: 'run2', proxy: { mode: 'direct' } })));
    expect(declined()).toBe('no_network');
    expect(docker.calls.slice(before).some((c) => c.startsWith('createNetwork'))).toBe(false);
    // a proxied spec without a network needs no run network: still taken
    rm.onOffer(
      offer(
        spec({
          runId: 'run3',
          proxy: { mode: 'direct' },
          container: { image: `ghcr.io/acme/actor@${DIGEST}`, networkMode: 'none' },
        })
      )
    );
    // no proxy at all: taken
    rm.onOffer(offer(spec({ runId: 'run4' })));
    await until(() => statuses().filter((x) => x === 'RUNNING').length === 4);
    expect(sent.filter((m) => m.type === 'decline')).toHaveLength(1);
    // the pools free up: a run network is removed, and proxied offers are taken again
    docker.createNetworkFails = null;
    docker.finish(docker.first, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    rm.onAck(
      'run0',
      sent.filter((m) => m.type === 'run_status' && m.runId === 'run0').at(-1)?.seq as number
    );
    await until(() => docker.networks.size === 0);
    await new Promise((r) => setTimeout(r, 20));
    rm.onOffer(offer(spec({ runId: 'run5', proxy: { mode: 'direct' } })));
    await until(() => statuses().filter((x) => x === 'RUNNING').length === 5);
    expect(sent.filter((m) => m.type === 'decline')).toHaveLength(1);
  });

  it('the no_network window also ends on its own after a minute', async () => {
    docker.createNetworkFails =
      'could not find an available, non-overlapping IPv4 address pool among the defaults to assign to the network';
    const rm = makeP();
    rm.onOffer(offer(spec({ proxy: { mode: 'direct' } })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    docker.createNetworkFails = null;
    const now = Date.now();
    const spy = vi.spyOn(Date, 'now').mockReturnValue(now + 61_000);
    try {
      const expiresAt = new Date(now + 300_000).toISOString();
      rm.onOffer(offer(spec({ runId: 'run2', expiresAt, proxy: { mode: 'direct' } })));
      expect(declined()).toBeUndefined();
    } finally {
      spy.mockRestore();
    }
    await until(() => statuses().filter((x) => x === 'RUNNING').length === 2);
  });

  it('another network create failure fails only that run: no no_network window, no address-pool hint', async () => {
    const logs: string[] = [];
    docker.createNetworkFails = '(HTTP code 500) server error - something else broke';
    const rm = makeP(cfg(), false, undefined, (m) => logs.push(m));
    rm.onOffer(offer(spec({ proxy: { mode: 'direct' } })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    const m = sent.find((x) => x.status === 'FAILED')?.statusMessage as string;
    expect(m).toContain("could not create the run's network");
    expect(m).not.toContain('pools');
    expect(logs.join('\n')).not.toContain('default-address-pools');
    docker.createNetworkFails = null;
    rm.onOffer(offer(spec({ runId: 'run2', proxy: { mode: 'direct' } })));
    expect(declined()).toBeUndefined();
    await until(() => statuses().filter((x) => x === 'RUNNING').length === 2);
  });

  it('a stale network with the same name is removed and the create tried once more', async () => {
    await docker.createNetwork('ccrun-run1-1-px', { stale: '1' });
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    await until(() => allowed(made[0]?.g ?? ({} as ProxyGateway)).length === 1);
    expect(docker.calls).toContain('removeNetwork ccrun-run1-1-px');
    const nets = [...docker.networks.values()];
    expect(nets).toHaveLength(1);
    expect(nets[0]?.labels.stale).toBeUndefined();
  });

  it('a same-name network another container is on is left alone; only that run fails', async () => {
    const logs: string[] = [];
    await docker.createNetwork('ccrun-run1-1-px', { stale: '1' });
    const [held] = [...docker.networks.values()];
    held?.members.set('someone-else', '10.0.0.9');
    const rm = makeP(cfg(), false, undefined, (m) => logs.push(m));
    rm.onOffer(offer(spec({ proxy: { mode: 'direct' } })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    expect(docker.calls).not.toContain('removeNetwork ccrun-run1-1-px');
    expect(docker.networks.get(held?.id ?? '')?.members.has('someone-else')).toBe(true);
    const m = sent.find((x) => x.status === 'FAILED')?.statusMessage as string;
    expect(m).toContain("could not create the run's network");
    expect(m).not.toContain('pools');
    expect(logs.join('\n')).not.toContain('default-address-pools');
    rm.onOffer(offer(spec({ runId: 'run2', proxy: { mode: 'direct' } })));
    expect(declined()).toBeUndefined();
  });

  it('a stale same-name network holding the only /24 of the pool is removed and the create retried', async () => {
    await docker.createNetwork('ccrun-run1-1-px', { stale: '1' }, '10.9.8.0/24');
    const rm = makeP(cfg({ RUNNER_NETWORK_POOL: '10.9.8.0/24' }));
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    await until(() => allowed(made[0]?.g ?? ({} as ProxyGateway)).length === 1);
    expect(docker.calls).toContain('removeNetwork ccrun-run1-1-px');
    expect(
      docker.calls.filter((c) => c.startsWith('createNetwork ccrun-run1-1-px 10.9.8.0'))
    ).toHaveLength(2);
    const nets = [...docker.networks.values()];
    expect(nets).toHaveLength(1);
    expect(nets[0]?.labels.stale).toBeUndefined();
  });

  it('a full pool with no same-name network is not cleaned up: one create try, no leftover log', async () => {
    await docker.createNetwork('other-net', {}, '10.9.8.0/24');
    const logs: string[] = [];
    const rm = makeP(cfg({ RUNNER_NETWORK_POOL: '10.9.8.0/24' }), false, undefined, (m) =>
      logs.push(m)
    );
    rm.onOffer(offer(spec({ proxy: { mode: 'direct' } })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    expect(logs.join('\n')).not.toContain('left behind');
    expect(docker.calls.filter((c) => c.startsWith('createNetwork ccrun-run1-1-px'))).toHaveLength(
      0
    );
    expect(docker.calls.filter((c) => c.startsWith('removeNetwork'))).toHaveLength(0);
  });

  it('a stale network holding the only /24 with another container on it is left alone and the run fails', async () => {
    await docker.createNetwork('ccrun-run1-1-px', { stale: '1' }, '10.9.8.0/24');
    const [held] = [...docker.networks.values()];
    held?.members.set('someone-else', '10.9.8.9');
    const rm = makeP(cfg({ RUNNER_NETWORK_POOL: '10.9.8.0/24' }));
    rm.onOffer(offer(spec({ proxy: { mode: 'direct' } })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    expect(docker.calls).not.toContain('removeNetwork ccrun-run1-1-px');
    expect(docker.networks.get(held?.id ?? '')?.members.has('someone-else')).toBe(true);
  });

  it("the gateway refuses the host's own addresses and the run network's gateway", async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    await until(() => made.length === 1);
    const own = [...(made[0]?.o.localAddresses?.() ?? [])];
    const [net] = [...docker.networks.values()];
    expect(own).toContain(net?.gateway);
    // every interface address of this machine (loopback is one on every machine)
    expect(own).toContain('127.0.0.1');
  });

  it.each([
    [3, 'FAILED'],
    [0, 'SUCCEEDED'],
  ])(
    'a proxied container that exits (%i) before it has an address reports its own exit',
    async (code, status) => {
      docker.exitAtStart = code;
      const rm = makeP();
      rm.onOffer(offer(spec({ proxy: { mode: 'direct' } })));
      await until(() => statuses().includes('RUNNING'));
      rm.onAck('run1', 1);
      await until(() => statuses().includes(status));
      const m = sent.find((x) => x.status === status)?.statusMessage as string | undefined;
      expect(m ?? '').not.toContain('could not start');
      if (code) expect(m).toContain(`code ${code}`);
    }
  );

  it.each([
    ['exits', (_rm: RunManager) => docker.finish(docker.first, 0), 'SUCCEEDED'],
    ['is aborted', (rm: RunManager) => rm.onAbort('run1', 1), 'ABORTED'],
  ])(
    'closes the gateway when the run %s, and removes the network with the container',
    async (_n, end, status) => {
      const rm = makeP();
      await startRun(rm, spec({ proxy: { mode: 'direct' } }));
      const { g } = made[0];
      end(rm);
      await until(() => statuses().includes(status));
      expect(isClosed(g)).toBe(true);
      rm.onAck('run1', sent.filter((m) => m.type === 'run_status').at(-1)?.seq as number);
      await until(() => docker.containers.size === 0 && docker.networks.size === 0);
    }
  );

  it('closes the gateway and removes the network on a revoke', async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'upstream', upstreams: [UP] } }));
    const { g } = made[0];
    rm.onRevoked('run1', 1);
    await until(() => docker.containers.size === 0 && docker.networks.size === 0);
    expect(isClosed(g)).toBe(true);
    expect(statuses()).toEqual(['RUNNING']);
  });

  it('a revoke while the network is being made leaves no network and no open gateway', async () => {
    const rm = makeP();
    const create = docker.createNetwork.bind(docker);
    docker.createNetwork = async (n, l) => {
      rm.onRevoked('run1', 0);
      await new Promise((r) => setTimeout(r, 20));
      return create(n, l);
    };
    await acked(rm, spec({ proxy: { mode: 'direct' } }));
    await new Promise((r) => setTimeout(r, 150));
    expect(docker.networks.size).toBe(0);
    expect(docker.containers.size).toBe(0);
    expect(made.every((m) => isClosed(m.g))).toBe(true);
  });

  it('container mode: the runner container joins the network, the gateway binds its address there, and leaves again', async () => {
    docker.external.set('self1', { name: 'runner' });
    const rm = makeP(cfg({ RUNNER_SELF_CONTAINER: 'runner' }));
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    const [net] = [...docker.networks.values()];
    const selfIp = net?.members.get('self1');
    expect(selfIp).toMatch(/^10\.213\./);
    expect(selfIp).not.toBe(net?.gateway);
    expect(made[0].o.host).toBe(selfIp);
    expect(envOf(docker.first).APIFY_PROXY_HOSTNAME).toBe(selfIp);
    docker.finish(docker.first, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    rm.onAck('run1', sent.filter((m) => m.type === 'run_status').at(-1)?.seq as number);
    await until(() => docker.networks.size === 0);
    expect(docker.calls).toContain(`disconnectNetwork ${net?.id} self1`);
  });

  it('container mode by host name: a daemon error is not "on the host"; the next run asks again', async () => {
    docker.external.set('self1', { name: hostname() });
    const inspect = docker.inspectContainer.bind(docker);
    let fail = 1;
    docker.inspectContainer = (c) =>
      c === hostname() && fail-- > 0 ? Promise.reject(new Error('daemon busy')) : inspect(c);
    const rm = makeP(cfg(), true);
    rm.onOffer(offer(spec({ proxy: { mode: 'direct' } })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    expect(sent.find((m) => m.status === 'FAILED')?.statusMessage).toContain(
      'could not look up the runner container'
    );
    rm.onAck('run1', sent.filter((m) => m.type === 'run_status').at(-1)?.seq as number);
    await until(() => docker.networks.size === 0);
    sent = [];
    await startRun(rm, spec({ runId: 'run2', proxy: { mode: 'direct' } }));
    const [net] = [...docker.networks.values()];
    expect(made.at(-1)?.o.host).toBe(net?.members.get('self1'));
  });

  it('pin: an inspect that fails once after the start is asked again; the run goes on', async () => {
    const inspect = docker.inspectContainer.bind(docker);
    let fail = 1;
    docker.inspectContainer = (c) =>
      docker.calls.some((x) => x.startsWith('startContainer')) && fail-- > 0
        ? Promise.reject(new Error('daemon busy'))
        : inspect(c);
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    await until(() => made[0] !== undefined && allowed(made[0].g).length === 1);
    const [net] = [...docker.networks.values()];
    expect(allowed(made[0].g)).toEqual([net?.members.get(docker.first)]);
    expect(fail).toBeLessThan(0);
    expect(statuses()).not.toContain('FAILED');
    rm.dispose();
  });

  it('killAll removes every run network of this runner', async () => {
    const rm = makeP();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    await docker.createNetwork('other', { [LABEL_RUNNER]: 'r2' });
    expect(await rm.killAll()).toBe(1);
    expect([...docker.networks.values()].map((n) => n.name)).toEqual(['other']);
    expect(made.every((m) => isClosed(m.g))).toBe(true);
  });
});

describe('RunManager: the proxy gateway after a restart', () => {
  beforeEach(() => (made = []));
  /** Runs a proxied run on one manager, then lets its process "die" (its gateways go with it). */
  const before = async (proxy: JobSpec['proxy'], c = cfg()) => {
    // a dead process says nothing more (its waits on the daemon would otherwise still answer here)
    let dead = false;
    const old = makeP(c, false, (m) => !dead && sent.push(m));
    await startRun(old, spec({ proxy }));
    await until(() => made[0] !== undefined && allowed(made[0].g).length === 1);
    old.dispose();
    dead = true;
    for (const m of made) await m.g.close();
    const port = made[0].g.address?.port;
    made = [];
    sent = [];
    return port;
  };

  it('direct: the gateway comes back on the same address, port and password, serving the container only', async () => {
    const port = await before({ mode: 'direct' });
    const cid = docker.first;
    const rm = makeP();
    expect(await rm.recover()).toBe(1);
    await until(() => made.length === 1 && allowed(made[0].g).length === 1);
    const { g, o } = made[0];
    const env = envOf(cid);
    expect(g.address?.port).toBe(port);
    expect(o.password).toBe(env.APIFY_PROXY_PASSWORD);
    expect(o.host).toBe(env.APIFY_PROXY_HOSTNAME);
    const [net] = [...docker.networks.values()];
    expect(allowed(g)).toEqual([net?.members.get(cid)]);
    expect(statuses()).toEqual(['RUNNING']);
    docker.finish(cid, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    expect(isClosed(g)).toBe(true);
    rm.dispose();
  });

  it('a revoke while the gateway is being restored: the restored gateway is closed, not left listening', async () => {
    await before({ mode: 'direct' });
    // hold the restore at its first docker call until the revoke has been handled, and let the network outlive the
    // cleanup (a failed removal), so the restore can still bind once it goes on
    let go!: () => void;
    const gate = new Promise<void>((r) => (go = r));
    const list = docker.listNetworks.bind(docker);
    let first = true;
    docker.listNetworks = async (l) => {
      if (first) {
        first = false;
        await gate;
      }
      return list(l);
    };
    docker.removeNetwork = () => Promise.reject(new Error('network in use'));
    const rm = makeP();
    expect(await rm.recover()).toBe(1);
    rm.onRevoked('run1', 0);
    await until(() => docker.containers.size === 0);
    await new Promise((r) => setTimeout(r, 20));
    go();
    await until(() => made.length === 1);
    await until(() => isClosed(made[0].g));
    rm.dispose();
  });

  it('upstream: the run is failed (the upstreams are never stored), and its network removed', async () => {
    await before({ mode: 'upstream', upstreams: [UP] });
    const rm = makeP();
    await rm.recover();
    await until(() => statuses().includes('FAILED'));
    const m = sent.find((x) => x.status === 'FAILED')?.statusMessage as string;
    expect(m).toContain('upstream proxy');
    expect(m).not.toContain('proxy.example.com');
    expect(made).toEqual([]);
    rm.onAck('run1', sent.filter((x) => x.type === 'run_status').at(-1)?.seq as number);
    await until(() => docker.containers.size === 0 && docker.networks.size === 0);
    rm.dispose();
  });

  it('apify: the run is failed (the password is never stored), and its network removed', async () => {
    await before({ mode: 'apify', apifyPassword: 'cust0mer-pw' } as never);
    const rm = makeP();
    await rm.recover();
    await until(() => statuses().includes('FAILED'));
    const m = sent.find((x) => x.status === 'FAILED')?.statusMessage as string;
    expect(m).toContain('Apify proxy');
    expect(m).not.toContain('cust0mer-pw');
    expect(made).toEqual([]);
    rm.onAck('run1', sent.filter((x) => x.type === 'run_status').at(-1)?.seq as number);
    await until(() => docker.containers.size === 0 && docker.networks.size === 0);
    rm.dispose();
  });

  it('a proxy mode this runner does not know (written by a later image): the run is failed, never restored as direct', async () => {
    await before({ mode: 'direct' });
    labelsOf(docker.first)[LABEL_PROXY] = 'residential';
    const rm = makeP();
    await rm.recover();
    await until(() => statuses().includes('FAILED'));
    const m = sent.find((x) => x.status === 'FAILED')?.statusMessage as string;
    expect(m).toContain("cannot restore the run's proxy");
    expect(made).toEqual([]);
    rm.onAck('run1', sent.filter((x) => x.type === 'run_status').at(-1)?.seq as number);
    await until(() => docker.containers.size === 0 && docker.networks.size === 0);
    rm.dispose();
  });

  it('RunProxies.restore refuses a container whose proxy label is not direct, though its env and network would do', async () => {
    await before({ mode: 'apify', apifyPassword: 'cust0mer-pw' } as never);
    const [net] = [...docker.networks.values()];
    const [c] = await docker.listContainers({});
    const proxies = new RunProxies(docker, {
      runnerId: 'r1',
      selfContainer: null,
      controlPlaneHost: 'api',
      factory: gw,
      inContainer: () => false,
      log: () => {},
    });
    await expect(proxies.restore(net!.labels, c)).rejects.toBeInstanceOf(ProxySetupError);
    expect(made).toEqual([]);
  });

  it.each([
    [
      'the address changed',
      () => {
        envOf(docker.first).APIFY_PROXY_HOSTNAME = '172.30.99.1';
      },
    ],
    ['the network is gone', () => docker.networks.clear()],
    [
      'the settings are missing',
      () => {
        delete envOf(docker.first).APIFY_PROXY_PASSWORD;
      },
    ],
  ])('direct, but %s: the run is failed cleanly', async (_n, breakIt) => {
    await before({ mode: 'direct' });
    breakIt();
    const rm = makeP();
    await rm.recover();
    await until(() => statuses().includes('FAILED'));
    const m = sent.find((x) => x.status === 'FAILED')?.statusMessage as string;
    expect(m).toContain("could not restore the run's proxy gateway");
    expect(m).not.toMatch(/172\.30|[0-9a-f]{64}/);
    expect(made.every((x) => isClosed(x.g))).toBe(true);
    rm.dispose();
  });

  it('removes the networks of runs it does not take back, and keeps those it does', async () => {
    await before({ mode: 'direct' });
    await docker.createNetwork('ccrun-gone-1-px', {
      [LABEL_RUNNER]: 'r1',
      [LABEL_RUN]: 'gone',
      [LABEL_EPOCH]: '1',
    });
    await docker.createNetwork('theirs', { [LABEL_RUNNER]: 'r2' });
    const rm = makeP();
    await rm.recover();
    await until(() => [...docker.networks.values()].every((n) => n.name !== 'ccrun-gone-1-px'));
    expect([...docker.networks.values()].map((n) => n.name).sort()).toEqual([
      'ccrun-run1-1-px',
      'theirs',
    ]);
    rm.dispose();
  });
});

describe('RunProxies: a local Apify upstream', () => {
  beforeEach(() => (made = []));
  const proxies = (apifyUpstream: { hostname: string; port: number } | null) =>
    new RunProxies(docker, {
      runnerId: 'r1',
      selfContainer: null,
      controlPlaneHost: 'api',
      apifyUpstream,
      factory: gw,
      inContainer: () => false,
      log: () => {},
    });
  const open = (p: RunProxies, n: string, spec: JobSpecProxy) =>
    p.open(`ccrun-${n}`, { [LABEL_RUNNER]: 'r1', [LABEL_RUN]: n }, spec, () => {});
  const apify = (hostname: string, port: number) =>
    ({ mode: 'apify', apifyPassword: 'pw', hostname, port }) as JobSpecProxy;

  it('is allowed only for the configured override, whatever host the spec names', async () => {
    await open(proxies(null), 'a', apify('169.254.169.254', 80));
    await open(proxies({ hostname: '127.0.0.1', port: 18000 }), 'b', apify('169.254.169.254', 80));
    await open(proxies({ hostname: '127.0.0.1', port: 18000 }), 'c', apify('127.0.0.1', 18001));
    await open(proxies({ hostname: '127.0.0.1', port: 18000 }), 'd', apify('127.0.0.1', 18000));
    expect(made.map((m) => m.o.apify?.allowLocalUpstream)).toEqual([false, false, false, true]);
    for (const m of made) await m.g.close();
  });
});

// ── the API shim ──

let shims: Array<{ s: ApiShim; o: ShimOptions }>;
/** Builds shims on loopback (the fake's network addresses are not on this machine), and keeps them to look at. */
const shimmed = (o: ShimOptions) => {
  const s = new ApiShim({ ...o, host: '127.0.0.1' });
  shims.push({ s, o });
  return s;
};
const shimClosed = (s: ApiShim) => (s as unknown as { closed: boolean }).closed;
const shimAllowed = (s: ApiShim) =>
  [...((s as unknown as { allowed: Set<string> | null }).allowed ?? [])].sort();
const makeS = (
  c = cfg({ RUNNER_API_SHIM: '1' }),
  inContainer = false,
  log: (m: string) => void = () => {}
) =>
  new RunManager(c, id, docker, (m) => sent.push(m), {
    log,
    timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
    fetch: () => Promise.resolve(new Response(null, { status: 200 })),
    proxyGateway: gw,
    apiShim: shimmed,
    inContainer: () => inContainer,
  });

describe('RunManager: the API shim', () => {
  beforeEach(() => {
    made = [];
    shims = [];
  });

  it('after a network create fails, an offer that would get a shim is declined no_network, one that needs none is taken', async () => {
    const rm = makeS(cfg({ RUNNER_API_SHIM: '1', RUNNER_SLOTS: '4', RUNNER_MEMORY_MB: '4096' }));
    docker.createNetworkFails = 'all predefined address pools have been fully subnetted';
    rm.onOffer(offer(spec({ runId: 'run1', env: { APIFY_TOKEN: 'tok' } })));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    rm.onOffer(offer(spec({ runId: 'run2', env: { APIFY_TOKEN: 'tok' } })));
    expect(declined()).toBe('no_network');
    // no token: no shim, no network needed
    rm.onOffer(offer(spec({ runId: 'run3', env: {} })));
    await until(() => statuses().filter((x) => x === 'RUNNING').length === 2);
    expect(sent.filter((m) => m.type === 'decline')).toHaveLength(1);
  });

  it('on: a run network, a shim, the env pointing at it, the label, and only the container served', async () => {
    const rm = makeS();
    await startRun(rm, spec({ env: { APIFY_TOKEN: 'tok', OTHER: 'x' } }));
    await until(() => shimAllowed(shims[0]?.s ?? ({} as ApiShim)).length === 1);
    const [net] = [...docker.networks.values()];
    expect(net?.name).toBe('ccrun-run1-1-api');
    expect(net?.labels).toEqual({ [LABEL_RUNNER]: 'r1', [LABEL_RUN]: 'run1', [LABEL_EPOCH]: '1' });
    expect(shims).toHaveLength(1);
    const { s, o } = shims[0];
    const port = s.address?.port;
    const env = envOf(docker.first);
    expect(env.APIFY_API_BASE_URL).toBe(`http://${net?.gateway}:${port}`);
    expect(env.APIFY_TOKEN).toBe('tok');
    expect(env.OTHER).toBe('x');
    expect(labelsOf(docker.first)[LABEL_SHIM]).toBe('1');
    expect(o.upstream).toBe('http://127.0.0.1:9');
    expect([...(net?.members.keys() ?? [])]).toContain(docker.first);
    const ip = net?.members.get(docker.first);
    expect(shimAllowed(s)).toEqual([ip]);
  });

  // I5: the shim forwards to the enrolled origin root; a path on the spec's URL is not carried over
  it("the spec's own API base URL is never the upstream, and its path is dropped", async () => {
    const rm = makeS();
    await startRun(
      rm,
      spec({ env: { APIFY_TOKEN: 'tok', APIFY_API_BASE_URL: 'http://evil.example:81/prefix/' } })
    );
    expect(shims[0].o.upstream).toBe('http://127.0.0.1:9');
    const env = envOf(docker.first);
    expect(env.APIFY_API_BASE_URL).toMatch(/^http:\/\/[\d.]+:\d+$/);
    expect(env.APIFY_API_BASE_URL).not.toContain('evil');
  });

  // I1: only APIFY_API_BASE_URL is pointed at the shim; the public base URL stays as the spec gave it
  it('APIFY_API_PUBLIC_BASE_URL is left as the spec gave it (or absent)', async () => {
    const rm = makeS();
    await startRun(
      rm,
      spec({ env: { APIFY_TOKEN: 'tok', APIFY_API_PUBLIC_BASE_URL: 'https://public.example/x' } })
    );
    expect(envOf(docker.first).APIFY_API_PUBLIC_BASE_URL).toBe('https://public.example/x');
    expect(envOf(docker.first).APIFY_API_BASE_URL).toMatch(/^http:\/\/[\d.]+:\d+$/);
  });

  it('without a public base URL in the spec there is none in the container', async () => {
    const rm = makeS();
    await startRun(rm, spec({ env: { APIFY_TOKEN: 'tok' } }));
    expect(envOf(docker.first)).not.toHaveProperty('APIFY_API_PUBLIC_BASE_URL');
  });

  it('the access headers go to the shim, which sends them to the enrolled origin only', async () => {
    const rm = makeS(
      cfg({ RUNNER_API_SHIM: '1', CF_ACCESS_CLIENT_ID: 'cid', CF_ACCESS_CLIENT_SECRET: 'sec' })
    );
    await startRun(rm);
    expect(shims[0].o.extraHeaders).toEqual({
      'CF-Access-Client-Id': 'cid',
      'CF-Access-Client-Secret': 'sec',
    });
    expect(JSON.stringify(envOf(docker.first))).not.toContain('sec');
  });

  it('off (RUNNER_API_SHIM=0): no network, no shim, and the env is exactly the spec env', async () => {
    const rm = makeS(cfg({ RUNNER_API_SHIM: '0' }));
    await startRun(rm, spec({ env: { APIFY_TOKEN: 'tok', APIFY_API_BASE_URL: 'http://x:1' } }));
    expect(docker.networks.size).toBe(0);
    expect(shims).toEqual([]);
    expect(envOf(docker.first)).toEqual({ APIFY_TOKEN: 'tok', APIFY_API_BASE_URL: 'http://x:1' });
    expect(labelsOf(docker.first)[LABEL_SHIM]).toBeUndefined();
  });

  it('no token in the spec: no shim', async () => {
    const rm = makeS();
    await startRun(rm, spec({ env: {} }));
    expect(shims).toEqual([]);
    expect(docker.networks.size).toBe(0);
  });

  it('a container with no network: no shim, and the env is the spec env', async () => {
    const rm = makeS();
    await startRun(
      rm,
      spec({ container: { image: `ghcr.io/acme/actor@${DIGEST}`, networkMode: 'none' } })
    );
    expect(shims).toEqual([]);
    expect(docker.networks.size).toBe(0);
    expect(envOf(docker.first)).toEqual({ APIFY_TOKEN: 'tok' });
  });

  it('a proxy gateway and the shim share one network', async () => {
    const rm = makeS();
    await startRun(rm, spec({ proxy: { mode: 'direct' } }));
    expect(docker.networks.size).toBe(1);
    const env = envOf(docker.first);
    expect(env.APIFY_PROXY_HOSTNAME).toBeDefined();
    expect(env.APIFY_API_BASE_URL).toContain(String(shims[0].s.address?.port));
    const [net] = [...docker.networks.values()];
    expect([...(net?.members.keys() ?? [])].filter((m) => m === docker.first)).toHaveLength(1);
    expect(
      docker.calls.filter((c) => c.startsWith(`connectNetwork ${net?.id} ${docker.first}`))
    ).toHaveLength(1);
  });

  it('a network that cannot be made fails the run with a safe message and starts nothing', async () => {
    docker.createNetworkFails = 'boom at 10.1.2.3';
    const rm = makeS();
    rm.onOffer(offer(spec()));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await until(() => statuses().includes('FAILED'));
    expect(docker.containers.size).toBe(0);
    const msg = String(sent.filter((m) => m.type === 'run_status').at(-1)?.statusMessage);
    expect(msg).not.toContain('10.1.2.3');
  });

  it.each([
    ['succeeds', (_rm: RunManager) => docker.finish(docker.first, 0), 'SUCCEEDED'],
    ['fails', (_rm: RunManager) => docker.finish(docker.first, 3), 'FAILED'],
    ['is aborted', (rm: RunManager) => rm.onAbort('run1', 1), 'ABORTED'],
  ])(
    'closes the shim when the run %s, and removes the network with the container',
    async (_n, end, status) => {
      const rm = makeS();
      await startRun(rm);
      const { s } = shims[0];
      expect(shimClosed(s)).toBe(false);
      end(rm);
      await until(() => statuses().includes(status));
      expect(shimClosed(s)).toBe(true);
      rm.onAck('run1', sent.filter((m) => m.type === 'run_status').at(-1)?.seq as number);
      await until(() => docker.containers.size === 0 && docker.networks.size === 0);
    }
  );

  it('closes the shim when the run times out', async () => {
    const rm = makeS();
    await startRun(rm, spec({ timeoutSecs: 1 }));
    const { s } = shims[0];
    await until(() => statuses().includes('TIMED_OUT'));
    expect(shimClosed(s)).toBe(true);
  });

  it('refuses connections once the run is over (the listener is really closed)', async () => {
    const rm = makeS();
    await startRun(rm);
    const { s } = shims[0];
    const port = s.address?.port ?? 0;
    const open = () =>
      new Promise<string>((res) => {
        const c = net.connect(port, '127.0.0.1');
        c.on('connect', () => {
          c.destroy();
          res('open');
        });
        c.on('error', (e: NodeJS.ErrnoException) => res(e.code ?? 'error'));
      });
    expect(await open()).toBe('open');
    docker.finish(docker.first, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    expect(await open()).toBe('ECONNREFUSED');
  });

  it('closes the shim when the runner shuts down (dispose); the container and network stay for the restore', async () => {
    const rm = makeS();
    await startRun(rm);
    const { s } = shims[0];
    rm.dispose();
    await until(() => shimClosed(s));
    expect(docker.networks.size).toBe(1);
    expect(docker.containers.size).toBe(1);
  });

  it('closes the shim and removes the network on a revoke (lost)', async () => {
    const rm = makeS();
    await startRun(rm);
    const { s } = shims[0];
    rm.onRevoked('run1', 1);
    await until(() => docker.containers.size === 0 && docker.networks.size === 0);
    expect(shimClosed(s)).toBe(true);
  });

  it('closes the shim on a runner shutdown (killAll)', async () => {
    const rm = makeS();
    await startRun(rm);
    const { s } = shims[0];
    expect(await rm.killAll()).toBe(1);
    expect(shimClosed(s)).toBe(true);
    expect(docker.networks.size).toBe(0);
  });

  it('a revoke while the network is being made leaves no network and no open shim', async () => {
    const rm = makeS();
    const create = docker.createNetwork.bind(docker);
    docker.createNetwork = async (n, l) => {
      rm.onRevoked('run1', 0);
      await new Promise((r) => setTimeout(r, 20));
      return create(n, l);
    };
    rm.onOffer(offer(spec()));
    await until(() => statuses().includes('RUNNING'));
    rm.onAck('run1', 1);
    await new Promise((r) => setTimeout(r, 150));
    expect(docker.networks.size).toBe(0);
    expect(docker.containers.size).toBe(0);
    expect(shims.every((m) => shimClosed(m.s))).toBe(true);
  });

  it('after a runner restart a running container gets its shim back on the same address and port', async () => {
    const rm = makeS();
    await startRun(rm);
    const first = shims[0];
    const port = first.s.address?.port;
    rm.dispose();
    await first.s.close();
    shims = [];
    const rm2 = makeS();
    expect(await rm2.recover()).toBe(1);
    await until(() => shims.length === 1);
    expect(shims[0].o.port).toBe(port);
    await until(() => shimAllowed(shims[0].s).length === 1);
    docker.finish(docker.first, 0);
    await until(() => shimClosed(shims[0].s));
  });

  // I6: a runner restart never fails a run because of its shim
  describe('after a runner restart', () => {
    const selfCfg = () => cfg({ RUNNER_API_SHIM: '1', RUNNER_SELF_CONTAINER: 'runner' });
    const restart = async (rm: RunManager, first: { s: ApiShim }) => {
      rm.dispose();
      await first.s.close();
      shims = [];
    };

    it('a shim that cannot be restored is logged and the run stays running (it is not failed)', async () => {
      const rm = makeS();
      await startRun(rm);
      await restart(rm, shims[0]);
      docker.networks.clear();
      const logs: string[] = [];
      const rm2 = makeS(cfg({ RUNNER_API_SHIM: '1' }), false, (m) => logs.push(m));
      expect(await rm2.recover()).toBe(1);
      await until(() => logs.some((l) => l.includes('could not restore the API shim')));
      await new Promise((r) => setTimeout(r, 100));
      expect(statuses()).not.toContain('FAILED');
      docker.finish(docker.first, 0);
      await until(() => statuses().includes('SUCCEEDED'));
    });

    it('the runner has another address now and the old one is free: it joins with the old one, the shim comes back at the same address', async () => {
      docker.external.set('self1', { name: 'runner' });
      const rm = makeS(selfCfg(), true);
      await startRun(rm);
      const [net] = [...docker.networks.values()];
      const oldIp = net?.members.get('self1');
      expect(oldIp).toBeTruthy();
      const port = shims[0].s.address?.port;
      await restart(rm, shims[0]);
      // the runner's container was replaced: it is not on the network any more
      net?.members.delete('self1');
      const rm2 = makeS(selfCfg(), true);
      expect(await rm2.recover()).toBe(1);
      await until(() => shims.length === 1);
      expect(shims[0].o.host).toBe(oldIp);
      expect(shims[0].o.port).toBe(port);
      expect(net?.members.get('self1')).toBe(oldIp);
      expect(statuses()).not.toContain('FAILED');
      docker.finish(docker.first, 0);
      await until(() => statuses().includes('SUCCEEDED'));
    });

    it('the old address is taken by another endpoint: logged, the run keeps running, its shim is not restored', async () => {
      docker.external.set('self1', { name: 'runner' });
      const rm = makeS(selfCfg(), true);
      await startRun(rm);
      const [net] = [...docker.networks.values()];
      const oldIp = net?.members.get('self1') ?? '';
      await restart(rm, shims[0]);
      net?.members.delete('self1');
      net?.members.set('stranger', oldIp);
      const logs: string[] = [];
      const rm2 = makeS(selfCfg(), true, (m) => logs.push(m));
      expect(await rm2.recover()).toBe(1);
      await until(() => logs.some((l) => l.includes('could not restore the API shim')));
      await new Promise((r) => setTimeout(r, 100));
      expect(shims).toEqual([]);
      expect(statuses()).not.toContain('FAILED');
      docker.finish(docker.first, 0);
      await until(() => statuses().includes('SUCCEEDED'));
    });
  });
});

describe('RunManager: pull reports', () => {
  let reports: Array<Record<string, unknown>>;
  /** A manager whose optional frames are recorded (as if the host had listed `pull_report`). */
  const makeReporting = (c = cfg()) => {
    const rm = make(c);
    reports = [];
    rm.setOptionalSender((feature, m) => {
      expect(feature).toBe('pull_report');
      reports.push(m);
    });
    return rm;
  };
  const run = async (rm: RunManager, s = spec()) => {
    rm.onOffer(offer(s));
    await until(() => sent.some((m) => m.type === 'decline' || m.type === 'accept'));
    if (sent.some((m) => m.type === 'accept')) {
      await until(() => statuses().includes('RUNNING'));
      rm.onAck(s.runId, 1);
      await until(() => statuses().some((x) => x === 'FAILED') || docker.containers.size > 0);
    }
  };

  it('sends nothing when the host did not list the feature', async () => {
    const rm = make(); // no optional sender
    await run(rm);
    expect(sent.some((m) => m.type === 'pull_report')).toBe(false);
    expect(docker.calls.some((c) => c.startsWith('pullImage'))).toBe(true);
  });

  it('reports a successful pull with its ref, digest and registry', async () => {
    const rm = makeReporting();
    await run(rm);
    await until(() => reports.length > 0);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({
      type: 'pull_report',
      runId: 'run1',
      epoch: 1,
      ref: `ghcr.io/acme/actor@${DIGEST}`,
      digest: DIGEST,
      registry: 'ghcr.io',
      outcome: 'pulled',
    });
    expect(typeof reports[0].at).toBe('number');
  });

  it('reports a Docker Hub image under docker.io', async () => {
    const rm = makeReporting(cfg({ RUNNER_ALLOWED_IMAGES: 'acme/*' }));
    await run(
      rm,
      spec({
        image: { ref: 'acme/actor', digest: DIGEST, source: 'registry' },
        container: { image: `acme/actor@${DIGEST}` },
      })
    ).catch(() => {});
    // a host-less registry image is refused: the refusal names docker.io
    await until(() => reports.length > 0);
    expect(reports[0]).toMatchObject({
      outcome: 'refused',
      registry: 'docker.io',
      digest: null,
      detail: "image not in the runner's allowlist",
    });
  });

  it.each([401, 403, 404])('reports a registry %i as denied', async (status) => {
    docker.pullFails = `pull x: status ${status}`;
    docker.pullFailStatus = status;
    const rm = makeReporting();
    await run(rm);
    await until(() => reports.length > 0);
    expect(reports[0]).toMatchObject({ outcome: 'denied', digest: null, registry: 'ghcr.io' });
    expect(statuses()).toContain('FAILED');
  });

  it('reports a denied error line that comes after the 200 (no status)', async () => {
    docker.pullFails = 'pull x: unauthorized: authentication required';
    const rm = makeReporting();
    await run(rm);
    await until(() => reports.length > 0);
    expect(reports[0]).toMatchObject({ outcome: 'denied' });
  });

  it('reports a timeout or a 5xx as failed', async () => {
    docker.pullFails = 'POST /images/create: timed out';
    const rm = makeReporting();
    await run(rm);
    await until(() => reports.length > 0);
    expect(reports[0]).toMatchObject({ outcome: 'failed', digest: null });
    reports.length = 0;
    docker.pullFails = 'pull x: internal error';
    docker.pullFailStatus = 500;
    await run(rm, spec({ runId: 'run2' }));
    await until(() => reports.length > 0);
    expect(reports[0]).toMatchObject({ runId: 'run2', outcome: 'failed' });
  });

  it('reports a pull that leaves the wrong digest as failed', async () => {
    docker.pullResult = (ref) => ({
      id: 'x',
      repoDigests: [ref.split('@')[0] + '@sha256:' + 'c'.repeat(64)],
      repoTags: [],
    });
    const rm = makeReporting();
    await run(rm);
    await until(() => reports.length > 0);
    expect(reports).toHaveLength(1);
    expect(reports[0]).toMatchObject({ outcome: 'failed', digest: null });
  });

  it('reports a refused image before the decline, with the image', async () => {
    const order: string[] = [];
    const rm = make();
    rm.setOptionalSender((_f, m) => order.push(String(m.type)));
    const orig = sent.push.bind(sent);
    sent.push = (...m) => {
      order.push(String(m[0].type));
      return orig(...m);
    };
    const s = spec({
      image: { ref: 'evil.io/x', digest: DIGEST, source: 'registry' },
      container: { image: `evil.io/x@${DIGEST}` },
    });
    rm.onOffer(offer(s));
    await until(() => sent.some((m) => m.type === 'decline'));
    expect(order).toEqual(['pull_report', 'decline']);
    reports = [];
    const rm2 = makeReporting();
    rm2.onOffer(offer(s));
    await until(() => reports.length > 0);
    expect(reports[0]).toMatchObject({
      outcome: 'refused',
      ref: 'evil.io/x',
      registry: 'evil.io',
      digest: null,
    });
    expect(docker.calls.some((c) => c.startsWith('pullImage'))).toBe(false);
  });

  it('reports a local image as cached, and a local image under another repository as refused', async () => {
    const imageId = 'sha256:' + 'b'.repeat(64);
    docker.images.set(imageId, {
      id: imageId,
      repoDigests: [],
      repoTags: ['crawlee-cloud/actor-a:latest'],
    });
    const local = (ref: string) =>
      spec({
        image: { ref, digest: imageId, source: 'local' },
        container: { image: `${ref}@${imageId}` },
      });
    const rm = makeReporting();
    await run(rm, local('crawlee-cloud/actor-a'));
    await until(() => reports.length > 0);
    expect(reports[0]).toMatchObject({
      outcome: 'cached',
      digest: imageId,
      registry: 'docker.io',
    });
    expect(docker.calls.some((c) => c.startsWith('pullImage'))).toBe(false);
    docker.images.set(imageId, { id: imageId, repoDigests: [], repoTags: ['runner:latest'] });
    reports.length = 0;
    await run(rm, { ...local('crawlee-cloud/actor-a'), runId: 'run2' });
    await until(() => reports.length > 0);
    expect(reports[0]).toMatchObject({ runId: 'run2', outcome: 'refused', digest: null });
  });

  it.each([
    'unauthorized Authorization: Basic dXNlcjpwYXNzd29yZA== X-Registry-Auth: fakeregistryvalue',
    'unauthorized Bearer faketokenvalue.part.sig',
    'unauthorized identitytoken: fakeidtoken-1 identitytoken=fakeidtoken-2',
    'unauthorized {\\"password\\":\\"fakepw\\\\\\"x\\"}' + ' z'.repeat(1000),
  ])('detail is a fixed text, never the daemon text: %s', async (text) => {
    docker.pullFails = text;
    docker.pullFailStatus = 401;
    const rm = makeReporting();
    await run(rm);
    await until(() => reports.length > 0);
    expect(reports[0].detail).toBe('the docker daemon returned 401');
    expect(JSON.stringify(reports[0])).not.toMatch(
      /dXNlcjpw|fakeregistry|faketoken|fakeidtoken|fakepw/
    );
  });

  it('drops the report while the link is congested, and never queues it', async () => {
    const rm = makeReporting();
    let congested = true;
    rm.setLink({ connected: () => true, congested: () => congested });
    await run(rm);
    expect(reports).toHaveLength(0);
    congested = false;
    await new Promise((r) => setTimeout(r, 40));
    expect(reports).toHaveLength(0);
  });

  it("a report dropped before the host listed the feature does not use up the run's one report", async () => {
    const rm = make();
    let open = false;
    const got: Array<Record<string, unknown>> = [];
    rm.setOptionalSender((_f, m) => {
      if (!open) return false;
      got.push(m);
      return true;
    });
    docker.pullFails = 'x';
    docker.pullFailStatus = 500;
    await run(rm);
    await until(() => statuses().includes('FAILED'));
    expect(got).toHaveLength(0);
    open = true;
    (rm as unknown as { reportPull: (...a: unknown[]) => void }).reportPull(
      'run1',
      1,
      'ghcr.io/acme/x',
      null,
      'failed',
      'pull failed'
    );
    expect(got).toHaveLength(1);
    (rm as unknown as { reportPull: (...a: unknown[]) => void }).reportPull(
      'run1',
      1,
      'ghcr.io/acme/x',
      null,
      'failed'
    );
    expect(got).toHaveLength(1);
  });

  it('sends at most one report per run', async () => {
    docker.pullResult = (ref) => ({
      id: 'x',
      repoDigests: [ref.split('@')[0] + '@sha256:' + 'c'.repeat(64)],
      repoTags: [],
    });
    const rm = makeReporting();
    await run(rm);
    await until(() => reports.length > 0);
    await new Promise((r) => setTimeout(r, 40));
    expect(reports).toHaveLength(1);
  });

  const failedMessage = () =>
    sent.find((m) => m.type === 'run_status' && m.status === 'FAILED')?.statusMessage as string;

  it('N1: a failed pull sends the host a fixed classified message, never daemon text', async () => {
    docker.pullFails = 'pull x: oops internal secret-registry-text user=bob';
    docker.pullFailStatus = 500;
    const rm = makeReporting();
    await run(rm);
    await until(() => statuses().includes('FAILED'));
    expect(failedMessage()).toBe('could not pull the image: the docker daemon returned 500');
    expect(JSON.stringify(sent)).not.toContain('secret-registry-text');
    expect(docker.containers.size).toBe(0);
  });

  it('N1: a denied pull message is the fixed refusal text', async () => {
    docker.pullFails = 'pull x: unauthorized: authentication required for bob:hunter22';
    docker.pullFailStatus = null;
    const rm = makeReporting();
    await run(rm);
    await until(() => statuses().includes('FAILED'));
    expect(failedMessage()).toBe('could not pull the image: registry refused the pull');
  });

  const reportPull = (rm: RunManager, ...a: unknown[]) =>
    (rm as unknown as { reportPull: (...a: unknown[]) => void }).reportPull(...a);

  it('I3: a ref over the cap is skipped, not cut, and a registry over its cap is skipped', () => {
    const rm = makeReporting();
    const long = `ghcr.io/${'a'.repeat(600)}@${DIGEST}`;
    reportPull(rm, 'run1', 1, long, DIGEST, 'pulled');
    reportPull(rm, 'run1', 1, `${'h'.repeat(300)}.io/x@${DIGEST}`, DIGEST, 'pulled');
    expect(reports).toHaveLength(0);
    // the run's one report is still free
    reportPull(rm, 'run1', 1, `ghcr.io/acme/x@${DIGEST}`, DIGEST, 'pulled');
    expect(reports).toHaveLength(1);
    expect(reports[0].ref).toBe(`ghcr.io/acme/x@${DIGEST}`);
  });

  it('I3: a frame the host would refuse is not sent', () => {
    const rm = makeReporting();
    reportPull(rm, 'run1', 1, 'ghcr.io/acme/x', null, 'failed', 'free text from a daemon');
    reportPull(rm, 'run1', 1, 'ghcr.io/acme/x\nBearer abc', null, 'failed', 'pull failed');
    reportPull(rm, 'run1', 1, 'ghcr.io/acme/x', null, 'weird', 'pull failed');
    expect(reports).toHaveLength(0);
  });

  it('every report passes the shared validation', async () => {
    docker.pullFails = 'timed out';
    const rm = makeReporting();
    await run(rm);
    await until(() => reports.length > 0);
    expect(validatePullReport(reports[0]).ok).toBe(true);
  });
});

describe('a new life of a run (resurrect)', () => {
  const life = (epoch: number) =>
    spec({
      epoch,
      container: {
        image: `ghcr.io/acme/actor@${DIGEST}`,
        mounts: [{ type: 'volume', source: `ccrun-run1-${epoch}-data`, target: '/d' }],
      },
    });

  it('declines the next epoch busy until the first life is acked and cleaned up, then accepts it', async () => {
    const rm = make();
    await startRun(rm, life(1));
    docker.finish(docker.first, 0);
    await until(() => statuses().includes('SUCCEEDED'));
    // finished, but the API has not acknowledged the final status yet
    sent = [];
    rm.onOffer(offer(life(3)));
    await until(() => declined() !== undefined);
    expect(declined()).toBe('busy');
    expect(types()).not.toContain('accept');

    rm.onAck('run1', 2);
    await until(() => rm.leases().length === 0 && docker.volumes.size === 0);
    sent = [];
    rm.onOffer(offer(life(3)));
    await until(() => types().includes('accept'));
    expect(sent.find((m) => m.type === 'accept')).toMatchObject({ runId: 'run1', epoch: 3 });
    expect(declined()).toBeUndefined();
    // the second life's volume carries its own epoch (made once the API acks the RUNNING status)
    rm.onAck('run1', 1);
    await until(() => docker.volumes.size > 0);
    expect([...docker.volumes.keys()]).toEqual(['ccrun-run1-3-data']);
  });

  it('refuses a volume named for another epoch of the same run', async () => {
    const rm = make();
    const s = life(2);
    s.container.mounts = [{ type: 'volume', source: 'ccrun-run1-1-data', target: '/d' }];
    rm.onOffer(offer(s));
    await until(() => declined() !== undefined);
    expect(declined()).toBe('refused');
  });

  it('leaves a leftover volume of an earlier life untouched', async () => {
    docker.volumes.set('ccrun-run1-1-data', {});
    const rm = make();
    rm.onOffer(offer(life(2)));
    await until(() => types().includes('accept'));
    expect(declined()).toBeUndefined();
    expect(docker.volumes.has('ccrun-run1-1-data')).toBe(true); // not ours to touch
  });

  it('declines a volume of this very epoch that already exists', async () => {
    docker.volumes.set('ccrun-run1-2-data', {});
    const rm = make();
    rm.onOffer(offer(life(2)));
    await until(() => declined() !== undefined);
    expect(declined()).toBe('volume_exists');
    expect(types()).not.toContain('accept');
  });
});

describe('RunManager: bucket storage modes', () => {
  beforeEach(() => {
    made = [];
    shims = [];
  });
  const BUCKET_ENV = {
    RUNNER_BUCKET_ENDPOINT: 'http://127.0.0.1:9',
    RUNNER_BUCKET_NAME: 'my-bucket',
    RUNNER_BUCKET_ACCESS_KEY_ID: 'fake-key-id',
    RUNNER_BUCKET_SECRET_ACCESS_KEY: 'fake-secret-for-tests-only',
  };
  /** A run manager with the given link features, bucket health and config. */
  const rig = (
    o: {
      features?: string[];
      healthy?: boolean | (() => boolean);
      env?: Record<string, string>;
      bucket?: NonNullable<ConstructorParameters<typeof RunManager>[4]>['bucket'];
    } = {}
  ) => {
    const features = new Set(o.features ?? ['segment_upload']);
    const health = o.healthy ?? true;
    const rm = new RunManager(
      cfg({ RUNNER_API_SHIM: '1', ...(o.env ?? BUCKET_ENV) }),
      id,
      docker,
      (m) => sent.push(m),
      {
        log: () => {},
        timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300, backpressureMs: 30 },
        fetch: () => Promise.resolve(new Response(null, { status: 200 })),
        bucket: o.bucket ?? { ok: () => (typeof health === 'function' ? health() : health) },
        inContainer: () => false,
        proxyGateway: gw,
        apiShim: shimmed,
      }
    );
    rm.setLink({
      connected: () => true,
      congested: () => false,
      canSend: (f) => features.has(f),
    });
    return rm;
  };
  const nothingReserved = (rm: RunManager) => {
    expect(rm.leases()).toEqual([]);
    expect(docker.calls.some((c) => c.startsWith('createContainer'))).toBe(false);
  };
  const mode = (m: string, over: Partial<JobSpec> = {}) =>
    spec({
      storageMode: m,
      env: {
        APIFY_TOKEN: 'tok',
        APIFY_DEFAULT_DATASET_ID: 'ds1',
        APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1',
      },
      ...over,
    });

  it('a private offer on a runner with no bucket is declined no_bucket and nothing is reserved', () => {
    const rm = rig({ env: {} });
    rm.onOffer(offer(mode('private')));
    expect(declined()).toBe('no_bucket');
    nothingReserved(rm);
  });

  it('a linked offer on a runner with no bucket, feature listed: no_bucket', () => {
    const rm = rig({ env: {} });
    rm.onOffer(offer(mode('linked')));
    expect(declined()).toBe('no_bucket');
    nothingReserved(rm);
  });

  it.each([
    ['the shim is off', { env: { ...BUCKET_ENV, RUNNER_API_SHIM: '0' } }, mode('private')],
    [
      'the container has no network',
      {},
      mode('private', {
        container: { image: `ghcr.io/acme/actor@${DIGEST}`, networkMode: 'none' },
      }),
    ],
    ['the run has no API token', {}, mode('private', { env: {} })],
    ['the feature is not listed', { features: [] }, mode('private')],
  ])('a private offer where %s: storage_unsupported, nothing reserved', (_n, o, s) => {
    const rm = rig(o);
    rm.onOffer(offer(s));
    expect(declined()).toBe('storage_unsupported');
    nothingReserved(rm);
  });

  it('storage_unsupported comes before no_bucket (a bucketless runner cannot serve it either way)', () => {
    const rm = rig({ env: {}, features: [] });
    rm.onOffer(offer(mode('private')));
    expect(declined()).toBe('storage_unsupported');
  });

  it.each(['linked', 'private'])(
    'a %s offer while the last self-test failed: bucket_unhealthy',
    (m) => {
      const rm = rig({ healthy: false });
      rm.onOffer(offer(mode(m)));
      expect(declined()).toBe('bucket_unhealthy');
      nothingReserved(rm);
    }
  );

  it('a healthy bucket accepts a private offer and a linked one', async () => {
    const rm = rig({ env: { ...BUCKET_ENV, RUNNER_SLOTS: '2' } });
    rm.onOffer(offer(mode('private', { runId: 'p1' })));
    rm.onOffer(offer(mode('linked', { runId: 'l1' })));
    await until(() => statuses().filter((x) => x === 'RUNNING').length === 2);
    expect(sent.some((m) => m.type === 'decline')).toBe(false);
  });

  it('a linked offer with the feature absent is accepted, bucket or no bucket', async () => {
    for (const env of [BUCKET_ENV, {}]) {
      sent = [];
      const rm = rig({ features: [], healthy: false, env });
      rm.onOffer(offer(mode('linked', { runId: `l-${Object.keys(env).length}` })));
      await until(() => statuses().includes('RUNNING'));
      expect(sent.some((m) => m.type === 'decline')).toBe(false);
      rm.dispose();
    }
  });

  it('a host-storage offer is unaffected by the bucket state', async () => {
    for (const m of ['x', 'host', undefined]) {
      sent = [];
      const rm = rig({ env: {}, healthy: false, features: [] });
      rm.onOffer(offer(spec({ runId: `h-${String(m)}`, ...(m ? { storageMode: m } : {}) })));
      await until(() => statuses().includes('RUNNING'));
      expect(sent.some((x) => x.type === 'decline')).toBe(false);
      rm.dispose();
    }
  });

  it('a malformed mode is spec_malformed, never read as host', () => {
    const rm = rig();
    rm.onOffer(offer(spec({ storageMode: 'Linked' })));
    expect(declined()).toBe('spec_malformed');
  });

  it('after a failure, a passing re-test makes the next linked offer accepted', async () => {
    const st = { ok: false };
    const rm = rig({ healthy: () => st.ok });
    rm.onOffer(offer(mode('linked', { runId: 'a1' })));
    expect(declined()).toBe('bucket_unhealthy');
    st.ok = true;
    sent = [];
    rm.onOffer(offer(mode('linked', { runId: 'a2' })));
    await until(() => statuses().includes('RUNNING'));
    expect(sent.some((m) => m.type === 'decline')).toBe(false);
  });

  it('with no health dependency but a bucket configured, a bucket offer is bucket_unhealthy (none finished yet)', () => {
    const rm = new RunManager(
      cfg({ ...BUCKET_ENV, RUNNER_API_SHIM: '1' }),
      id,
      docker,
      (m) => sent.push(m),
      { log: () => {} }
    );
    rm.setLink({ connected: () => true, congested: () => false, canSend: () => true });
    rm.onOffer(offer(mode('linked')));
    expect(declined()).toBe('bucket_unhealthy');
  });

  it.each([
    [
      'a dataset id with a dash',
      {
        APIFY_TOKEN: 'tok',
        APIFY_DEFAULT_DATASET_ID: 'ds-1',
        APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1',
      },
    ],
    ['no dataset id', { APIFY_TOKEN: 'tok' }],
    [
      'another ACTOR_DEFAULT_DATASET_ID',
      {
        APIFY_TOKEN: 'tok',
        APIFY_DEFAULT_DATASET_ID: 'ds1',
        ACTOR_DEFAULT_DATASET_ID: 'ds2',
        APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1',
      },
    ],
  ])('a private offer with %s: storage_unsupported, nothing reserved', (_n, env) => {
    const rm = rig();
    rm.onOffer(offer(mode('private', { env })));
    expect(declined()).toBe('storage_unsupported');
    nothingReserved(rm);
  });

  it.each([
    ['no key-value store id', { APIFY_TOKEN: 'tok', APIFY_DEFAULT_DATASET_ID: 'ds1' }],
    [
      'a store id with a dash',
      {
        APIFY_TOKEN: 'tok',
        APIFY_DEFAULT_DATASET_ID: 'ds1',
        APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'k-1',
      },
    ],
    [
      'a dotted store id',
      {
        APIFY_TOKEN: 'tok',
        APIFY_DEFAULT_DATASET_ID: 'ds1',
        APIFY_DEFAULT_KEY_VALUE_STORE_ID: '..',
      },
    ],
    [
      'another ACTOR_DEFAULT_KEY_VALUE_STORE_ID',
      {
        APIFY_TOKEN: 'tok',
        APIFY_DEFAULT_DATASET_ID: 'ds1',
        APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1',
        ACTOR_DEFAULT_KEY_VALUE_STORE_ID: 'kv2',
      },
    ],
  ])('a private offer with %s: storage_unsupported, nothing reserved', (_n, env) => {
    const rm = rig();
    rm.onOffer(offer(mode('private', { env })));
    expect(declined()).toBe('storage_unsupported');
    nothingReserved(rm);
  });

  it('a private offer whose ACTOR_DEFAULT_KEY_VALUE_STORE_ID matches the store id is accepted', async () => {
    const rm = rig();
    rm.onOffer(
      offer(
        mode('private', {
          env: {
            APIFY_TOKEN: 'tok',
            APIFY_DEFAULT_DATASET_ID: 'ds1',
            APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1',
            ACTOR_DEFAULT_KEY_VALUE_STORE_ID: 'kv1',
          },
        })
      )
    );
    await until(() => statuses().includes('RUNNING'));
    expect(sent.some((m) => m.type === 'decline')).toBe(false);
  });

  it('a linked offer needs no key-value store id', async () => {
    const rm = rig();
    rm.onOffer(
      offer(mode('linked', { env: { APIFY_TOKEN: 'tok', APIFY_DEFAULT_DATASET_ID: 'ds1' } }))
    );
    await until(() => statuses().includes('RUNNING'));
    expect(sent.some((m) => m.type === 'decline')).toBe(false);
  });

  it('a private offer whose run id is not plain letters and digits: storage_unsupported', () => {
    const rm = rig();
    rm.onOffer(offer(mode('private', { runId: 'run-1' })));
    expect(declined()).toBe('storage_unsupported');
    nothingReserved(rm);
  });

  it('a private offer whose ACTOR_DEFAULT_DATASET_ID matches the dataset id is accepted', async () => {
    const rm = rig();
    rm.onOffer(
      offer(
        mode('private', {
          env: {
            APIFY_TOKEN: 'tok',
            APIFY_DEFAULT_DATASET_ID: 'ds1',
            ACTOR_DEFAULT_DATASET_ID: 'ds1',
            APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kv1',
          },
        })
      )
    );
    await until(() => statuses().includes('RUNNING'));
    expect(sent.some((m) => m.type === 'decline')).toBe(false);
  });

  it.each(['linked', 'private'])(
    'a %s offer for a refused image keeps image_not_allowed, whatever the bucket',
    (m) => {
      for (const o of [{ healthy: false }, { env: {} }, { features: [] }]) {
        sent = [];
        const rm = rig(o);
        rm.onOffer(
          offer(
            mode(m, {
              image: { ref: 'crawlee-cloud/nope', digest: DIGEST, source: 'registry' },
              container: { image: `crawlee-cloud/nope@${DIGEST}` },
            })
          )
        );
        expect(declined()).toBe('image_not_allowed');
      }
    }
  );

  describe('before the first self-test finished', () => {
    const waiting = () => {
      const st: { ok: boolean; pending: boolean; release: (() => void) | null; asked: number[] } = {
        ok: false,
        pending: true,
        release: null,
        asked: [],
      };
      const bucket = {
        ok: () => st.ok,
        pending: () => st.pending,
        settled: (ms: number) => {
          st.asked.push(ms);
          return new Promise<void>((r) => {
            st.release = () => {
              st.pending = false;
              r();
            };
          });
        },
      };
      return { st, bucket };
    };

    it.each(['linked', 'private'])(
      'a %s offer waits for the first result (at most 8 s) and is accepted when it is healthy',
      async (m) => {
        const { st, bucket } = waiting();
        const rm = rig({ bucket });
        rm.onOffer(offer(mode(m)));
        expect(sent.some((x) => x.type === 'decline')).toBe(false);
        expect(st.asked).toHaveLength(1);
        expect(st.asked[0]).toBeGreaterThan(7_500);
        expect(st.asked[0]).toBeLessThanOrEqual(8_000);
        nothingReserved(rm);
        st.ok = true;
        st.release?.();
        await until(() => statuses().includes('RUNNING'));
        expect(sent.some((x) => x.type === 'decline')).toBe(false);
      }
    );

    it('is declined bucket_unhealthy when the first result is a failure', async () => {
      const { st, bucket } = waiting();
      const rm = rig({ bucket });
      rm.onOffer(offer(mode('linked')));
      st.release?.();
      await until(() => declined() !== undefined);
      expect(declined()).toBe('bucket_unhealthy');
      nothingReserved(rm);
    });

    it('a real health with no answer: bucket_unhealthy after 8 s, not before', async () => {
      vi.useFakeTimers();
      try {
        const h = new BucketHealth(
          {
            ...toggleClient({ fail: false }),
            put: () => new Promise<void>(() => {}),
          },
          { workspaceId: 'ws1', runnerId: 'r1' }
        );
        h.start();
        const rm = rig({ bucket: h });
        rm.onOffer(offer(mode('private')));
        await vi.advanceTimersByTimeAsync(7_900);
        expect(declined()).toBeUndefined();
        await vi.advanceTimersByTimeAsync(200);
        expect(declined()).toBe('bucket_unhealthy');
        h.stop();
      } finally {
        vi.useRealTimers();
      }
    });

    describe('against the host offer timeout', () => {
      /** A health whose first result arrives `at` ms after the start (on the fake clock). */
      const lateHealth = (at: number, ok: boolean) => {
        const st = { done: false, ok: false, waiters: [] as Array<() => void> };
        setTimeout(() => {
          st.done = true;
          st.ok = ok;
          for (const w of st.waiters.splice(0)) w();
        }, at);
        return {
          st,
          bucket: {
            ok: () => st.ok,
            pending: () => !st.done,
            settled: (ms: number) =>
              new Promise<void>((r) => {
                if (st.done) return r();
                st.waiters.push(r);
                setTimeout(r, ms);
              }),
          },
        };
      };
      const fake = async (f: () => Promise<void>) => {
        vi.useFakeTimers();
        try {
          await f();
        } finally {
          vi.useRealTimers();
        }
      };

      it('a first result at 12 s: declined at 8 s, and no accept is ever sent', async () =>
        fake(async () => {
          const { bucket } = lateHealth(12_000, true);
          const rm = rig({ bucket });
          rm.onOffer(offer(mode('linked')));
          await vi.advanceTimersByTimeAsync(7_900);
          expect(declined()).toBeUndefined();
          await vi.advanceTimersByTimeAsync(200);
          expect(declined()).toBe('bucket_unhealthy');
          await vi.advanceTimersByTimeAsync(10_000);
          expect(sent.some((x) => x.type === 'accept')).toBe(false);
          nothingReserved(rm);
        }));

      it('a first result at 3 s is accepted', async () =>
        fake(async () => {
          const { bucket } = lateHealth(3_000, true);
          const rm = rig({ bucket });
          rm.onOffer(offer(mode('private')));
          await vi.advanceTimersByTimeAsync(3_100);
          for (let i = 0; i < 20 && !sent.some((x) => x.type === 'accept'); i++)
            await vi.advanceTimersByTimeAsync(50);
          expect(sent.some((x) => x.type === 'accept')).toBe(true);
          expect(declined()).toBeUndefined();
        }));

      it('lease_revoked during the wait: no accept, no reservation, no decline later', async () =>
        fake(async () => {
          const { bucket } = lateHealth(3_000, true);
          const rm = rig({ bucket });
          rm.onOffer(offer(mode('private')));
          await vi.advanceTimersByTimeAsync(1_000);
          rm.onRevoked('run1', 1);
          await vi.advanceTimersByTimeAsync(12_000);
          expect(sent.some((x) => x.type === 'accept')).toBe(false);
          expect(declined()).toBeUndefined();
          nothingReserved(rm);
        }));

      it('the same offer sent again while waiting does not start a second wait', async () =>
        fake(async () => {
          const { bucket } = lateHealth(3_000, false);
          const rm = rig({ bucket });
          const o = offer(mode('linked'));
          rm.onOffer(o);
          rm.onOffer(o);
          await vi.advanceTimersByTimeAsync(3_100);
          expect(sent.filter((x) => x.type === 'decline')).toHaveLength(1);
        }));
    });

    it('an offer that arrives while the runner is draining after the wait is not started', async () => {
      const { st, bucket } = waiting();
      const rm = rig({ bucket });
      rm.onOffer(offer(mode('linked')));
      rm.dispose();
      st.ok = true;
      st.release?.();
      await new Promise((r) => setTimeout(r, 20));
      expect(statuses()).toEqual([]);
    });
  });

  describe('with a real self-test health', () => {
    it('a declined offer is accepted once the re-test passes (a shrunk failing interval)', async () => {
      const state = { fail: true };
      const health = new BucketHealth(
        toggleClient(state),
        { workspaceId: 'ws1', runnerId: 'r1' },
        { failingMs: 20, healthyMs: 10_000 }
      );
      health.start();
      const rm = rig({ bucket: health });
      try {
        rm.onOffer(offer(mode('linked', { runId: 'a1' })));
        await until(() => declined() !== undefined);
        expect(declined()).toBe('bucket_unhealthy');
        state.fail = false;
        await until(() => health.ok());
        sent = [];
        rm.onOffer(offer(mode('linked', { runId: 'a2' })));
        await until(() => statuses().includes('RUNNING'));
        expect(sent.some((m) => m.type === 'decline')).toBe(false);
      } finally {
        health.stop();
      }
    });

    it('the object handed to the run manager can be re-tested by the caller', async () => {
      const health = new BucketHealth(toggleClient({ fail: false }), {
        workspaceId: 'ws1',
        runnerId: 'r1',
      });
      const rm = rig({ bucket: health });
      expect(typeof health.retest).toBe('function');
      expect((await health.retest()).ok).toBe(true);
      rm.onOffer(offer(mode('linked')));
      await until(() => statuses().includes('RUNNING'));
      health.stop();
    });
  });

  it('main.ts hands one health object to both the run manager and the connection', () => {
    const src = readFileSync(new URL('../src/main.ts', import.meta.url), 'utf8');
    expect(src.match(/new BucketHealth\(/g)).toHaveLength(1);
    expect(src).toMatch(/\{ log, bucket\b/);
    expect(src).toMatch(/new RunnerConnection\(cfg, id, \{ log, runs, bucket \}\)/);
  });
});

function toggleClient(state: { fail: boolean }): SelfTestClient {
  const store = new Map<string, Buffer>();
  return {
    endpoint: 'http://127.0.0.1:1',
    bucket: 'b-x',
    region: 'r',
    pathStyle: true,
    put: (k, b) => {
      if (state.fail)
        return Promise.reject(Object.assign(new Error('x'), { code: 'access_denied' }));
      store.set(k, b);
      return Promise.resolve();
    },
    get: (k) => Promise.resolve(store.get(k) ?? Buffer.alloc(0)),
    getRange: (k, a, b) => Promise.resolve((store.get(k) ?? Buffer.alloc(0)).subarray(a, b + 1)),
    delete: (k) => {
      store.delete(k);
      return Promise.resolve();
    },
  };
}
