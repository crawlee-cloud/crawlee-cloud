/** The whole path over a real socket: enroll, sign in, take an offer, run it on a fake Docker, report. */
import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { RunnerConnection } from '../src/connection.js';
import { loadOrEnroll } from '../src/identity.js';
import type { JobSpec } from '../src/jobSpec.js';
import { RunManager } from '../src/runManager.js';
import { FakeDocker } from './fakeDocker.js';
import { startFakeApi, type FakeApi } from './fakeApi.js';
import { newSigner, seal } from './seal.js';

let api: FakeApi;
const signer = newSigner();
const DIGEST = `sha256:${'a'.repeat(64)}`;
const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 5));
  }
};
beforeEach(async () => {
  api = await startFakeApi();
  api.jobSpecSigningKey = signer.publicKey;
});
afterEach(async () => api.close());

it('reports real capacity and leases, runs an offered run and reports it done', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'runner-v2-x-'));
  const cfg = loadConfig({
    RUNNER_API_URL: api.url,
    RUNNER_DATA_DIR: dir,
    RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*',
    RUNNER_MEMORY_MB: '2048',
    RUNNER_SLOTS: '3',
    RUNNER_ENROLL_TOKEN: 't',
  });
  const id = await loadOrEnroll(cfg);
  expect(id.jobSpecSigningKey).toBe(signer.publicKey);
  const docker = new FakeDocker();
  docker.pullResult = (ref) => ({ id: 'i', repoDigests: [ref], repoTags: [] });
  const runs = new RunManager(cfg, id, docker, () => {}, {
    log: () => {},
    timing: { logFlushMs: 10 },
  });
  let renewals = 0;
  const renewed = runs.renewed.bind(runs);
  runs.renewed = () => {
    renewals += 1;
    renewed();
  };
  const conn = new RunnerConnection(cfg, id, { log: () => {}, metricsMs: 40, runs });
  void conn.start();
  await until(() => api.frames.some((f) => f.type === 'hello'));
  expect(api.frames.find((f) => f.type === 'hello')).toMatchObject({
    capacity: { slots: 3, memoryMb: 2048 },
    leases: [],
  });
  await until(() => conn.connected);

  const spec: JobSpec = {
    v: 1,
    runId: 'run9',
    epoch: 2,
    workspaceId: id.workspaceId,
    runnerId: id.runnerId,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    image: { ref: 'ghcr.io/acme/a', digest: DIGEST, source: 'registry' },
    container: { image: `ghcr.io/acme/a@${DIGEST}` },
    memoryMb: 1024,
    timeoutSecs: null,
    env: {},
    input: null,
    storageMode: 'x',
  };
  const sock = api.sockets[0];
  sock.send(
    JSON.stringify({
      type: 'offer',
      runId: 'run9',
      epoch: 2,
      leaseTtlMs: 180_000,
      jobSpec: seal(spec, signer, id.encryptionKey, { runId: 'run9', epoch: 2 }),
    })
  );
  await until(() => api.frames.some((f) => f.type === 'run_status' && f.status === 'RUNNING'));
  expect(api.frames.some((f) => f.type === 'accept')).toBe(true);
  expect(docker.calls).toEqual([]); // not before the ack
  sock.send(JSON.stringify({ type: 'ack', runId: 'run9', seq: 1 }));
  await until(() => docker.calls.some((c) => c.startsWith('startContainer')));
  // metrics list the lease, and the total capacity (the API subtracts its own leases)
  await until(() =>
    api.frames.some(
      (f) =>
        f.type === 'metrics' &&
        JSON.stringify(f.leases) === '[{"runId":"run9","epoch":2}]' &&
        JSON.stringify(f.capacity) === '{"slots":3,"memoryMb":2048}'
    )
  );
  expect(renewals).toBeGreaterThanOrEqual(2); // the welcome, then each metrics frame that went out
  docker.emit(docker.first, 'stdout', 'hi\n');
  await until(() => api.frames.some((f) => f.type === 'log' && f.data === 'hi\n'));
  docker.finish(docker.first, 0);
  await until(() => api.frames.some((f) => f.type === 'run_status' && f.status === 'SUCCEEDED'));

  // a drain with nothing running is answered at once; with a run, only after it ends
  sock.send(JSON.stringify({ type: 'drain' }));
  await until(() => api.frames.some((f) => f.type === 'drained'));
  conn.stop();
});

it('replays the last status after a reconnect', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'runner-v2-y-'));
  const cfg = loadConfig({
    RUNNER_API_URL: api.url,
    RUNNER_DATA_DIR: dir,
    RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*',
    RUNNER_SLOTS: '1',
    RUNNER_ENROLL_TOKEN: 't',
  });
  const id = await loadOrEnroll(cfg);
  const docker = new FakeDocker();
  const runs = new RunManager(cfg, id, docker, () => {}, { log: () => {} });
  const conn = new RunnerConnection(cfg, id, {
    log: () => {},
    runs,
    backoff: { baseMs: 10, maxMs: 20, slowMs: 30 },
  });
  void conn.start();
  await until(() => conn.connected);
  const spec: JobSpec = {
    v: 1,
    runId: 'r',
    epoch: 1,
    workspaceId: id.workspaceId,
    runnerId: id.runnerId,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    image: { ref: 'ghcr.io/acme/a', digest: DIGEST, source: 'registry' },
    container: { image: `ghcr.io/acme/a@${DIGEST}` },
    memoryMb: 128,
    timeoutSecs: null,
    env: {},
    input: null,
    storageMode: 'x',
  };
  api.sockets[0].send(
    JSON.stringify({
      type: 'offer',
      runId: 'r',
      epoch: 1,
      leaseTtlMs: 1000,
      jobSpec: seal(spec, signer, id.encryptionKey, { runId: 'r', epoch: 1 }),
    })
  );
  await until(() => api.frames.some((f) => f.type === 'run_status'));
  api.frames.length = 0;
  api.sockets[0].terminate();
  await until(() => api.frames.some((f) => f.type === 'run_status' && f.seq === 1));
  expect(api.frames.find((f) => f.type === 'hello')).toMatchObject({
    leases: [{ runId: 'r', epoch: 1 }],
  });
  conn.stop();
});
