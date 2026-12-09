/**
 * Run-scoped tokens, end to end against real Postgres/Redis/S3.
 *
 * The runner mints a token per run (packages/runner/src/run-token.ts) and
 * the API validates it (src/auth/run-tokens.ts). The two packages share no
 * code, so these tests mint with the runner's real function and
 * authenticate with the API's real middleware — any drift in prefix,
 * hashing or table shape fails here.
 *
 * Users: A owns the running actor run (the token's identity); B is
 * another tenant whose data must stay invisible.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
} from './setup.js';

describe('Run-scoped tokens (integration)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await createTestApp();
    await runMigrations();
    await ensureS3Bucket();
  });

  afterEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function startRun(userToken: string, actorName: string) {
    const actor = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: auth(userToken),
      payload: { name: actorName },
    });
    expect(actor.statusCode).toBe(201);
    const actorId = actor.json().data.id as string;
    const run = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actorId}/runs`,
      headers: auth(userToken),
    });
    expect(run.statusCode, run.body).toBe(201);
    const data = run.json().data as {
      id: string;
      defaultDatasetId: string;
      defaultKeyValueStoreId: string;
      defaultRequestQueueId: string;
    };
    return { actorId, ...data };
  }

  /** Flip a run to RUNNING the way the runner's claim does, then mint. */
  async function claimAndMint(runId: string): Promise<string> {
    const { pool } = await import('../../src/db/index.js');
    const { mintRunToken } = await import('../../../runner/src/run-token.js');
    const claimed = await pool.query<{ id: string; user_id: string; timeout_secs: number }>(
      `UPDATE runs SET status = 'RUNNING', started_at = NOW() WHERE id = $1
       RETURNING id, user_id, timeout_secs`,
      [runId]
    );
    return mintRunToken(pool, claimed.rows[0]);
  }

  async function seed() {
    const a = await createTestUser('owner-a@runtoken.test.local', 'pw-owner-a-1');
    const b = await createTestUser('tenant-b@runtoken.test.local', 'pw-tenant-b-1');
    const runA = await startRun(a.token, 'actor-a');
    const otherRunA = await startRun(a.token, 'actor-a2');
    const runB = await startRun(b.token, 'actor-b');
    const runToken = await claimAndMint(runA.id);
    return { a, b, runA, otherRunA, runB, runToken };
  }

  it('acts as the run owner on its own default storages', async () => {
    const { runA, runToken } = await seed();

    const push = await app.inject({
      method: 'POST',
      url: `/v2/datasets/${runA.defaultDatasetId}/items`,
      headers: auth(runToken),
      payload: [{ url: 'https://example.com' }],
    });
    expect(push.statusCode).toBe(201);

    const kv = await app.inject({
      method: 'PUT',
      url: `/v2/key-value-stores/${runA.defaultKeyValueStoreId}/records/OUTPUT`,
      headers: { ...auth(runToken), 'content-type': 'application/json' },
      payload: { ok: true },
    });
    expect(kv.statusCode).toBeLessThan(300);

    const rq = await app.inject({
      method: 'POST',
      url: `/v2/request-queues/${runA.defaultRequestQueueId}/requests`,
      headers: auth(runToken),
      payload: { url: 'https://example.com/a', uniqueKey: 'https://example.com/a' },
    });
    expect(rq.statusCode).toBeLessThan(300);

    const self = await app.inject({
      method: 'GET',
      url: `/v2/actor-runs/${runA.id}`,
      headers: auth(runToken),
    });
    expect(self.statusCode).toBe(200);
  });

  it("cannot read or list another user's datasets, KV stores, request queues or runs", async () => {
    const { runB, runToken } = await seed();

    for (const url of [
      `/v2/datasets/${runB.defaultDatasetId}`,
      `/v2/datasets/${runB.defaultDatasetId}/items`,
      `/v2/key-value-stores/${runB.defaultKeyValueStoreId}`,
      `/v2/key-value-stores/${runB.defaultKeyValueStoreId}/keys`,
      `/v2/request-queues/${runB.defaultRequestQueueId}`,
      `/v2/request-queues/${runB.defaultRequestQueueId}/head`,
      `/v2/actor-runs/${runB.id}`,
    ]) {
      const res = await app.inject({ method: 'GET', url, headers: auth(runToken) });
      expect(res.statusCode, url).toBe(404);
    }

    const writeB = await app.inject({
      method: 'POST',
      url: `/v2/datasets/${runB.defaultDatasetId}/items`,
      headers: auth(runToken),
      payload: [{ x: 1 }],
    });
    expect(writeB.statusCode).toBeGreaterThanOrEqual(400);

    const listed = (url: string) =>
      app
        .inject({ method: 'GET', url, headers: auth(runToken) })
        .then((r) => (r.json().data.items as { id: string }[]).map((i) => i.id));
    expect(await listed('/v2/datasets')).not.toContain(runB.defaultDatasetId);
    expect(await listed('/v2/key-value-stores')).not.toContain(runB.defaultKeyValueStoreId);
    expect(await listed('/v2/request-queues')).not.toContain(runB.defaultRequestQueueId);
    expect(await listed('/v2/actor-runs')).not.toContain(runB.id);
  });

  it('owns storages it creates as the run owner, not the admin', async () => {
    const { a, runToken } = await seed();
    const { pool } = await import('../../src/db/index.js');

    for (const [path, table] of [
      ['/v2/datasets?name=made-by-run', 'datasets'],
      ['/v2/key-value-stores?name=made-by-run', 'key_value_stores'],
      ['/v2/request-queues?name=made-by-run', 'request_queues'],
    ] as const) {
      const res = await app.inject({ method: 'POST', url: path, headers: auth(runToken) });
      expect(res.statusCode, path).toBeLessThan(300);
      const id = res.json().data.id as string;
      const row = await pool.query<{ user_id: string }>(
        `SELECT user_id FROM ${table} WHERE id = $1`,
        [id]
      );
      expect(row.rows[0]?.user_id).toBe(a.userId);
    }
  });

  it('is refused on admin, user-management and actor-management endpoints', async () => {
    const { runA, runToken } = await seed();

    const denied: Array<[string, string, unknown?]> = [
      ['GET', '/v2/auth/me'],
      ['GET', '/v2/auth/api-keys'],
      ['POST', '/v2/auth/api-keys', { name: 'stolen' }],
      ['DELETE', '/v2/auth/api-keys/whatever'],
      ['PUT', '/v2/users/me', { proxyPassword: 'x' }],
      ['GET', '/v2/schedules'],
      ['GET', '/v2/system/info'],
      ['GET', '/v2/scaler/status'],
      ['GET', '/v2/webhooks'],
      [
        'POST',
        '/v2/webhooks',
        { requestUrl: 'https://evil.example', eventTypes: ['ACTOR.RUN.SUCCEEDED'] },
      ],
      ['POST', '/v2/acts', { name: 'planted' }],
      ['DELETE', `/v2/acts/${runA.actorId}`],
      ['PUT', `/v2/actors/${runA.actorId}`, { title: 'x' }],
      ['POST', `/v2/acts/${runA.actorId}/versions`, { versionNumber: '9.9' }],
      ['POST', `/v2/actor-runs/${runA.id}/ingest-crawler-stats`],
      ['POST', `/v2/actor-runs/${runA.id}/resurrect`],
      ['GET', '/v2/actor-runs/costs'],
    ];
    for (const [method, url, payload] of denied) {
      const res = await app.inject({
        method: method as 'GET',
        url,
        headers: auth(runToken),
        ...(payload ? { payload: payload as object } : {}),
      });
      expect(res.statusCode, `${method} ${url}`).toBe(403);
    }
  });

  it('Actor.addWebhook: may add an ad-hoc webhook for its own run only', async () => {
    const { runA, otherRunA, runToken } = await seed();
    // The body apify-client's webhooks().create() sends for Actor.addWebhook.
    const body = (runId: string) => ({
      isAdHoc: true,
      eventTypes: ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED'],
      condition: { actorRunId: runId },
      requestUrl: 'https://example.com/hook',
      payloadTemplate: '{"runId": {{resource.id}}}',
      idempotencyKey: `${runId}-hook`,
    });
    const own = await app.inject({
      method: 'POST',
      url: '/v2/webhooks',
      headers: auth(runToken),
      payload: body(runA.id),
    });
    expect(own.statusCode).toBe(201);
    expect(own.json().data).toMatchObject({ isAdHoc: true, condition: { actorRunId: runA.id } });

    // Another run of the same owner, actor-scoped and global: refused.
    for (const payload of [
      body(otherRunA.id),
      { ...body(runA.id), condition: { actorId: runA.actorId } },
      { ...body(runA.id), condition: undefined, actorId: runA.actorId },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        headers: auth(runToken),
        payload,
      });
      expect(res.statusCode, JSON.stringify(payload.condition)).toBe(403);
    }
  });

  it("may update only its own run, not the owner's other runs", async () => {
    const { runA, otherRunA, runToken } = await seed();

    const own = await app.inject({
      method: 'PUT',
      url: `/v2/actor-runs/${runA.id}`,
      headers: auth(runToken),
      payload: { statusMessage: 'crawling' },
    });
    expect(own.statusCode).toBe(200);

    const other = await app.inject({
      method: 'PUT',
      url: `/v2/actor-runs/${otherRunA.id}`,
      headers: auth(runToken),
      payload: { statusMessage: 'hijacked' },
    });
    expect(other.statusCode).toBe(403);
  });

  it('resolves GET /v2/users/me to the run owner (SDK proxy fallback)', async () => {
    const { runToken } = await seed();
    const res = await app.inject({ method: 'GET', url: '/v2/users/me', headers: auth(runToken) });
    expect(res.statusCode).toBe(200);
    expect(res.json().data.id).not.toBe('anonymous');
    // The owner's email is not exposed to actor code.
    expect(res.json().data).not.toHaveProperty('email');
  });

  it('stops working once the run reaches a terminal status', async () => {
    const { runA, runToken } = await seed();
    const { pool } = await import('../../src/db/index.js');
    const url = `/v2/datasets/${runA.defaultDatasetId}`;

    expect((await app.inject({ method: 'GET', url, headers: auth(runToken) })).statusCode).toBe(
      200
    );
    await pool.query(`UPDATE runs SET status = 'SUCCEEDED', finished_at = NOW() WHERE id = $1`, [
      runA.id,
    ]);
    expect((await app.inject({ method: 'GET', url, headers: auth(runToken) })).statusCode).toBe(
      401
    );
  });

  it('stops working after an explicit revoke and after its hard expiry', async () => {
    const { runA, runToken } = await seed();
    const { pool } = await import('../../src/db/index.js');
    const { revokeRunTokens } = await import('../../src/auth/run-tokens.js');
    const url = `/v2/datasets/${runA.defaultDatasetId}`;

    await pool.query(`UPDATE run_tokens SET expires_at = NOW() - interval '1 second'`);
    expect((await app.inject({ method: 'GET', url, headers: auth(runToken) })).statusCode).toBe(
      401
    );

    const fresh = await claimAndMint(runA.id);
    expect((await app.inject({ method: 'GET', url, headers: auth(fresh) })).statusCode).toBe(200);
    expect(await revokeRunTokens(runA.id)).toBeGreaterThan(0);
    expect((await app.inject({ method: 'GET', url, headers: auth(fresh) })).statusCode).toBe(401);
  });

  it('invalidates earlier tokens of the same run when a new one is minted', async () => {
    const { runA, runToken } = await seed();
    const url = `/v2/datasets/${runA.defaultDatasetId}`;
    // e.g. the runner died without revoking and the run was resurrected
    const second = await claimAndMint(runA.id);
    expect((await app.inject({ method: 'GET', url, headers: auth(runToken) })).statusCode).toBe(
      401
    );
    expect((await app.inject({ method: 'GET', url, headers: auth(second) })).statusCode).toBe(200);
  });

  it("resurrecting a run revokes the previous attempt's token", async () => {
    const { a, runA, runToken } = await seed();
    const { pool } = await import('../../src/db/index.js');
    // The runner died: the run failed, its token was never revoked.
    await pool.query(`UPDATE runs SET status = 'FAILED', finished_at = NOW() WHERE id = $1`, [
      runA.id,
    ]);
    const res = await app.inject({
      method: 'POST',
      url: `/v2/actor-runs/${runA.id}/resurrect`,
      headers: auth(a.token),
    });
    expect(res.statusCode).toBe(200);
    // Claimed again: the old token must not work for the new attempt.
    await pool.query(`UPDATE runs SET status = 'RUNNING' WHERE id = $1`, [runA.id]);
    const put = await app.inject({
      method: 'PUT',
      url: `/v2/actor-runs/${runA.id}`,
      headers: auth(runToken),
      payload: { status: 'FAILED' },
    });
    expect(put.statusCode).toBe(401);
  });

  it('may set its own run only to a terminal status', async () => {
    const { runA, runToken } = await seed();
    for (const status of ['READY', 'RUNNING']) {
      const res = await app.inject({
        method: 'PUT',
        url: `/v2/actor-runs/${runA.id}`,
        headers: auth(runToken),
        payload: { status },
      });
      expect(res.statusCode, status).toBe(403);
    }
    const fail = await app.inject({
      method: 'PUT',
      url: `/v2/actor-runs/${runA.id}`,
      headers: auth(runToken),
      payload: { status: 'FAILED', statusMessage: 'gave up' },
    });
    expect(fail.statusCode).toBe(200);
  });

  it('keeps working briefly after an abort so the actor can flush its writes', async () => {
    const { a, runA, runToken } = await seed();
    const abort = await app.inject({
      method: 'POST',
      url: `/v2/actor-runs/${runA.id}/abort`,
      headers: auth(a.token),
    });
    expect(abort.statusCode).toBe(200);

    // Shutdown writes (persist state, final pushData) still land.
    const push = await app.inject({
      method: 'POST',
      url: `/v2/datasets/${runA.defaultDatasetId}/items`,
      headers: auth(runToken),
      payload: [{ url: 'https://example.com/last' }],
    });
    expect(push.statusCode).toBe(201);

    // But the actor can't replace ABORTED with its own exit status.
    const put = await app.inject({
      method: 'PUT',
      url: `/v2/actor-runs/${runA.id}`,
      headers: auth(runToken),
      payload: { status: 'SUCCEEDED' },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().data.status).toBe('ABORTED');

    // Actor.fail('msg') sends status + message: the message still lands.
    const fail = await app.inject({
      method: 'PUT',
      url: `/v2/actor-runs/${runA.id}`,
      headers: auth(runToken),
      payload: { status: 'FAILED', statusMessage: 'flushed on abort' },
    });
    expect(fail.json().data).toMatchObject({
      status: 'ABORTED',
      statusMessage: 'flushed on abort',
    });

    // No new runs from an aborted run.
    const respawn = await app.inject({
      method: 'POST',
      url: `/v2/acts/${runA.actorId}/runs`,
      headers: auth(runToken),
      payload: {},
    });
    expect(respawn.statusCode).toBe(403);

    // Once the grace has passed (or the runner revoked it), it's refused.
    const { pool } = await import('../../src/db/index.js');
    await pool.query(`UPDATE runs SET finished_at = NOW() - interval '31 seconds' WHERE id = $1`, [
      runA.id,
    ]);
    const late = await app.inject({
      method: 'GET',
      url: `/v2/datasets/${runA.defaultDatasetId}`,
      headers: auth(runToken),
    });
    expect(late.statusCode).toBe(401);
  });

  it('is refused at once when the run ends any other way', async () => {
    const { runA, runToken } = await seed();
    const { pool } = await import('../../src/db/index.js');
    await pool.query(`UPDATE runs SET status = 'SUCCEEDED', finished_at = NOW() WHERE id = $1`, [
      runA.id,
    ]);
    const res = await app.inject({
      method: 'GET',
      url: `/v2/datasets/${runA.defaultDatasetId}`,
      headers: auth(runToken),
    });
    expect(res.statusCode).toBe(401);
  });

  it('rejects unknown run tokens', async () => {
    await seed();
    const res = await app.inject({
      method: 'GET',
      url: '/v2/datasets',
      headers: auth('cpr_' + '0'.repeat(64)),
    });
    expect(res.statusCode).toBe(401);
  });
});
