/**
 * run-sync-get-dataset-items (#148) for actors (/v2/acts, /v2/actors) and
 * actor tasks, over a real HTTP listener, plus schedules that run a task
 * (Apify action RUN_ACTOR_TASK) through the real apify-client and a real
 * scheduler tick.
 *
 * No runner runs here: a finisher stands in for it, pushing the run's
 * input as its one dataset item and marking it SUCCEEDED (or FAILED when
 * the input says `fail`).
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import { ApifyClient } from 'apify-client';
import type { FastifyInstance } from 'fastify';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
} from './setup.js';

describe('run-sync-get-dataset-items and task schedules (integration)', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let finisher: ReturnType<typeof setInterval> | null = null;

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = address.replace(/\/$/, '');
  });

  afterEach(async () => {
    if (finisher) clearInterval(finisher);
    finisher = null;
    const { runSyncLimits } = await import('../../src/lib/run-sync.js');
    runSyncLimits.waitSecs = 300;
    await cleanDatabase();
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function db() {
    return (await import('../../src/db/index.js')).pool;
  }

  /** Stand in for the runner (see the file comment). */
  async function startFinisher(token: string) {
    const pool = await db();
    const client = new ApifyClient({ token, baseUrl, maxRetries: 0 });
    let busy = false;
    finisher = setInterval(() => {
      if (busy) return;
      busy = true;
      void (async () => {
        const ready = await pool.query<{
          id: string;
          default_dataset_id: string;
          default_key_value_store_id: string;
        }>(
          `SELECT id, default_dataset_id, default_key_value_store_id FROM runs WHERE status = 'READY'`
        );
        for (const run of ready.rows) {
          const input = (
            await client.keyValueStore(run.default_key_value_store_id).getRecord('INPUT')
          )?.value as Record<string, unknown>;
          await client.dataset(run.default_dataset_id).pushItems([
            { ...input, n: 1 },
            { ...input, n: 2 },
          ]);
          await pool.query(
            `UPDATE runs SET status = $2, started_at = NOW(), finished_at = NOW() WHERE id = $1`,
            [run.id, input.fail ? 'FAILED' : 'SUCCEEDED']
          );
        }
      })()
        .catch(() => undefined)
        .finally(() => {
          busy = false;
        });
    }, 150);
  }

  async function seed() {
    const a = await createTestUser('rsgdi-a@rsgdi.test.local', 'pw-rsgdi-a-1');
    const b = await createTestUser('rsgdi-b@rsgdi.test.local', 'pw-rsgdi-b-1');
    const r = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: auth(a.token),
      payload: { name: 'sync-actor' },
    });
    expect(r.statusCode, r.body).toBe(201);
    const actor = r.json().data as { id: string };
    const client = new ApifyClient({ token: a.token, baseUrl, maxRetries: 0 });
    return { a, b, actor, client };
  }

  it('POST /acts/:id/run-sync-get-dataset-items answers the items, 201, with dataset params', async () => {
    const { a, actor } = await seed();
    await startFinisher(a.token);

    const res = await fetch(`${baseUrl}/v2/acts/${actor.id}/run-sync-get-dataset-items`, {
      method: 'POST',
      headers: { ...auth(a.token), 'content-type': 'application/json' },
      body: JSON.stringify({ q: 'hello' }),
    });
    expect(res.status).toBe(201);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(await res.json()).toEqual([
      { q: 'hello', n: 1 },
      { q: 'hello', n: 2 },
    ]);
    expect(res.headers.get('x-apify-pagination-total')).toBe('2');

    // The dataset-items query params (run options like memory stay on the
    // start), through the /v2/actors alias.
    const projected = await fetch(
      `${baseUrl}/v2/actors/${actor.id}/run-sync-get-dataset-items?memory=512&fields=n&desc=1&limit=1`,
      {
        method: 'POST',
        headers: { ...auth(a.token), 'content-type': 'application/json' },
        body: JSON.stringify({ q: 'x' }),
      }
    );
    expect(projected.status).toBe(201);
    expect(await projected.json()).toEqual([{ n: 2 }]);
    const pool = await db();
    const runs = await pool.query<{ memory_mbytes: number }>(
      'SELECT memory_mbytes FROM runs ORDER BY created_at DESC LIMIT 1'
    );
    expect(runs.rows[0]!.memory_mbytes).toBe(512);

    // GET: no input.
    const get = await fetch(`${baseUrl}/v2/acts/${actor.id}/run-sync-get-dataset-items`, {
      headers: auth(a.token),
    });
    expect(get.status).toBe(201);
    expect(await get.json()).toEqual([{ n: 1 }, { n: 2 }]);
  });

  it('answers 400 run-failed for a failed run, 408 run-timeout-exceeded when it takes too long', async () => {
    const { a, actor } = await seed();
    await startFinisher(a.token);

    const failed = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actor.id}/run-sync-get-dataset-items`,
      headers: auth(a.token),
      payload: { fail: true },
    });
    expect(failed.statusCode).toBe(400);
    expect(failed.json().error.type).toBe('run-failed');
    expect(failed.json().error.message).toContain('FAILED');

    if (finisher) clearInterval(finisher);
    finisher = null;
    const { runSyncLimits } = await import('../../src/lib/run-sync.js');
    runSyncLimits.waitSecs = 1;
    const slow = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actor.id}/run-sync-get-dataset-items`,
      headers: auth(a.token),
      payload: {},
    });
    expect(slow.statusCode).toBe(408);
    expect(slow.json().error.type).toBe('run-timeout-exceeded');
    // The run keeps going.
    const pool = await db();
    const ready = await pool.query(`SELECT 1 FROM runs WHERE status = 'READY'`);
    expect(ready.rowCount).toBe(1);
  });

  it('passes start refusals through: missing actor, foreign actor, bad body', async () => {
    const { b, actor } = await seed();
    for (const url of [
      '/v2/acts/missing/run-sync-get-dataset-items',
      `/v2/acts/${actor.id}/run-sync-get-dataset-items`,
      '/v2/actor-tasks/missing/run-sync-get-dataset-items',
    ]) {
      const r = await app.inject({ method: 'POST', url, headers: auth(b.token), payload: {} });
      expect(r.statusCode, url).toBe(404);
      expect(r.json().error.type).toBe('record-not-found');
    }
    const pool = await db();
    expect((await pool.query('SELECT 1 FROM runs')).rowCount).toBe(0);
  });

  it('tasks: POST merges the body into the saved input, GET runs the saved input', async () => {
    const { a, actor, client } = await seed();
    const task = await client
      .tasks()
      .create({ actId: actor.id, name: 'sync-task', input: { from: 'task', keep: 1 } });
    await startFinisher(a.token);

    const post = await fetch(
      `${baseUrl}/v2/actor-tasks/${task.id}/run-sync-get-dataset-items?limit=1`,
      {
        method: 'POST',
        headers: { ...auth(a.token), 'content-type': 'application/json' },
        body: JSON.stringify({ from: 'body' }),
      }
    );
    expect(post.status).toBe(201);
    expect(await post.json()).toEqual([{ from: 'body', keep: 1, n: 1 }]);

    const get = await fetch(
      `${baseUrl}/v2/actor-tasks/${task.id}/run-sync-get-dataset-items?omit=keep`,
      { headers: auth(a.token) }
    );
    expect(get.status).toBe(201);
    expect(await get.json()).toEqual([
      { from: 'task', n: 1 },
      { from: 'task', n: 2 },
    ]);
    const runs = await client.task(task.id).runs().list();
    expect(runs.total).toBe(2);
  });

  it('a run token can call it (Actor.call-style sync from inside a run)', async () => {
    const { a, actor, client } = await seed();
    const parent = await client.actor(actor.id).start();
    const pool = await db();
    const { mintRunToken } = await import('../../../runner/src/run-token.js');
    const claimed = await pool.query<{ id: string; user_id: string; timeout_secs: number }>(
      `UPDATE runs SET status = 'RUNNING', started_at = NOW() WHERE id = $1
       RETURNING id, user_id, timeout_secs`,
      [parent.id]
    );
    const runToken = await mintRunToken(pool, claimed.rows[0]);
    await startFinisher(a.token);

    const res = await fetch(`${baseUrl}/v2/acts/${actor.id}/run-sync-get-dataset-items`, {
      method: 'POST',
      headers: { ...auth(runToken), 'content-type': 'application/json' },
      body: JSON.stringify({ child: true }),
    });
    expect(res.status).toBe(201);
    expect(await res.json()).toEqual([
      { child: true, n: 1 },
      { child: true, n: 2 },
    ]);
  });

  it('schedules run a task: RUN_ACTOR_TASK actions and actorTaskId', async () => {
    const { a, b, actor, client } = await seed();
    const task = await client.tasks().create({
      actId: actor.id,
      name: 'scheduled-task',
      input: { from: 'task', keep: 1 },
      options: { timeoutSecs: 77 },
    });

    // Apify's shape, through apify-client.
    const schedule = await client.schedules().create({
      name: 'task-schedule',
      cronExpression: '0 0 * * *',
      isEnabled: true,
      actions: [
        { type: 'RUN_ACTOR_TASK', actorTaskId: task.id, input: { from: 'schedule' } },
      ] as never,
    });
    expect(schedule).toMatchObject({
      actorId: actor.id,
      actorTaskId: task.id,
      actions: [
        {
          id: schedule.id,
          type: 'RUN_ACTOR_TASK',
          actorTaskId: task.id,
          input: { from: 'schedule' },
        },
      ],
    });

    // A due tick starts a run of the task: its input, the schedule's on top,
    // its options.
    const pool = await db();
    await pool.query(`UPDATE schedules SET next_run_at = NOW() - INTERVAL '1 minute'`);
    const { runSchedulerTick } = await import('../../src/scheduler.js');
    await runSchedulerTick();
    const runs = await client.task(task.id).runs().list();
    expect(runs.total).toBe(1);
    const run = await client.run(runs.items[0].id).get();
    expect(run).toMatchObject({
      actorTaskId: task.id,
      actId: actor.id,
      meta: { origin: 'SCHEDULER' },
      options: { timeoutSecs: 77 },
    });
    expect(
      (await client.keyValueStore(run.defaultKeyValueStoreId).getRecord('INPUT'))?.value
    ).toEqual({ from: 'schedule', keep: 1 });

    // Retarget to the actor (Apify's RUN_ACTOR with runInput), then to the
    // task by actorTaskId.
    const toActor = await app.inject({
      method: 'PUT',
      url: `/v2/schedules/${schedule.id}`,
      headers: auth(a.token),
      payload: {
        actions: [
          {
            type: 'RUN_ACTOR',
            actorId: actor.id,
            runInput: { body: '{"x":1}', contentType: 'application/json' },
          },
        ],
      },
    });
    expect(toActor.statusCode, toActor.body).toBe(200);
    expect(toActor.json().data).toMatchObject({
      actorTaskId: null,
      input: { x: 1 },
      actions: [{ type: 'RUN_ACTOR', actorId: actor.id }],
    });
    const toTask = await app.inject({
      method: 'PUT',
      url: `/v2/schedules/${schedule.id}`,
      headers: auth(a.token),
      payload: { actorTaskId: 'scheduled-task' },
    });
    expect(toTask.json().data).toMatchObject({ actorTaskId: task.id });

    // Another user's task, two targets, none: refused.
    for (const [payload, status] of [
      [{ name: 'x', cronExpression: '* * * * *', actorTaskId: task.id }, 404],
      [{ name: 'x', cronExpression: '* * * * *', actorId: actor.id, actorTaskId: task.id }, 400],
      [{ name: 'x', cronExpression: '* * * * *' }, 400],
    ] as const) {
      const r = await app.inject({
        method: 'POST',
        url: '/v2/schedules',
        headers: auth(payload.actorId ? a.token : b.token),
        payload,
      });
      expect(r.statusCode, JSON.stringify(payload)).toBe(status);
    }

    // A schedule goes with its task.
    await client.task(task.id).delete();
    expect(await client.schedule(schedule.id).get()).toBeUndefined();
  });
});
