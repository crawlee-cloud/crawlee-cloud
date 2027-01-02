/**
 * Runner protocol v2 in the API (RUNNER_PROTOCOL_V2=true; off by default).
 *
 * Routes (registered only when v2 is on):
 *   POST   /runners/enroll                       one-time token → runner id + pinned keys (no auth)
 *   GET    /runners/connect?workspace=&runner=   the runner's signed WebSocket (socket.ts)
 *   POST   /v2/runners/enrollment-tokens         admin: mint a one-time token (shown once)
 *   GET    /v2/runners                           admin: enrolled runners and their health
 *   DELETE /v2/runners/:runnerId                 admin: remove a runner (it stops for good)
 *
 * The first two sit outside /v2, where packages/runner-v2 expects them
 * (identity.ts, connection.ts): they are runner endpoints, not Apify's.
 *
 * Hosting (the state machine, dispatch, timers) runs on one API instance at
 * a time: the instance holding the LOCK_IDS.runnerV2Host advisory lock. The
 * others enroll and answer the admin routes from the database, and answer a
 * runner's connection with 503 + Retry-After, so the runner retries until it
 * reaches the host. Spreading one machine over several instances is future
 * work.
 */
import { createHash, randomBytes, type KeyObject } from 'node:crypto';
import type { FastifyInstance, FastifyPluginAsync } from 'fastify';
import websocket from '@fastify/websocket';
import type pg from 'pg';
import { nanoid } from 'nanoid';
import { z } from 'zod';
import { runnerHealth } from '@crawlee-cloud/runner-protocol';
import { config } from '../config.js';
import { pool, LOCK_IDS } from '../db/index.js';
import { redis } from '../storage/redis.js';
import { requireAdmin } from '../auth/middleware.js';
import { mintRunToken } from '../auth/run-tokens.js';
import { authorizeImageForUser } from '../lib/image-ownership.js';
import {
  ed25519PublicKey,
  isRawKey,
  newSigningSeed,
  rawPublicKey,
  signingKeyFromSeed,
  x25519PublicKey,
} from './crypto.js';
import {
  buildJobSpec,
  pinActorImage,
  type JobSpec,
  type PinnedImage,
  type RunForSpec,
} from './job-spec.js';
import { ImageResolveError, resolveImageDigest } from './image-resolve.js';
import { RunnerV2Host, SpecError } from './host.js';
import { serveRunnerSocket } from './socket.js';
import { maybeRetryRun } from './retry.js';
import { resolveSpecProxy } from './proxy.js';
import {
  kickWebhookDelivery,
  startWebhookDelivery,
  stopWebhookDelivery,
} from '../webhooks/delivery.js';

let activeHost: RunnerV2Host | null = null;
let signingKey: KeyObject | null = null;
let leaderClient: pg.PoolClient | null = null;
let retryTimer: NodeJS.Timeout | null = null;
let stopping = false;

/** The host, when this instance runs it. */
export function getActiveHost(): RunnerV2Host | null {
  return activeHost;
}

const MACHINE_ID_RE = /^[A-Za-z0-9._:-]{1,128}$/;
const DEFAULT_TOKEN_TTL_SECS = 15 * 60;
const TOKEN_PREFIX = 'ccrt_';
const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

// ── keys ─────────────────────────────────────────────────────────────────

/**
 * The job-spec signing key: RUNNER_V2_JOBSPEC_SIGNING_KEY, or (outside
 * production, where the config validator requires the variable) a key
 * generated once and kept in runner_v2_host, so every instance and restart
 * signs with the key runners pinned at enrollment.
 */
export async function loadSigningKey(db: Pick<pg.Pool, 'query'> = pool): Promise<KeyObject> {
  if (signingKey) return signingKey;
  if (config.runnerV2JobSpecSigningKey) {
    signingKey = signingKeyFromSeed(config.runnerV2JobSpecSigningKey);
    return signingKey;
  }
  await db.query(
    `INSERT INTO runner_v2_host (key, value) VALUES ('jobspec_signing_seed', $1)
     ON CONFLICT (key) DO NOTHING`,
    [JSON.stringify(newSigningSeed())]
  );
  const r = await db.query<{ value: string }>(
    `SELECT value FROM runner_v2_host WHERE key = 'jobspec_signing_seed'`
  );
  signingKey = signingKeyFromSeed(r.rows[0]!.value);
  return signingKey;
}

/** Tests only: forget the cached key. */
export function _resetRunnerV2ForTests(): void {
  signingKey = null;
}

