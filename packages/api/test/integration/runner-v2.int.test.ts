/**
 * Runner protocol v2 host (src/runner-v2/) against a real database, Redis and
 * S3, with the real runner: packages/runner-v2's own enrollment
 * (loadOrEnroll), connection (RunnerConnection) and run manager (RunManager)
 * talk to the API over a real socket; only Docker is the runner's in-memory
 * fake. So what is tested is what a deployed v2 runner does.
 */
import { mkdtemp } from 'node:fs/promises';
import { networkInterfaces, tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FastifyInstance } from 'fastify';
import WebSocket from 'ws';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
} from './setup.js';
import { loadConfig } from '../../../runner-v2/src/config.js';
import { RunnerConnection } from '../../../runner-v2/src/connection.js';
import { loadOrEnroll, rawPublicKey, type Identity } from '../../../runner-v2/src/identity.js';
import { RunManager } from '../../../runner-v2/src/runManager.js';
import { FakeDocker } from '../../../runner-v2/test/fakeDocker.js';
import { getRun } from '@crawlee-cloud/runner-protocol';
import { pool } from '../../src/db/index.js';
import { redis } from '../../src/storage/redis.js';
import { createToken } from '../../src/auth/index.js';
import * as v2 from '../../src/runner-v2/index.js';
import { rawPublicKey as hostRawKey } from '../../src/runner-v2/crypto.js';

const DIGEST = `sha256:${'b'.repeat(64)}`;
const TAG_DIGEST = `sha256:${'d'.repeat(64)}`;
/** A fake OCI registry (bearer-token auth) the API resolves tags against. */
const REGISTRY = '127.0.0.1:3172';

// before any import reads the config (imports are hoisted above plain statements)
vi.hoisted(() => {
  process.env.RUNNER_PROTOCOL_V2 = 'true';
  process.env.RUNNER_V2_ACTOR_API_URL = 'http://actor-api.test:3000';
  process.env.RUNNER_V2_INSECURE_REGISTRIES = '127.0.0.1:3172';
  // the webhook receiver below listens on this machine's private address
  // (loopback is never allowed for webhooks)
  process.env.WEBHOOK_ALLOW_PRIVATE_CIDRS = '10.0.0.0/8,172.16.0.0/12,192.168.0.0/16';
});

function listen(server: Server, port = 0, host = '127.0.0.1'): Promise<number> {
  return new Promise((resolve) =>
    server.listen(port, host, () => resolve((server.address() as AddressInfo).port))
  );
}

/** A private (RFC 1918) IPv4 address of this machine, for the webhook receiver. */
const PRIVATE_IP = Object.values(networkInterfaces())
  .flat()
  .find(
    (a) =>
      a &&
      a.family === 'IPv4' &&
      !a.internal &&
      /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(a.address)
  )?.address;

