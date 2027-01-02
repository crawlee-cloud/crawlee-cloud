/**
 * Apify actor tasks (#148): /v2/actor-tasks and everything under it,
 * through the real apify-client against a real HTTP listener
 * (`client.tasks()`, `client.task(id)`), the way integrations, the Apify SDK
 * (`Actor.callTask`) and MCP servers use them. Scoping, the run token and
 * edge cases use inject().
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import { ApifyClient } from 'apify-client';
import type { FastifyInstance } from 'fastify';
import { createRequire } from 'node:module';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
} from './setup.js';

// apify-client 3 renamed the start option `timeout` to `runTimeoutSecs` (both
// go out as `?timeout=`), and getInput() of a missing task throws the 404
// instead of returning undefined.
const clientMajor = Number(
  (
    createRequire(import.meta.url)('apify-client/package.json') as { version: string }
  ).version.split('.')[0]
);
const runTimeout = (secs: number) =>
  (clientMajor >= 3 ? { runTimeoutSecs: secs } : { timeout: secs }) as unknown as {
    timeout: number;
  };

describe('actor tasks (integration)', () => {
  let app: FastifyInstance;
  let baseUrl: string;

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    baseUrl = address.replace(/\/$/, '');
  });

  afterEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function db() {
    return (await import('../../src/db/index.js')).pool;
  }

  async function makeActor(token: string, name: string, defaultRunOptions?: object) {
    const r = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: auth(token),
      payload: { name, ...(defaultRunOptions ? { defaultRunOptions } : {}) },
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().data as { id: string; name: string };
  }

  async function usernameOf(token: string): Promise<string> {
    const me = await app.inject({ method: 'GET', url: '/v2/users/me', headers: auth(token) });
    return me.json().data.username as string;
  }

  /** The INPUT record a run was started with. */
  async function runInput(client: ApifyClient, kvStoreId: string) {
    return (await client.keyValueStore(kvStoreId).getRecord('INPUT'))?.value;
  }

  async function seed() {
    const a = await createTestUser('tasks-a@tasks.test.local', 'pw-tasks-a-1');
    const b = await createTestUser('tasks-b@tasks.test.local', 'pw-tasks-b-1');
    const actor = await makeActor(a.token, 'task-actor', { timeoutSecs: 900, memoryMbytes: 2048 });
    const client = new ApifyClient({ token: a.token, baseUrl, maxRetries: 0 });
    return { a, b, actor, client };
  }

  it('creates, gets, lists, updates and deletes a task', async () => {
    const { a, actor, client } = await seed();
    const username = await usernameOf(a.token);

    const task = await client.tasks().create({
      actId: actor.id,
      name: 'my-task',
      title: 'My task',
      input: { echo: 'from-task', n: 1 },
      options: { memoryMbytes: 256, timeoutSecs: 120, build: 'latest' },
    });
    expect(task).toMatchObject({
      name: 'my-task',
      actId: actor.id,
      actName: 'task-actor',
      userId: a.userId,
      username,
      title: 'My task',
      input: { echo: 'from-task', n: 1 },
      options: { memoryMbytes: 256, timeoutSecs: 120, build: 'latest' },
      stats: { totalRuns: 0 },
      isPublic: false,
    });

    // By id, name, username~name (what client.task('user/name') sends).
    expect((await client.task(task.id).get())?.id).toBe(task.id);
    expect((await client.task(`${username}/my-task`).get())?.id).toBe(task.id);
    expect((await client.task('my-task').get())?.id).toBe(task.id);

    // Actor refs work in actId too.
    const second = await client
      .tasks()
      .create({ actId: `${username}~task-actor`, name: 'second-task' });
    expect(second.actId).toBe(actor.id);
    expect(second.input).toEqual({});
    expect(second.options).toEqual({});

    const asc = await client.tasks().list();
    expect(asc.total).toBe(2);
    expect(asc.items.map((t) => t.name)).toEqual(['my-task', 'second-task']);
    const desc = await client.tasks().list({ desc: true, limit: 1 });
    expect(desc).toMatchObject({ total: 2, count: 1, limit: 1, desc: true });
    expect(desc.items[0]).toMatchObject({
      id: second.id,
      actName: 'task-actor',
      actUsername: username,
      stats: { totalRuns: 0 },
    });

    // PUT replaces the fields sent; a GET -> PUT round trip validates.
    const updated = await client.task(task.id).update({
      ...(await client.task(task.id).get()),
      title: 'Renamed',
      options: { memoryMbytes: 512 },
    });
    expect(updated).toMatchObject({
      title: 'Renamed',
      options: { memoryMbytes: 512 },
      input: { echo: 'from-task', n: 1 },
      actId: actor.id,
    });

    // Duplicate names are refused, per user.
    await expect(client.task(second.id).update({ name: 'my-task' })).rejects.toMatchObject({
      statusCode: 400,
      type: 'actor-task-name-not-unique',
    });

    await client.task(task.id).delete();
    expect(await client.task(task.id).get()).toBeUndefined();
    expect((await client.tasks().list()).total).toBe(1);
  });

  it('refuses a task for a missing or foreign actor and hides other users’ tasks', async () => {
    const { b, actor, client } = await seed();
    await expect(
      client.tasks().create({ actId: 'nonexistent-actor-id', name: 'bad' })
    ).rejects.toMatchObject({ statusCode: 404 });

    const clientB = new ApifyClient({ token: b.token, baseUrl, maxRetries: 0 });
    await expect(clientB.tasks().create({ actId: actor.id, name: 'steal' })).rejects.toMatchObject({
      statusCode: 404,
    });

    const task = await client.tasks().create({ actId: actor.id, name: 'private' });
    expect(await clientB.task(task.id).get()).toBeUndefined();
    expect((await clientB.tasks().list()).total).toBe(0);
    const put = await app.inject({
      method: 'PUT',
      url: `/v2/actor-tasks/${task.id}/input`,
      headers: auth(b.token),
      payload: { x: 1 },
    });
    expect(put.statusCode).toBe(404);
    const start = await app.inject({
      method: 'POST',
      url: `/v2/actor-tasks/${task.id}/runs`,
      headers: auth(b.token),
    });
    expect(start.statusCode).toBe(404);
    // Same name for another user is fine.
    const otherActor = await makeActor(b.token, 'b-actor');
    await clientB.tasks().create({ actId: otherActor.id, name: 'private' });
  });

  it('getInput / updateInput: PUT merges keys into the saved input', async () => {
    const { a, actor, client } = await seed();
    const task = await client
      .tasks()
      .create({ actId: actor.id, name: 'input-task', input: { a: 1, b: 2 } });

    expect(await client.task(task.id).getInput()).toEqual({ a: 1, b: 2 });
    expect(await client.task(task.id).updateInput({ b: 3, c: 4 })).toEqual({ a: 1, b: 3, c: 4 });
    expect(await client.task(task.id).getInput()).toEqual({ a: 1, b: 3, c: 4 });
    if (clientMajor >= 3) {
      await expect(client.task('missing-task').getInput()).rejects.toMatchObject({
        statusCode: 404,
      });
    } else {
      expect(await client.task('missing-task').getInput()).toBeUndefined();
    }

    // The input is an object; anything else is a 400 and nothing changes.
    const bad = await app.inject({
      method: 'PUT',
      url: `/v2/actor-tasks/${task.id}/input`,
      headers: auth(a.token),
      payload: [1, 2],
    });
    expect(bad.statusCode).toBe(400);
    expect(await client.task(task.id).getInput()).toEqual({ a: 1, b: 3, c: 4 });
  });

  it('start(): task input with the body on top, task options over actor defaults', async () => {
    const { a, actor, client } = await seed();
    const task = await client.tasks().create({
      actId: actor.id,
      name: 'run-task',
      input: { echo: 'task-input', keep: true },
      options: { memoryMbytes: 256 },
    });

    const run = await client.task(task.id).start();
    expect(run).toMatchObject({ actId: actor.id, actorTaskId: task.id, status: 'READY' });
    // Task memory, actor timeout (the task sets none).
    expect(run.options).toMatchObject({ memoryMbytes: 256, timeoutSecs: 900 });
    expect(await runInput(client, run.defaultKeyValueStoreId)).toEqual({
      echo: 'task-input',
      keep: true,
    });

    const override = await client.task(task.id).start({ echo: 'override' }, runTimeout(60));
    expect(override.options).toMatchObject({ memoryMbytes: 256, timeoutSecs: 60 });
    expect(await runInput(client, override.defaultKeyValueStoreId)).toEqual({
      echo: 'override',
      keep: true,
    });

    // The run object everywhere carries actorTaskId; direct runs have null.
    expect((await client.run(run.id).get())?.actorTaskId).toBe(task.id);
    const direct = await client.actor(actor.id).start();
    expect(direct.actorTaskId).toBeNull();

    // runs() lists only the task's runs; the actor's list has all three.
    const runs = await client.task(task.id).runs().list({ desc: true });
    expect(runs.items.map((r) => r.id)).toEqual([override.id, run.id]);
    expect((await client.actor(actor.id).runs().list()).total).toBe(3);
    expect((await client.task(task.id).get())?.stats).toMatchObject({ totalRuns: 2 });

    // A non-object body is refused.
    const bad = await app.inject({
      method: 'POST',
      url: `/v2/actor-tasks/${task.id}/runs`,
      headers: { ...auth(a.token), 'content-type': 'application/json' },
      payload: '[1]',
    });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().error.type).toBe('invalid-input');
  });

  it('call() waits for the run; lastRun() and run-sync work', async () => {
    const { a, actor, client } = await seed();
    const task = await client
      .tasks()
      .create({ actId: actor.id, name: 'call-task', input: { q: 1 } });
    const pool = await db();

    // Stand in for the runner: finish each READY run of the task shortly
    // after it is created.
    const finisher = setInterval(() => {
      void pool
        .query(
          `UPDATE runs SET status = 'SUCCEEDED', started_at = NOW(), finished_at = NOW()
            WHERE actor_task_id = $1 AND status = 'READY'`,
          [task.id]
        )
        .catch(() => undefined);
    }, 200);
    try {
      const run = await client.task(task.id).call(undefined, { waitSecs: 20 });
      expect(run).toMatchObject({ status: 'SUCCEEDED', actorTaskId: task.id });

      const last = await client.task(task.id).lastRun().get();
      expect(last?.id).toBe(run.id);
      expect((await client.task(task.id).lastRun({ status: 'SUCCEEDED' }).get())?.id).toBe(run.id);
      expect(await client.task(task.id).lastRun({ status: 'FAILED' }).get()).toBeUndefined();

      // The last run's storages are served too.
      await client.dataset(run.defaultDatasetId).pushItems([{ n: 1 }]);
      const items = await client.task(task.id).lastRun().dataset().listItems();
      expect(items.items).toEqual([{ n: 1 }]);
      expect(
        (await client.task(task.id).lastRun().keyValueStore().getRecord('INPUT'))?.value
      ).toEqual({ q: 1 });

      // run-sync: the run object, like the actor's run-sync.
      const sync = await app.inject({
        method: 'POST',
        url: `/v2/actor-tasks/${task.id}/run-sync?waitForFinish=10`,
        headers: { ...auth(a.token), 'content-type': 'application/json' },
        payload: { q: 2 },
      });
      expect(sync.statusCode, sync.body).toBe(201);
      expect(sync.json().data).toMatchObject({ actorTaskId: task.id, status: 'SUCCEEDED' });
      expect(await runInput(client, sync.json().data.defaultKeyValueStoreId)).toEqual({ q: 2 });
    } finally {
      clearInterval(finisher);
    }

    const missing = await app.inject({
      method: 'GET',
      url: '/v2/actor-tasks/missing/runs/last',
      headers: auth(a.token),
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error.type).toBe('record-not-found');
  });

  it('webhooks with condition.actorTaskId: listed under the task, matched only for its runs', async () => {
    const { a, actor, client } = await seed();
    const task = await client.tasks().create({ actId: actor.id, name: 'hook-task' });
    const other = await client.tasks().create({ actId: actor.id, name: 'other-task' });

    const hook = await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      requestUrl: 'https://example.com/task-hook',
      condition: { actorTaskId: task.id },
    } as never);
    expect(hook.condition).toEqual({ actorTaskId: task.id });
    await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      requestUrl: 'https://example.com/actor-hook',
      condition: { actorId: actor.id },
    } as never);

    const listed = await client.task(task.id).webhooks().list();
    expect(listed.items.map((w) => w.id)).toEqual([hook.id]);
    expect((await client.task(other.id).webhooks().list()).total).toBe(0);
    expect((await client.webhook(hook.id).get())?.condition).toEqual({ actorTaskId: task.id });

    // The runner's match query (KEEP IN SYNC copies in the API/scaler).
    const pool = await db();
    const match = async (runId: string) => {
      const run = (
        await pool.query<{ actor_id: string; user_id: string; actor_task_id: string | null }>(
          'SELECT actor_id, user_id, actor_task_id FROM runs WHERE id = $1',
          [runId]
        )
      ).rows[0]!;
      const rows = await pool.query<{ request_url: string }>(
        `SELECT * FROM webhooks
         WHERE is_enabled = true AND $1 = ANY(event_types)
           AND (actor_id IS NULL OR actor_id = $2)
           AND (run_id IS NULL OR run_id = $3)
           AND user_id = $4
           AND (actor_task_id IS NULL OR actor_task_id = $5)`,
        ['ACTOR.RUN.SUCCEEDED', run.actor_id, runId, run.user_id, run.actor_task_id]
      );
      return rows.rows.map((r) => r.request_url).sort();
    };
    const taskRun = await client.task(task.id).start();
    const otherRun = await client.task(other.id).start();
    const directRun = await client.actor(actor.id).start();
    expect(await match(taskRun.id)).toEqual([
      'https://example.com/actor-hook',
      'https://example.com/task-hook',
    ]);
    expect(await match(otherRun.id)).toEqual(['https://example.com/actor-hook']);
    expect(await match(directRun.id)).toEqual(['https://example.com/actor-hook']);

    // Moving the webhook to an actor clears the task scope.
    const moved = await client.webhook(hook.id).update({ condition: { actorId: actor.id } });
    expect(moved.condition).toEqual({ actorId: actor.id });
    expect((await client.task(task.id).webhooks().list()).total).toBe(0);

    // A task webhook goes with its task; a missing task is a 404.
    const again = await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.FAILED'],
      requestUrl: 'https://example.com/again',
      condition: { actorTaskId: 'hook-task' },
    } as never);
    expect(again.condition).toEqual({ actorTaskId: task.id });
    await client.task(task.id).delete();
    expect(await client.webhook(again.id).get()).toBeUndefined();
    const missing = await app.inject({
      method: 'POST',
      url: '/v2/webhooks',
      headers: auth(a.token),
      payload: {
        eventTypes: ['ACTOR.RUN.FAILED'],
        requestUrl: 'https://example.com/x',
        condition: { actorTaskId: 'nope' },
      },
    });
    expect(missing.statusCode).toBe(404);

    // The deleted task's runs stay, still naming it.
    expect((await client.run(taskRun.id).get())?.actorTaskId).toBe(task.id);
  });

  it('deleting the actor deletes its tasks', async () => {
    const { a, actor, client } = await seed();
    await client.tasks().create({ actId: actor.id, name: 'doomed' });
    const del = await app.inject({
      method: 'DELETE',
      url: `/v2/acts/${actor.id}`,
      headers: auth(a.token),
    });
    expect(del.statusCode).toBe(204);
    expect((await client.tasks().list()).total).toBe(0);
  });

  it('a run token can read and run tasks, not write them', async () => {
    const { actor, client } = await seed();
    const task = await client
      .tasks()
      .create({ actId: actor.id, name: 'token-task', input: { from: 'task' } });
    const parent = await client.actor(actor.id).start();
    const pool = await db();
    const { mintRunToken } = await import('../../../runner/src/run-token.js');
    const claimed = await pool.query<{ id: string; user_id: string; timeout_secs: number }>(
      `UPDATE runs SET status = 'RUNNING', started_at = NOW() WHERE id = $1
       RETURNING id, user_id, timeout_secs`,
      [parent.id]
    );
    const runToken = await mintRunToken(pool, claimed.rows[0]);
    const sdk = new ApifyClient({ token: runToken, baseUrl, maxRetries: 0 });

    // What Actor.callTask / Actor.startTask do.
    expect((await sdk.task(task.id).get())?.id).toBe(task.id);
    expect(await sdk.task(task.id).getInput()).toEqual({ from: 'task' });
    const child = await sdk.task(task.id).start({ extra: 1 });
    expect(child).toMatchObject({ actorTaskId: task.id, meta: { origin: 'ACTOR' } });
    expect((await sdk.task(task.id).runs().list()).total).toBe(1);
    expect((await sdk.task(task.id).lastRun().get())?.id).toBe(child.id);

    for (const [method, url, payload] of [
      ['POST', '/v2/actor-tasks', { actId: actor.id, name: 'nope' }],
      ['PUT', `/v2/actor-tasks/${task.id}`, { title: 'x' }],
      ['DELETE', `/v2/actor-tasks/${task.id}`, undefined],
      ['PUT', `/v2/actor-tasks/${task.id}/input`, { x: 1 }],
      ['GET', `/v2/actor-tasks/${task.id}/webhooks`, undefined],
      // Forwarded to the run's own resurrect route, which run tokens can't call.
      ['POST', `/v2/actor-tasks/${task.id}/runs/last/resurrect`, undefined],
    ] as const) {
      const r = await app.inject({
        method,
        url,
        headers: auth(runToken),
        ...(payload ? { payload } : {}),
      });
      expect(r.statusCode, `${method} ${url}`).toBe(403);
    }
    expect((await client.task(task.id).get())?.title).toBeNull();
  });
});