// ── job specs ────────────────────────────────────────────────────────────

/** Builds the spec of one offer from the run and actor rows (job-spec.ts). */
export async function buildSpecFromDb(
  runId: string,
  epoch: number,
  runnerId: string
): Promise<JobSpec> {
  const r = await pool.query<
    RunForSpec & {
      status: string;
      actor_name: string;
      default_run_options: {
        image?: string;
        imageDigest?: string;
        imageId?: string;
        envVars?: Record<string, string>;
      } | null;
    }
  >(
    `SELECT r.id, r.actor_id, r.user_id, r.status, r.default_dataset_id,
            r.default_key_value_store_id, r.default_request_queue_id,
            r.timeout_secs, r.memory_mbytes, a.default_run_options, a.name AS actor_name
       FROM runs r JOIN actors a ON a.id = r.actor_id
      WHERE r.id = $1`,
    [runId]
  );
  const row = r.rows[0];
  if (!row) throw new SpecError('the run or its actor no longer exists', true);
  if (row.status !== 'READY') throw new SpecError(`the run is ${row.status}`, true);
  if (!row.user_id) throw new SpecError('the run has no owner; cannot issue a run token', true);
  const pin = pinActorImage(
    row.default_run_options,
    config.imageRegistry
      ? `${config.imageRegistry.replace(/\/+$/, '')}/actor-${row.actor_name}:latest`
      : undefined
  );
  let image: PinnedImage;
  if (!('error' in pin)) {
    image = pin;
  } else if (pin.unpinned) {
    // a tag: resolve it to the digest it names now, and sign that (image-resolve.ts)
    try {
      const digest = await resolveImageDigest(pin.unpinned.image);
      image = { ref: pin.unpinned.ref, digest, source: 'registry', policyRef: pin.unpinned.image };
    } catch (err) {
      if (err instanceof ImageResolveError) {
        throw new SpecError(
          `the actor's image is not pinned and its digest could not be resolved (${err.message}); push the actor with crc push`,
          true
        );
      }
      throw err;
    }
  } else {
    throw new SpecError(pin.error, true);
  }
  // the same ownership rule as the v1 runner's claim-time check (image-guard.ts)
  const auth = await authorizeImageForUser(row.user_id, image.policyRef);
  if (!auth.ok) throw new SpecError(`Image not allowed: ${auth.body.error.message}`, true);
  const runtimeJson = await redis.get(`run:${runId}:envVars`);
  const runtimeEnv = runtimeJson ? (JSON.parse(runtimeJson) as Record<string, string>) : {};
  const proxy = await resolveSpecProxy(pool, row.actor_id, row.user_id);
  const token = await mintRunToken(row);
  const { spec, blocked } = buildJobSpec({
    run: row,
    epoch,
    workspaceId: config.runnerV2WorkspaceId,
    runnerId,
    image,
    token,
    apiBaseUrl: config.runnerV2ActorApiUrl!,
    actorEnv: row.default_run_options?.envVars ?? {},
    runtimeEnv,
    defaultMemoryMb: 1024,
    now: Date.now(),
    proxy: proxy.proxy,
  });
  // the source, never the value, as the v1 runner logs it
  await lifecycle(
    runId,
    proxy.proxy ? 'INFO' : 'WARN',
    proxy.proxy
      ? `Proxy credentials: ${proxy.source} (through the runner's proxy gateway)`
      : proxy.unusable
        ? `The ${proxy.unusable} proxy password has characters Apify Proxy credentials cannot carry (":", "@", spaces or non-ASCII); the run has no proxy.`
        : 'No proxy password configured (actor/user/platform). Actor inputs using useApifyProxy=true will fail at runtime.'
  );
  if (blocked.length > 0) {
    await lifecycle(
      runId,
      'WARN',
      `Ignored environment variables reserved for the platform or not valid names: ${blocked.sort().join(', ')}`
    );
  }
  return spec;
}

/** One line in the run's log (same shape as the v1 runner's lifecycle lines); best effort. */
async function lifecycle(runId: string, level: string, message: string): Promise<void> {
  const entry = JSON.stringify({ timestamp: new Date().toISOString(), level, message });
  await redis.rpush(`logs:${runId}`, entry).catch(() => 0);
  await redis.expire(`logs:${runId}`, 86400).catch(() => 0);
}

// ── hosting ──────────────────────────────────────────────────────────────

/**
 * Starts hosting once this instance holds the host lock; retries every 10 s
 * while another instance holds it. No-op when v2 is off.
 */
