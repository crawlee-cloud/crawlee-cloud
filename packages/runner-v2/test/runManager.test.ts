import { generateKeyPairSync } from 'node:crypto';
import { beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type RunnerConfig } from '../src/config.js';
import type { Identity } from '../src/identity.js';
import type { JobSpec } from '../src/jobSpec.js';
import { LABEL_RUN, LABEL_RUNNER, LABEL_EPOCH, RunManager } from '../src/runManager.js';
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
    docker.volumes.set('ccrun-run2-data', {});
    const s = spec({
      runId: 'run2',
      container: {
        image: `ghcr.io/acme/actor@${DIGEST}`,
        mounts: [{ type: 'volume', source: 'ccrun-run2-data', target: '/d' }],
      },
    });
    rm.onOffer(offer(s));
    await until(() => declined() !== undefined);
    expect(declined()).toBe('volume_exists');
    expect(docker.volumes.has('ccrun-run2-data')).toBe(true); // never touched
  });

  it('declines when the slots are taken, and when draining', async () => {
    const rm = make(cfg({ RUNNER_SLOTS: '1' }));
    await startRun(rm);
    expect(rm.capacity()).toEqual({ slots: 0, memoryMb: 512 });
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
    });
    expect(c.req.env).toEqual({ APIFY_TOKEN: 'tok' });
    expect(rm.capacity()).toEqual({ slots: 1, memoryMb: 512 });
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
            { type: 'volume', source: 'ccrun-run1-abc', target: '/d' },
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
    expect(docker.containers.size).toBe(0);
    expect(docker.volumes.size).toBe(0);
    const done = sent.filter((m) => m.type === 'run_status').at(-1);
    expect(done.seq).toBe(2);
    expect(rm.capacity().slots).toBe(2); // the slot is free before the ack
    expect(rm.leases()).toHaveLength(1); // but the lease is listed until acked
    rm.onAck('run1', 2);
    expect(rm.leases()).toEqual([]);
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
    await until(() => statuses().includes('TIMED_OUT'));
    expect(docker.calls).toContain(`stopContainer c1 10`);
    expect(docker.containers.size).toBe(0);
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
    expect(docker.calls).toContain('killContainer c1');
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
            mounts: [{ type: 'volume', source: 'ccrun-run1-data', target: '/d' }],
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
    await until(() => sent.filter((m) => m.type === 'log').length >= 7);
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
    expect(docker.containers.size).toBe(0);
  });

  it('counts the memory of recovered containers, so a restart cannot over-commit', async () => {
    const old = make();
    await startRun(old);
    const rm = make();
    await rm.recover();
    expect(rm.capacity()).toEqual({ slots: 1, memoryMb: 1024 - 512 });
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
    expect(docker.calls).toContain('killContainer c1');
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
