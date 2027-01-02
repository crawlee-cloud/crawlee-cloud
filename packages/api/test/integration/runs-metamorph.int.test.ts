/**
 * POST /v2/actor-runs/:runId/metamorph and /reboot (integration, #150).
 *
 * Real Postgres / Redis / S3 and the official apify-client on a real HTTP
 * port. The runner's side (stopping the container, starting the next one)
 * is covered by packages/runner/test/metamorph.test.ts; here the test plays
 * the runner: it flips the run to RUNNING, mints the run's token with the
 * runner's own function, and listens for run:metamorph / run:reboot.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import { ApifyClient } from 'apify-client';
import { Redis } from 'ioredis';
import type { FastifyInstance } from 'fastify';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
  TEST_CONFIG,
} from './setup.js';

describe('Run metamorph and reboot (integration)', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let subscriber: Redis;
  const published: Array<{ channel: string; message: string }> = [];

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = address.replace(/\/$/, '');
    subscriber = new Redis(TEST_CONFIG.redisUrl);
    await subscriber.subscribe('run:metamorph', 'run:reboot');
    subscriber.on('message', (channel: string, message: string) => {
      published.push({ channel, message });
    });
  });

  afterEach(async () => {
    published.length = 0;
    await cleanDatabase();
  });

  afterAll(async () => {
    await subscriber.quit();
    await app.close();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function createActor(token: string, name: string): Promise<string> {
    const res = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: auth(token),
      payload: { name },
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data.id as string;
  }

  async function startRun(token: string, actorId: string, input: unknown = { start: true }) {
    const res = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actorId}/runs`,
      headers: auth(token),
      payload: input as Record<string, unknown>,
    });
    expect(res.statusCode, res.body).toBe(201);
    return res.json().data as { id: string; defaultKeyValueStoreId: string };
  }

  /** Flip a run to RUNNING the way the runner's claim does, then mint its token. */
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

  async function waitForPublish(channel: string, message: string) {
    for (let i = 0; i < 50; i++) {
      if (published.some((p) => p.channel === channel && p.message === message)) return;
      await new Promise((r) => setTimeout(r, 20));
    }
    throw new Error(`no ${channel} ${message} published`);
  }

  async function seed() {
    const owner = await createTestUser('owner@metamorph.test.local', 'pw-owner-mm-1');
    const actorA = await createActor(owner.token, 'mm-source');
    const actorB = await createActor(owner.token, 'mm-target');
    const run = await startRun(owner.token, actorA);
    return { owner, actorA, actorB, run, client: new ApifyClient({ token: owner.token, baseUrl }) };
  }

  it('metamorphs a RUNNING run: new actId, metamorphs entry, INPUT-METAMORPH-1, run:metamorph', async () => {
    const { owner, actorA, actorB, run, client } = await seed();
    await claimAndMint(run.id);

    const before = Date.now();
    const morphed = await client.run(run.id).metamorph(actorB, { url: 'https://example.com' });
    expect(morphed.id).toBe(run.id);
    expect(morphed.actId).toBe(actorB);
    expect(morphed.status).toBe('RUNNING');
    expect(morphed.defaultKeyValueStoreId).toBe(run.defaultKeyValueStoreId);
    const metamorphs = (morphed as unknown as { metamorphs: Array<Record<string, unknown>> })
      .metamorphs;
    expect(metamorphs).toHaveLength(1);
    expect(metamorphs[0]).toEqual({
      createdAt: expect.any(Date),
      actorId: actorB,
      buildId: '',
      inputKey: 'INPUT-METAMORPH-1',
    });
    expect((metamorphs[0].createdAt as Date).getTime()).toBeGreaterThanOrEqual(before - 1000);
    await waitForPublish('run:metamorph', run.id);

    // The new input sits next to the original INPUT, which is untouched.
    const kv = client.keyValueStore(run.defaultKeyValueStoreId);
    expect((await kv.getRecord('INPUT-METAMORPH-1'))?.value).toEqual({
      url: 'https://example.com',
    });
    expect((await kv.getRecord('INPUT'))?.value).toEqual({ start: true });

    // The run now lists under the target actor, and GET reports the history.
    const fetched = await app.inject({
      method: 'GET',
      url: `/v2/actor-runs/${run.id}`,
      headers: auth(owner.token),
    });
    expect(fetched.json().data.actId).toBe(actorB);
    expect(fetched.json().data.metamorphs[0].actorId).toBe(actorB);
    expect(actorA).not.toBe(actorB);
  });

  it('numbers metamorphs, stores text bodies as sent and keeps no record without input', async () => {
    const { owner, actorA, actorB, run, client } = await seed();
    await claimAndMint(run.id);

    const text = await app.inject({
      method: 'POST',
      url: `/v2/actor-runs/${run.id}/metamorph?targetActorId=mm-target&build=latest`,
      headers: { ...auth(owner.token), 'content-type': 'text/plain; charset=utf-8' },
      payload: 'plain input',
    });
    expect(text.statusCode, text.body).toBe(200);

    // apify-client without input: empty form body → no record, no inputKey.
    const bare = await client.run(run.id).metamorph(actorA, undefined);
    const metamorphs = (bare as unknown as { metamorphs: Array<Record<string, unknown>> })
      .metamorphs;
    expect(metamorphs.map((m) => m.actorId)).toEqual([actorB, actorA]);
    expect(metamorphs[0].inputKey).toBe('INPUT-METAMORPH-1');
    expect(metamorphs[1]).not.toHaveProperty('inputKey');

    const record = await fetch(
      `${baseUrl}/v2/key-value-stores/${run.defaultKeyValueStoreId}/records/INPUT-METAMORPH-1`,
      { headers: auth(owner.token) }
    );
    expect(record.headers.get('content-type')).toContain('text/plain');
    expect(await record.text()).toBe('plain input');
    const keys = await client.keyValueStore(run.defaultKeyValueStoreId).listKeys();
    expect(keys.items.map((k) => k.key).sort()).toEqual(['INPUT', 'INPUT-METAMORPH-1']);
  });

  it("is open to the run's own token only", async () => {
    const { owner, actorA, actorB, run } = await seed();
    const runToken = await claimAndMint(run.id);
    const sibling = await startRun(owner.token, actorA);
    await claimAndMint(sibling.id);

    const own = await app.inject({
      method: 'POST',
      url: `/v2/actor-runs/${run.id}/metamorph?targetActorId=${actorB}`,
      headers: { ...auth(runToken), 'content-type': 'application/json' },
      payload: { fromInside: true },
    });
    expect(own.statusCode, own.body).toBe(200);

    // The token still works after the metamorph (the run is RUNNING).
    const reboot = await app.inject({
      method: 'POST',
      url: `/v2/actor-runs/${run.id}/reboot`,
      headers: auth(runToken),
    });
    expect(reboot.statusCode, reboot.body).toBe(200);

    for (const path of ['metamorph?targetActorId=' + actorB, 'reboot']) {
      const other = await app.inject({
        method: 'POST',
        url: `/v2/actor-runs/${sibling.id}/${path}`,
        headers: auth(runToken),
      });
      expect(other.statusCode).toBe(403);
    }
  });

  it('refuses unknown runs and actors, other tenants, missing params and runs not RUNNING', async () => {
    const { owner, actorB, run } = await seed();
    const other = await createTestUser('other@metamorph.test.local', 'pw-other-mm-1');
    const othersActor = await createActor(other.token, 'mm-theirs');
    const post = (token: string, url: string) =>
      app.inject({ method: 'POST', url, headers: auth(token) });

    // READY (not claimed yet): 400 for both.
    const ready = await post(
      owner.token,
      `/v2/actor-runs/${run.id}/metamorph?targetActorId=${actorB}`
    );
    expect(ready.statusCode).toBe(400);
    expect(ready.json().error.message).toContain('RUNNING');
    expect((await post(owner.token, `/v2/actor-runs/${run.id}/reboot`)).statusCode).toBe(400);

    await claimAndMint(run.id);
    expect((await post(owner.token, `/v2/actor-runs/${run.id}/metamorph`)).statusCode).toBe(400);
    expect(
      (await post(owner.token, `/v2/actor-runs/nope/metamorph?targetActorId=${actorB}`)).statusCode
    ).toBe(404);
    expect((await post(owner.token, `/v2/actor-runs/nope/reboot`)).statusCode).toBe(404);
    const unknownTarget = await post(
      owner.token,
      `/v2/actor-runs/${run.id}/metamorph?targetActorId=no-such-actor`
    );
    expect(unknownTarget.statusCode).toBe(404);
    expect(unknownTarget.json().error.type).toBe('record-not-found');
    // Another tenant's actor is not a target; another tenant can't touch the run.
    expect(
      (await post(owner.token, `/v2/actor-runs/${run.id}/metamorph?targetActorId=${othersActor}`))
        .statusCode
    ).toBe(404);
    expect(
      (await post(other.token, `/v2/actor-runs/${run.id}/metamorph?targetActorId=${othersActor}`))
        .statusCode
    ).toBe(404);
    expect((await post(other.token, `/v2/actor-runs/${run.id}/reboot`)).statusCode).toBe(404);

    const form = await app.inject({
      method: 'POST',
      url: `/v2/actor-runs/${run.id}/metamorph?targetActorId=${actorB}`,
      headers: { ...auth(owner.token), 'content-type': 'application/x-www-form-urlencoded' },
      payload: 'a=1',
    });
    expect(form.statusCode).toBe(415);

    // Nothing was recorded by the refused requests.
    const fetched = await app.inject({
      method: 'GET',
      url: `/v2/actor-runs/${run.id}`,
      headers: auth(owner.token),
    });
    expect(fetched.json().data.metamorphs).toEqual([]);
    expect(fetched.json().data.stats.rebootCount).toBe(0);
    expect(published).toEqual([]);

    // A finished run: 400 too.
    const { pool } = await import('../../src/db/index.js');
    await pool.query(`UPDATE runs SET status = 'SUCCEEDED', finished_at = NOW() WHERE id = $1`, [
      run.id,
    ]);
    const done = await post(
      owner.token,
      `/v2/actor-runs/${run.id}/metamorph?targetActorId=${actorB}`
    );
    expect(done.statusCode).toBe(400);
    expect(done.json().error.message).toContain('SUCCEEDED');
  });

  it('reboots a RUNNING run: stats.rebootCount and run:reboot', async () => {
    const { run, client } = await seed();
    await claimAndMint(run.id);
    const rebooted = await client.run(run.id).reboot();
    expect(rebooted.id).toBe(run.id);
    expect(rebooted.status).toBe('RUNNING');
    expect((rebooted.stats as unknown as { rebootCount: number }).rebootCount).toBe(1);
    await waitForPublish('run:reboot', run.id);
    const again = await client.run(run.id).reboot();
    expect((again.stats as unknown as { rebootCount: number }).rebootCount).toBe(2);
  });

  it('reruns a metamorphed run as the actor it was started as', async () => {
    const { owner, actorA, actorB, run, client } = await seed();
    await claimAndMint(run.id);
    await client.run(run.id).metamorph(actorB, { next: 1 });
    const { pool } = await import('../../src/db/index.js');
    await pool.query(`UPDATE runs SET status = 'FAILED', finished_at = NOW() WHERE id = $1`, [
      run.id,
    ]);
    const rerun = await app.inject({
      method: 'POST',
      url: `/v2/actor-runs/${run.id}/rerun`,
      headers: auth(owner.token),
    });
    expect(rerun.statusCode, rerun.body).toBe(201);
    expect(rerun.json().data.actId).toBe(actorA);
    expect(rerun.json().data.metamorphs).toEqual([]);
  });

  it("still delivers the started actor's webhooks for a metamorphed run (scaler reaper copy)", async () => {
    const { owner, actorA, actorB, run, client } = await seed();
    await claimAndMint(run.id);
    const hook = async (actorId: string) => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        headers: auth(owner.token),
        payload: {
          requestUrl: 'https://consumer.example.com/hook',
          eventTypes: ['ACTOR.RUN.TIMED_OUT'],
          condition: { actorId },
        },
      });
      expect(res.statusCode, res.body).toBe(201);
      return res.json().data.id as string;
    };
    const onSource = await hook(actorA);
    const onTarget = await hook(actorB);
    const other = await createActor(owner.token, 'mm-unrelated');
    await hook(other);
    await client.run(run.id).metamorph(actorB, {});

    const { pool, getClient } = await import('../../src/db/index.js');
    const { enqueueRunEventWebhooks } = await import('../../src/scaler/index.js');
    const row = await pool.query(
      'SELECT id, actor_id, user_id, metamorphs FROM runs WHERE id = $1',
      [run.id]
    );
    const db = await getClient();
    try {
      await db.query('BEGIN');
      await enqueueRunEventWebhooks(db, row.rows, 'ACTOR.RUN.TIMED_OUT');
      await db.query('COMMIT');
    } finally {
      db.release();
    }
    const deliveries = await pool.query<{ webhook_id: string }>(
      'SELECT webhook_id FROM webhook_deliveries WHERE run_id = $1',
      [run.id]
    );
    expect(deliveries.rows.map((d) => d.webhook_id).sort()).toEqual([onSource, onTarget].sort());
  });
});