export async function startRunnerV2Host(
  overrides: { loopMs?: number; wakeMs?: number } = {}
): Promise<void> {
  if (!config.runnerProtocolV2) return;
  stopping = false;
  // every instance sends due webhook deliveries (the claim is race-free, v1
  // runners' processors included), so a v2-only install delivers them too
  startWebhookDelivery();
  const key = await loadSigningKey();
  const tryLead = async (): Promise<void> => {
    retryTimer = null;
    if (stopping || activeHost) return;
    let client: pg.PoolClient | null = null;
    try {
      client = await pool.connect();
      const got = await client.query<{ ok: boolean }>(
        'SELECT pg_try_advisory_lock($1::bigint) AS ok',
        [LOCK_IDS.runnerV2Host]
      );
      if (!got.rows[0]?.ok) {
        client.release();
        client = null;
      } else {
        leaderClient = client;
        // losing the session loses the lock: stop hosting, then try again
        client.on('error', () => void demote());
        const host = await RunnerV2Host.load({
          db: pool,
          redis,
          signingKey: key,
          buildSpec: buildSpecFromDb,
          defaultMemoryMb: 1024,
          onWebhooksQueued: () => void kickWebhookDelivery(),
          onRunFailed: async (runId, opts) => {
            const retryId = await maybeRetryRun(pool, runId, opts);
            if (retryId) {
              console.log(`[runner-v2] run ${runId} failed; retry scheduled as ${retryId}`);
              await redis.publish('run:new', retryId).catch(() => 0);
            }
          },
          ...(overrides.loopMs ? { loopMs: overrides.loopMs } : {}),
          ...(overrides.wakeMs ? { wakeMs: overrides.wakeMs } : {}),
        });
        activeHost = host;
        host.start();
        subscribe(host);
        console.log('[runner-v2] hosting runner protocol v2 on this instance');
        return;
      }
    } catch (err) {
      console.error(`[runner-v2] could not start hosting: ${(err as Error).message}`);
      if (client) client.release(err as Error);
      leaderClient = null;
    }
    if (!stopping) retryTimer = setTimeout(() => void tryLead(), 10_000);
  };
  await tryLead();
}

let subscriber: ReturnType<typeof redis.duplicate> | null = null;

/** `run:new` wakes the dispatcher, `run:abort` stops a run at once (the reconcile loop covers a lost message). */
function subscribe(host: RunnerV2Host): void {
  try {
    subscriber = redis.duplicate();
    subscriber.on('error', () => {});
    void subscriber.subscribe('run:new', 'run:abort').catch(() => {});
    subscriber.on('message', (channel: string, runId: string) => {
      if (activeHost !== host) return;
      if (channel === 'run:new') void host.feed().catch(() => 0);
      else void host.dispatch({ type: 'api.abort', runId });
    });
  } catch {
    subscriber = null;
  }
}

async function demote(): Promise<void> {
  const host = activeHost;
  activeHost = null;
  if (subscriber) {
    subscriber.disconnect();
    subscriber = null;
  }
  if (host) await host.stop().catch(() => {});
  const c = leaderClient;
  leaderClient = null;
  if (c) {
    try {
      await c.query('SELECT pg_advisory_unlock($1::bigint)', [LOCK_IDS.runnerV2Host]);
      c.release();
    } catch (err) {
      c.release(err as Error);
    }
  }
  if (!stopping) retryTimer = setTimeout(() => void startRunnerV2Host(), 10_000);
}

/** Stops hosting (graceful shutdown): closes runner sockets, saves the state, frees the lock. */
export async function stopRunnerV2Host(): Promise<void> {
  stopping = true;
  if (retryTimer) clearTimeout(retryTimer);
  retryTimer = null;
  await demote();
  await stopWebhookDelivery();
}

// ── routes ───────────────────────────────────────────────────────────────

const EnrollSchema = z.object({
  token: z.string().min(1).max(256),
  signingKey: z.string(),
  encryptionKey: z.string(),
  name: z.string().max(128).optional(),
  machineId: z.string().regex(MACHINE_ID_RE).optional(),
});

const MintSchema = z
  .object({
    name: z.string().min(1).max(128).optional(),
    machineId: z.string().regex(MACHINE_ID_RE).optional(),
    expiresInSecs: z
      .number()
      .int()
      .min(60)
      .max(7 * 24 * 3600)
      .optional(),
  })
  .strict();

const refuse = (type: string, message: string) => ({ error: { type, message } });