const until = async (f: () => boolean | Promise<boolean>, ms = 10_000): Promise<void> => {
  const end = Date.now() + ms;
  while (!(await f())) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe('runner protocol v2 host (integration)', () => {
  let app: FastifyInstance;
  let url: string;
  let adminToken: string;
  let userToken: string;
  const stops: Array<() => void> = [];
  const hooks: Array<{ body: Record<string, unknown> }> = [];
  let receiverUrl = '';
  const receiver = createServer((req: IncomingMessage, res) => {
    let data = '';
    req.on('data', (c: Buffer) => (data += c.toString()));
    req.on('end', () => {
      hooks.push({ body: JSON.parse(data) as Record<string, unknown> });
      res.writeHead(200).end('thanks');
    });
  });
  const registry = createServer((req, res) => {
    if (req.url?.startsWith('/token')) {
      res.writeHead(200, { 'content-type': 'application/json' }).end('{"token":"T1"}');
    } else if (req.url === '/v2/acme/a/manifests/1' && req.headers.authorization === 'Bearer T1') {
      res.writeHead(200, { 'docker-content-digest': TAG_DIGEST }).end('{}');
    } else if (req.url === '/v2/acme/a/manifests/1') {
      res
        .writeHead(401, {
          'www-authenticate': `Bearer realm="http://${REGISTRY}/token",service="fake",scope="repository:acme/a:pull"`,
        })
        .end();
    } else {
      res.writeHead(404).end();
    }
  });

  beforeAll(async () => {
    if (PRIVATE_IP)
      receiverUrl = `http://${PRIVATE_IP}:${await listen(receiver, 0, PRIVATE_IP)}/hook`;
    await listen(registry, 3172);
    await ensureS3Bucket();
    app = await createTestApp({ runnerV2: true });
    await runMigrations();
    await pool.query(`DELETE FROM runner_v2_host WHERE key = 'state'`);
    await pool.query('DELETE FROM runner_v2_runners; DELETE FROM runner_v2_enroll_tokens');
    await app.listen({ port: 0, host: '127.0.0.1' });
    url = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
    await v2.startRunnerV2Host({ loopMs: 100, wakeMs: 500 });
    expect(v2.getActiveHost()).not.toBeNull();
  });

  afterEach(async () => {
    for (const s of stops.splice(0)) s();
    await cleanDatabase();
  });

  afterAll(async () => {
    await v2.stopRunnerV2Host();
    await app.close();
    receiver.close();
    registry.close();
  });

  const users = async () => {
    const admin = await createTestUser('v2-admin@test.local', 'pw-admin-123');
    await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [admin.userId]);
    adminToken = createToken({ userId: admin.userId, email: 'v2-admin@test.local', role: 'admin' });
    ({ token: userToken } = await createTestUser('v2-user@test.local', 'pw-user-1234'));
  };

  const mint = async (body: Record<string, unknown> = {}, token = adminToken) =>
    app.inject({
      method: 'POST',
      url: '/v2/runners/enrollment-tokens',
      headers: { authorization: `Bearer ${token}` },
      payload: body,
    });

  const runnerCfg = async (token: string, extra: Record<string, string> = {}) =>
    loadConfig({
      RUNNER_API_URL: url,
      RUNNER_DATA_DIR: await mkdtemp(join(tmpdir(), 'rv2-host-')),
      RUNNER_ALLOWED_IMAGES: `ghcr.io/acme/*,${REGISTRY}/acme/*`,
      RUNNER_ENROLL_TOKEN: token,
      RUNNER_MEMORY_MB: '4096',
      ...extra,
    });

  /** A runner that enrolled and signed in (RUNNER_SLOTS 1, fake Docker). */
  const startRunner = async () => {
    const t = (await mint({ name: 'box-1' })).json().data.token as string;
    const cfg = await runnerCfg(t, { RUNNER_SLOTS: '1' });
    const id = await loadOrEnroll(cfg);
    const docker = new FakeDocker();
    docker.pullResult = (ref) => ({ id: 'img', repoDigests: [ref], repoTags: [] });
    const dbg = process.env.RV2_DEBUG ? (m: string) => console.log('[runner]', m) : () => {};
    const runs = new RunManager(cfg, id, docker, () => {}, {
      log: dbg,
      timing: { logFlushMs: 10 },
    });
    const conn = new RunnerConnection(cfg, id, { log: dbg, runs, metricsMs: 200 });
    void conn.start();
    stops.push(() => {
      conn.stop();
      runs.dispose();
    });
    await until(() => conn.connected);
    return { id, docker, conn, runs };
  };

  const startRun = async (dro: Record<string, unknown>, extra: Record<string, unknown> = {}) => {
    const actor = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: { authorization: `Bearer ${userToken}` },
      payload: { name: `v2-actor-${Date.now()}`, defaultRunOptions: dro, ...extra },
    });
    expect(actor.statusCode).toBe(201);
    lastActorId = actor.json().data.id as string;
    const run = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actor.json().data.id}/runs`,
      headers: { authorization: `Bearer ${userToken}` },
      payload: { hello: 'world' },
    });
    expect(run.statusCode).toBe(201);
    return run.json().data as { id: string; defaultDatasetId: string };
  };

  let lastActorId = '';

  const runRow = async (id: string) =>
    (
      await pool.query<{
        status: string;
        exit_code: number | null;
        status_message: string | null;
        dispatch_protocol: string | null;
        runner_id: string | null;
        started_at: Date | null;
        finished_at: Date | null;
      }>('SELECT * FROM runs WHERE id = $1', [id])
    ).rows[0]!;

  describe('enrollment', () => {
    it('mints tokens for admins only', async () => {
      await users();
      expect((await mint({}, userToken)).statusCode).toBe(403);
      const res = await mint({ name: 'box', expiresInSecs: 600 });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.token).toMatch(/^ccrt_/);
      expect((await mint({ bogus: 1 })).statusCode).toBe(400);
    });

    it('enrolls the real runner, pins the signing key, and replays a lost answer', async () => {
      await users();
      const t = (await mint()).json().data.token as string;
      const cfg = await runnerCfg(t);
      const id = await loadOrEnroll(cfg);
      const key = await v2.loadSigningKey();
      expect(id.workspaceId).toBe('default');
      expect(id.jobSpecSigningKey).toBe(hostRawKey(key));
      // the same keys again (a retry after a lost 201): the same runner
      const replay = await fetch(`${url}/runners/enroll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: t,
          signingKey: rawPublicKey(id.signingKey),
          encryptionKey: rawPublicKey(id.encryptionKey),
        }),
      });
      expect(replay.status).toBe(201);
      expect(((await replay.json()) as { data: { runnerId: string } }).data.runnerId).toBe(
        id.runnerId
      );
      // other keys with the spent token: refused
      const other = await fetch(`${url}/runners/enroll`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          token: t,
          signingKey: rawPublicKey(generateKeyPairSync('ed25519').publicKey),
          encryptionKey: rawPublicKey(generateKeyPairSync('x25519').publicKey),
        }),
      });
      expect(other.status).toBe(401);
    });

    it('refuses unknown and expired tokens, and a machine id other than the bound one', async () => {
      await users();
      await expect(loadOrEnroll(await runnerCfg('ccrt_nope'))).rejects.toMatchObject({
        fatal: true,
      });
      const bound = (await mint({ machineId: 'box-a' })).json().data.token as string;
      await expect(
        loadOrEnroll(await runnerCfg(bound, { RUNNER_MACHINE_ID: 'box-b' }))
      ).rejects.toThrow(/another machine/);
      const ok = await loadOrEnroll(await runnerCfg(bound, { RUNNER_MACHINE_ID: 'box-a' }));
      expect(ok.runnerId).toBeTruthy();
      const expiring = (await mint()).json().data.token as string;
      await pool.query(
        `UPDATE runner_v2_enroll_tokens SET expires_at = NOW() - interval '1 second'`
      );
      await expect(loadOrEnroll(await runnerCfg(expiring))).rejects.toThrow(/expired/);
    });
  });

  describe('connection', () => {
    const connectRaw = (runnerId: string) =>
      new WebSocket(
        `${url.replace('http', 'ws')}/runners/connect?workspace=default&runner=${runnerId}`
      );

    it('answers an unknown runner with 404 before the upgrade', async () => {
      const ws = connectRaw('nobody');
      const status = await new Promise<number>((resolve) => {
        ws.on('unexpected-response', (_req, res) => resolve(res.statusCode ?? 0));
        ws.on('open', () => resolve(101));
      });
      expect(status).toBe(404);
    });

    it('closes 4401 on a bad signature, signs in a good one with challenge → hello → welcome', async () => {
      await users();
      const t = (await mint()).json().data.token as string;
      const id: Identity = await loadOrEnroll(await runnerCfg(t));

      const bad = connectRaw(id.runnerId);
      const code = await new Promise<number>((resolve) => {
        bad.on('message', (d) => {
          const m = JSON.parse(String(d)) as { type: string; nonce: string };
          if (m.type !== 'challenge') return;
          const wrong = generateKeyPairSync('ed25519').privateKey;
          bad.send(
            JSON.stringify({
              type: 'hello',
              signature: sign(null, Buffer.from(m.nonce), wrong).toString('base64'),
              instanceId: 'i',
              capacity: { slots: 0, memoryMb: 1 },
              leases: [],
            })
          );
        });
        bad.on('close', (c) => resolve(c));
      });
      expect(code).toBe(4401);

      const cfg = await runnerCfg(t);
      const conn = new RunnerConnection(cfg, id, { log: () => {} });
      void conn.start();
      stops.push(() => conn.stop());
      await until(() => conn.connected);
      const list = await app.inject({
        method: 'GET',
        url: '/v2/runners',
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(list.json().data.items[0]).toMatchObject({
        id: id.runnerId,
        status: 'ONLINE',
        connected: true,
        capacity: { slots: 0 },
      });
    });

    it('stops a removed runner for good (4403)', async () => {
      await users();
      const t = (await mint()).json().data.token as string;
      const cfg = await runnerCfg(t);
      const id = await loadOrEnroll(cfg);
      const conn = new RunnerConnection(cfg, id, { log: () => {} });
      const finished = conn.start();
      stops.push(() => conn.stop());
      await until(() => conn.connected);
      const del = await app.inject({
        method: 'DELETE',
        url: `/v2/runners/${id.runnerId}`,
        headers: { authorization: `Bearer ${adminToken}` },
      });
      expect(del.statusCode).toBe(204);
      await expect(finished).resolves.toMatchObject({ fatal: true, permanent: true });
    });
  });

  describe('dispatch', () => {
    it('runs a READY run on a v2 runner and maps its statuses and logs to the run', async () => {
      await users();
      const { docker } = await startRunner();
      const run = await startRun({ image: 'ghcr.io/acme/a:1', imageDigest: DIGEST });

      await until(() => docker.calls.some((c) => c.startsWith('startContainer')));
      const running = await runRow(run.id);
      expect(running).toMatchObject({ status: 'RUNNING', dispatch_protocol: 'v2' });
      expect(running.runner_id).toBeTruthy();
      // the container got the platform environment with a live per-run token
      const req = [...docker.containers.values()][0]!.req;
      expect(req.image).toBe(`ghcr.io/acme/a@${DIGEST}`);
      const env = req.env;
      expect(env.APIFY_ACTOR_RUN_ID).toBe(run.id);
      expect(env.APIFY_DEFAULT_DATASET_ID).toBe(run.defaultDatasetId);
      expect(env.APIFY_API_BASE_URL).toBe('http://actor-api.test:3000');
      expect(env.APIFY_TOKEN).toMatch(/^cpr_/);
      const push = await app.inject({
        method: 'POST',
        url: `/v2/datasets/${run.defaultDatasetId}/items`,
        headers: { authorization: `Bearer ${env.APIFY_TOKEN}` },
        payload: [{ n: 1 }],
      });
      expect(push.statusCode).toBe(201);

      docker.emit(docker.first, 'stdout', 'hello from the actor\n');
      await until(async () =>
        (await redis.lrange(`logs:${run.id}`, 0, -1)).some((l) =>
          l.includes('hello from the actor')
        )
      );
      docker.finish(docker.first, 0);
      await until(async () => (await runRow(run.id)).status === 'SUCCEEDED');
      const done = await runRow(run.id);
      expect(done.exit_code).toBe(0);
      expect(done.finished_at).not.toBeNull();
      const tokens = await pool.query('SELECT 1 FROM run_tokens WHERE run_id = $1', [run.id]);
      expect(tokens.rowCount).toBe(0);
    });

    it('aborts a running run through the protocol', async () => {
      await users();
      const { docker, id } = await startRunner();
      const run = await startRun({ image: 'ghcr.io/acme/a:1', imageDigest: DIGEST });
      await until(() => docker.calls.some((c) => c.startsWith('startContainer')));
      const abort = await app.inject({
        method: 'POST',
        url: `/v2/actor-runs/${run.id}/abort`,
        headers: { authorization: `Bearer ${userToken}` },
      });
      expect(abort.json().data.status).toBe('ABORTED');
      // the runner is told, stops the container and reports; the machine's run ends ABORTED
      await until(() => docker.calls.some((c) => c.startsWith('stopContainer')));
      await until(() => getRun(v2.getActiveHost().state, run.id)?.status === 'ABORTED');
      expect(v2.getActiveHost().activeRunsOf(id.runnerId)).toEqual([]);
      expect((await runRow(run.id)).status).toBe('ABORTED');
    });

    it('resolves an unpinned tag to its digest in the registry, and runs that digest', async () => {
      await users();
      const { docker } = await startRunner();
      const run = await startRun({ image: `${REGISTRY}/acme/a:1` });
      await until(() => docker.calls.some((c) => c.startsWith('createContainer')));
      expect([...docker.containers.values()][0]!.req.image).toBe(
        `${REGISTRY}/acme/a@${TAG_DIGEST}`
      );
      docker.finish(docker.first, 0);
      await until(async () => (await runRow(run.id)).status === 'SUCCEEDED');
    });

    it('fails a run whose tag the registry does not know, without a container', async () => {
      await users();
      const { docker } = await startRunner();
      const run = await startRun({ image: `${REGISTRY}/acme/missing:1` });
      await until(async () => (await runRow(run.id)).status === 'FAILED');
      expect((await runRow(run.id)).status_message).toMatch(/not found in its registry/);
      expect(docker.calls.some((c) => c.startsWith('createContainer'))).toBe(false);
    });

    it.skipIf(!PRIVATE_IP)('delivers the terminal webhook itself, with no v1 runner', async () => {
      await users();
      const { docker } = await startRunner();
      hooks.length = 0;
      const run = await startRun({ image: 'ghcr.io/acme/a:1', imageDigest: DIGEST });
      const wh = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        headers: { authorization: `Bearer ${userToken}` },
        payload: {
          eventTypes: ['ACTOR.RUN.SUCCEEDED'],
          requestUrl: receiverUrl,
          condition: { actorId: lastActorId },
        },
      });
      expect(wh.statusCode).toBe(201);
      await until(() => docker.calls.some((c) => c.startsWith('startContainer')));
      docker.finish(docker.first, 0);
      await until(() => hooks.length > 0);
      expect(hooks[0].body).toMatchObject({
        eventType: 'ACTOR.RUN.SUCCEEDED',
        resource: { id: run.id, status: 'SUCCEEDED', exitCode: 0 },
      });
      await until(async () => {
        const d = await pool.query<{ status: string }>(
          'SELECT status FROM webhook_deliveries WHERE run_id = $1',
          [run.id]
        );
        return d.rows[0]?.status === 'DELIVERED';
      });
    });

    it('retries a failed run under the actor policy, and the retry runs on the v2 runner', async () => {
      await users();
      const { docker } = await startRunner();
      const run = await startRun(
        { image: 'ghcr.io/acme/a:1', imageDigest: DIGEST },
        { maxRetries: 1, retryDelaySecs: 1 }
      );
      await until(() => docker.calls.some((c) => c.startsWith('startContainer')));
      docker.finish(docker.first, 1);
      await until(async () => (await runRow(run.id)).status === 'FAILED');
      let retryId = '';
      await until(async () => {
        const r = await pool.query<{ id: string; retry_count: number }>(
          'SELECT id, retry_count FROM runs WHERE origin_run_id = $1',
          [run.id]
        );
        retryId = r.rows[0]?.id ?? '';
        return r.rows[0]?.retry_count === 1;
      });
      const created = () => docker.calls.filter((c) => c.startsWith('createContainer')).length;
      await until(
        () =>
          created() === 2 &&
          [...docker.containers.values()].some((c) => c.req.env.APIFY_ACTOR_RUN_ID === retryId),
        15_000
      );
      const second = [...docker.containers.entries()].find(
        ([, c]) => c.req.env.APIFY_ACTOR_RUN_ID === retryId
      )![0];
      await until(() => docker.calls.includes(`startContainer ${second}`));
      docker.finish(second, 0);
      await until(async () => (await runRow(retryId)).status === 'SUCCEEDED');
      // the retry is not retried again
      const all = await pool.query('SELECT 1 FROM runs WHERE origin_run_id = $1', [run.id]);
      expect(all.rowCount).toBe(1);
    });

    it('takes no run while no v2 runner is online', async () => {
      await users();
      const run = await startRun({ image: 'ghcr.io/acme/a:1', imageDigest: DIGEST });
      await new Promise((r) => setTimeout(r, 400));
      expect(await runRow(run.id)).toMatchObject({ status: 'READY', dispatch_protocol: null });
    });
  });
});