/** Registers the v2 routes (call only when RUNNER_PROTOCOL_V2 is on). */
export async function registerRunnerV2Routes(app: FastifyInstance): Promise<void> {
  await app.register(runnerV2Plugin);
}

const runnerV2Plugin: FastifyPluginAsync = async (fastify) => {
  await fastify.register(websocket, { options: { maxPayload: 256 * 1024 } });

  fastify.post('/runners/enroll', async (request, reply) => {
    const parsed = EnrollSchema.safeParse(request.body);
    if (!parsed.success) {
      reply.status(400);
      return refuse('invalid-input', 'Expected token, signingKey, encryptionKey, name, machineId');
    }
    const body = parsed.data;
    try {
      if (!isRawKey(body.signingKey) || !isRawKey(body.encryptionKey)) throw new Error('raw');
      ed25519PublicKey(body.signingKey);
      x25519PublicKey(body.encryptionKey);
    } catch {
      reply.status(400);
      return refuse(
        'invalid-input',
        'signingKey and encryptionKey must be raw 32-byte keys (base64)'
      );
    }
    const key = await loadSigningKey();
    const answer = (runnerId: string) => ({
      data: {
        workspaceId: config.runnerV2WorkspaceId,
        runnerId,
        jobSpecSigningKey: rawPublicKey(key),
      },
    });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const t = await client.query<{
        id: string;
        machine_id: string | null;
        name: string | null;
        expired: boolean;
        runner_id: string | null;
      }>(
        `SELECT id, machine_id, name, expires_at <= NOW() AS expired, runner_id
           FROM runner_v2_enroll_tokens WHERE token_sha256 = $1 FOR UPDATE`,
        [sha256(body.token)]
      );
      const tok = t.rows[0];
      if (!tok) {
        await client.query('ROLLBACK');
        reply.status(401);
        return refuse('invalid-token', 'Unknown enrollment token.');
      }
      if (tok.runner_id) {
        // spent: the same keys again are a retry after a lost answer, and get the same runner
        const same = await client.query<{ id: string }>(
          `SELECT id FROM runner_v2_runners
            WHERE id = $1 AND signing_key = $2 AND encryption_key = $3 AND removed_at IS NULL`,
          [tok.runner_id, body.signingKey, body.encryptionKey]
        );
        await client.query('ROLLBACK');
        if (same.rows[0]) {
          reply.status(201);
          return answer(same.rows[0].id);
        }
        reply.status(401);
        return refuse('invalid-token', 'This enrollment token was already used.');
      }
      if (tok.expired) {
        await client.query('ROLLBACK');
        reply.status(401);
        return refuse('invalid-token', 'This enrollment token has expired.');
      }
      if (tok.machine_id && tok.machine_id !== body.machineId) {
        await client.query('ROLLBACK');
        reply.status(403);
        return refuse(
          'machine-id-mismatch',
          'This enrollment token is bound to another machine (RUNNER_MACHINE_ID).'
        );
      }
      const runnerId = nanoid();
      await client.query(
        `INSERT INTO runner_v2_runners (id, name, machine_id, signing_key, encryption_key, token_id)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [
          runnerId,
          tok.name ?? body.name ?? null,
          body.machineId ?? null,
          body.signingKey,
          body.encryptionKey,
          tok.id,
        ]
      );
      await client.query(
        `UPDATE runner_v2_enroll_tokens SET used_at = NOW(), runner_id = $2 WHERE id = $1`,
        [tok.id, runnerId]
      );
      await client.query('COMMIT');
      reply.status(201);
      return answer(runnerId);
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }
  });

  fastify.get<{ Querystring: { workspace?: string; runner?: string } }>(
    '/runners/connect',
    {
      websocket: true,
      // refusals go out as plain HTTP answers, before the upgrade
      preValidation: async (request, reply) => {
        if (!activeHost) {
          reply.header('retry-after', '30').status(503);
          return reply.send(refuse('unavailable', 'This API instance does not host runners.'));
        }
        const { workspace, runner } = request.query;
        if (workspace !== config.runnerV2WorkspaceId || typeof runner !== 'string' || !runner) {
          reply.status(404);
          return reply.send(refuse('record-not-found', 'Unknown runner.'));
        }
        const r = await pool.query<{ id: string }>(
          'SELECT id FROM runner_v2_runners WHERE id = $1',
          [runner]
        );
        if (!r.rows[0]) {
          reply.status(404);
          return reply.send(refuse('record-not-found', 'Unknown runner.'));
        }
      },
    },
    async (socket, request) => {
      const host = activeHost;
      const runnerId = request.query.runner!;
      const r = await pool.query<{
        id: string;
        signing_key: string;
        encryption_key: string;
        removed_at: Date | null;
      }>(
        'SELECT id, signing_key, encryption_key, removed_at FROM runner_v2_runners WHERE id = $1',
        [runnerId]
      );
      const row = r.rows[0];
      if (!host || !row) return socket.close(1013, 'try again');
      // removed in the dashboard: 4403 makes the runner stop for good and remove its containers
      if (row.removed_at) return socket.close(4403, 'runner removed');
      serveRunnerSocket(
        host,
        socket,
        { id: row.id, signingKey: row.signing_key, encryptionKey: row.encryption_key },
        config.runnerV2WorkspaceId
      );
    }
  );

  await fastify.register(async (admin) => {
    admin.addHook('preHandler', requireAdmin);

    admin.post('/v2/runners/enrollment-tokens', async (request, reply) => {
      const body = MintSchema.parse(request.body ?? {});
      const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
      const ttl = body.expiresInSecs ?? DEFAULT_TOKEN_TTL_SECS;
      const r = await pool.query<{ id: string; expires_at: Date }>(
        `INSERT INTO runner_v2_enroll_tokens (id, token_sha256, machine_id, name, created_by, expires_at)
         VALUES ($1, $2, $3, $4, $5, NOW() + make_interval(secs => $6))
         RETURNING id, expires_at`,
        [nanoid(), sha256(token), body.machineId ?? null, body.name ?? null, request.user!.id, ttl]
      );
      reply.status(201);
      return {
        data: {
          id: r.rows[0]!.id,
          // shown once: only its hash is stored
          token,
          machineId: body.machineId ?? null,
          name: body.name ?? null,
          expiresAt: r.rows[0]!.expires_at,
        },
      };
    });

    admin.get('/v2/runners', async () => {
      const r = await pool.query<{
        id: string;
        name: string | null;
        machine_id: string | null;
        enrolled_at: Date;
        removed_at: Date | null;
        removed_reason: string | null;
      }>(
        `SELECT id, name, machine_id, enrolled_at, removed_at, removed_reason
           FROM runner_v2_runners ORDER BY enrolled_at DESC`
      );
      const host = activeHost;
      const now = Date.now();
      const items = r.rows.map((row) => {
        const rec = host?.state.runners[row.id];
        return {
          id: row.id,
          name: row.name,
          machineId: row.machine_id,
          enrolledAt: row.enrolled_at,
          removedAt: row.removed_at,
          removedReason: row.removed_reason,
          status: row.removed_at
            ? 'REMOVED'
            : rec && host
              ? runnerHealth(rec, now, host.state.config)
              : 'UNKNOWN',
          connected: !!rec?.connectionId,
          capacity: rec?.capacity ?? null,
          mode: rec?.mode ?? null,
          lastSeenAt: rec?.lastSeenAt ? new Date(rec.lastSeenAt).toISOString() : null,
          activeRuns: host?.activeRunsOf(row.id).map((run) => run.id) ?? [],
        };
      });
      return { data: { total: items.length, items } };
    });

    admin.delete<{ Params: { runnerId: string } }>(
      '/v2/runners/:runnerId',
      async (request, reply) => {
        const { runnerId } = request.params;
        const host = activeHost;
        if (!host) {
          reply.status(503);
          return refuse('unavailable', 'This API instance does not host runners; try again.');
        }
        const exists = await pool.query('SELECT 1 FROM runner_v2_runners WHERE id = $1', [
          runnerId,
        ]);
        if (!exists.rows[0]) {
          reply.status(404);
          return refuse('record-not-found', 'Runner not found');
        }
        const busy = () => {
          reply.status(409);
          return refuse(
            'runner-busy',
            'The runner is running or has been offered a run; drain it or wait for its runs to end.'
          );
        };
        if (host.activeRunsOf(runnerId).some((run) => run.status !== 'LOST')) return busy();
        // recorded first, so a reconnect in between is refused too
        await pool.query(
          `UPDATE runner_v2_runners SET removed_at = NOW(), removed_reason = 'removed by an admin'
            WHERE id = $1 AND removed_at IS NULL`,
          [runnerId]
        );
        const res = await host.removeRunner(runnerId);
        if (res.rejection?.code === 'runner_busy') {
          // offered a run in between: keep it, the reconcile loop removes it once it is free
          return busy();
        }
        reply.status(204);
        return reply.send();
      }
    );
  });
};
