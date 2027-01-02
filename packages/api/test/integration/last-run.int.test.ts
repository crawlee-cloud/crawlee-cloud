/**
 * Apify's "last run" group (#151): /v2/acts/:actorId/runs/last and
 * everything under it, plus a run's default storages under its own path
 * (/v2/actor-runs/:runId/{dataset,key-value-store,request-queue}/**).
 *
 * The main cases go through the real apify-client against a real HTTP
 * listener (`client.actor(id).lastRun({ status })`), the way integrations
 * fetch an actor's latest results; scoping and edge cases use inject().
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

interface StartedRun {
  id: string;
  defaultDatasetId: string;
  defaultKeyValueStoreId: string;
  defaultRequestQueueId: string;
}

describe('runs/last (integration)', () => {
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

  async function makeActor(token: string, name: string): Promise<string> {
    const r = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: auth(token),
      payload: { name },
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().data.id as string;
  }

  /**
   * Start a run, then pin its created_at `minutesAgo` in the past so the
   * order between runs is explicit, and set its status.
   */
  async function makeRun(
    token: string,
    actorId: string,
    status: string,
    minutesAgo: number,
    origin?: string
  ): Promise<StartedRun> {
    const r = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actorId}/runs`,
      headers: auth(token),
    });
    expect(r.statusCode, r.body).toBe(201);
    const run = r.json().data as StartedRun;
    const { pool } = await import('../../src/db/index.js');
    await pool.query(
      `UPDATE runs SET status = $2, created_at = NOW() - make_interval(mins => $3),
              origin = COALESCE($4, origin),
              started_at = CASE WHEN $2 = 'READY' THEN NULL ELSE NOW() END,
              finished_at = CASE WHEN $2 IN ('READY', 'RUNNING') THEN NULL ELSE NOW() END
        WHERE id = $1`,
      [run.id, status, minutesAgo, origin ?? null]
    );
    return run;
  }

  /** Two users; A's actor has three runs: SUCCEEDED (oldest), FAILED, RUNNING (newest). */
  async function seed() {
    const a = await createTestUser('last-a@lastrun.test.local', 'pw-last-a-1');
    const b = await createTestUser('last-b@lastrun.test.local', 'pw-last-b-1');
    const actorId = await makeActor(a.token, 'last-run-actor');
    const succeeded = await makeRun(a.token, actorId, 'SUCCEEDED', 30);
    const failed = await makeRun(a.token, actorId, 'FAILED', 20);
    const running = await makeRun(a.token, actorId, 'RUNNING', 10);
    const client = new ApifyClient({ token: a.token, baseUrl });
    return { a, b, actorId, succeeded, failed, running, client };
  }

  it('lastRun().get() is the newest run; status picks the newest with that status', async () => {
    const { actorId, succeeded, failed, running, client } = await seed();

    expect((await client.actor(actorId).lastRun().get())?.id).toBe(running.id);
    expect((await client.actor(actorId).lastRun({ status: 'SUCCEEDED' }).get())?.id).toBe(
      succeeded.id
    );
    expect((await client.actor(actorId).lastRun({ status: 'FAILED' }).get())?.id).toBe(failed.id);
    // No run with that status: 404 record-not-found, which the client turns
    // into undefined.
    expect(await client.actor(actorId).lastRun({ status: 'ABORTED' }).get()).toBeUndefined();
  });

  it('resolves the actor by username~name and serves the /v2/acts alias too', async () => {
    const { a, actorId, running } = await seed();
    const me = await app.inject({ method: 'GET', url: '/v2/users/me', headers: auth(a.token) });
    const username = me.json().data.username as string;

    for (const path of [
      `/v2/acts/${actorId}/runs/last`,
      `/v2/actors/${actorId}/runs/last`,
      `/v2/acts/${username}~last-run-actor/runs/last`,
    ]) {
      const r = await app.inject({ method: 'GET', url: path, headers: auth(a.token) });
      expect(r.statusCode, path).toBe(200);
      expect(r.json().data.id, path).toBe(running.id);
    }
  });

  it("serves the last run's dataset (items and metadata)", async () => {
    const { actorId, succeeded, running, client } = await seed();
    await client.dataset(succeeded.defaultDatasetId).pushItems([{ n: 1 }, { n: 2 }]);
    await client.dataset(running.defaultDatasetId).pushItems([{ n: 99 }]);

    const last = client.actor(actorId).lastRun({ status: 'SUCCEEDED' });
    const page = await last.dataset().listItems();
    expect(page.items).toEqual([{ n: 1 }, { n: 2 }]);
    expect(page.total).toBe(2);

    // Query parameters of the dataset endpoint pass through.
    const second = await last.dataset().listItems({ offset: 1, limit: 1 });
    expect(second.items).toEqual([{ n: 2 }]);

    const meta = await last.dataset().get();
    expect(meta?.id).toBe(succeeded.defaultDatasetId);
    expect(meta?.itemCount).toBe(2);

    // Without a status filter it is the newest run's dataset.
    const newest = await client.actor(actorId).lastRun().dataset().listItems();
    expect(newest.items).toEqual([{ n: 99 }]);

    // Writes too: apify-client gzips bodies over 1 KiB, which reach the
    // dataset route decoded and intact.
    const big = Array.from({ length: 50 }, (_, i) => ({ i, pad: 'x'.repeat(100) }));
    await client.actor(actorId).lastRun().dataset().pushItems(big);
    const all = await client.dataset(running.defaultDatasetId).listItems();
    expect(all.total).toBe(51);
    expect(all.items[50]).toEqual(big[49]);
  });

  it("reads and writes the last run's key-value store, byte for byte", async () => {
    const { actorId, succeeded, client } = await seed();
    await client
      .keyValueStore(succeeded.defaultKeyValueStoreId)
      .setRecord({ key: 'OUTPUT', value: { ok: true, count: 3 } });

    const kv = client.actor(actorId).lastRun({ status: 'SUCCEEDED' }).keyValueStore();
    expect((await kv.getRecord('OUTPUT'))?.value).toEqual({ ok: true, count: 3 });
    expect(await kv.getRecord('MISSING')).toBeUndefined();

    // A binary value written through runs/last lands in the run's store
    // unchanged (the forwarding keeps raw bytes), under a key with
    // characters apify-client percent-encodes.
    const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff, 0x00, 0xfe]);
    await kv.setRecord({ key: 'shot a/b', value: bytes, contentType: 'application/octet-stream' });
    const direct = await client
      .keyValueStore(succeeded.defaultKeyValueStoreId)
      .getRecord('shot a/b', { buffer: true });
    expect(Buffer.compare(direct.value, bytes)).toBe(0);

    const keys = await kv.listKeys();
    // INPUT is written at run start.
    expect(keys.items.map((k) => k.key).sort()).toEqual(['INPUT', 'OUTPUT', 'shot a/b']);
  });

  it("serves the last run's request queue", async () => {
    const { actorId, running, client } = await seed();
    const rq = client.actor(actorId).lastRun().requestQueue();
    const added = await rq.addRequest({ url: 'https://example.com/a', uniqueKey: 'a' });
    expect(added.requestId).toBeTruthy();

    const head = await client.requestQueue(running.defaultRequestQueueId).listHead();
    expect(head.items.map((i) => i.url)).toEqual(['https://example.com/a']);
    expect((await rq.get())?.id).toBe(running.defaultRequestQueueId);
  });

  it("serves the last run's log", async () => {
    const { a, actorId, failed, client } = await seed();
    const posted = await app.inject({
      method: 'POST',
      url: `/v2/actor-runs/${failed.id}/logs`,
      headers: auth(a.token),
      payload: { message: 'boom: it failed', level: 'ERROR' },
    });
    expect(posted.statusCode).toBe(201);

    const log = await client.actor(actorId).lastRun({ status: 'FAILED' }).log().get();
    expect(log).toContain('ERROR boom: it failed');
  });

  it('abort() aborts the last run', async () => {
    const { actorId, running, client } = await seed();
    const aborted = await client.actor(actorId).lastRun().abort();
    expect(aborted.id).toBe(running.id);
    expect(aborted.status).toBe('ABORTED');
    expect((await client.run(running.id).get())?.status).toBe('ABORTED');
  });

  it('resurrect re-queues the last run; metamorph and reboot are not served yet', async () => {
    const { a, actorId, failed } = await seed();
    const res = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actorId}/runs/last/resurrect?status=FAILED`,
      headers: auth(a.token),
    });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().data).toMatchObject({ id: failed.id, status: 'READY' });

    // Forwarded to the run's own routes, which do not exist yet (#150 for
    // metamorph): the platform's unknown-route 404, not record-not-found.
    for (const action of ['metamorph', 'reboot']) {
      const r = await app.inject({
        method: 'POST',
        url: `/v2/acts/${actorId}/runs/last/${action}`,
        headers: auth(a.token),
      });
      expect(r.statusCode, action).toBe(404);
      expect(r.json().error.type, action).toBe('page-not-found');
    }
  });

  it('404s: unknown actor, actor without runs, unknown sub-path', async () => {
    const { a, client } = await seed();
    const empty = await makeActor(a.token, 'never-ran');

    const unknown = await app.inject({
      method: 'GET',
      url: '/v2/acts/no-such-actor/runs/last',
      headers: auth(a.token),
    });
    expect(unknown.statusCode).toBe(404);
    expect(unknown.json().error).toEqual({ type: 'record-not-found', message: 'Actor not found' });

    expect(await client.actor(empty).lastRun().get()).toBeUndefined();
    const items = await app.inject({
      method: 'GET',
      url: `/v2/acts/${empty}/runs/last/dataset/items`,
      headers: auth(a.token),
    });
    expect(items.statusCode).toBe(404);
    expect(items.json().error).toEqual({ type: 'record-not-found', message: 'Run not found' });

    for (const sub of ['foo', 'cost', 'log/extra', 'abort/x']) {
      const r = await app.inject({
        method: 'GET',
        url: `/v2/acts/${empty}/runs/last/${sub}`,
        headers: auth(a.token),
      });
      expect(r.statusCode, sub).toBe(404);
      expect(r.json().error.type, sub).toBe('page-not-found');
    }
  });

  it('validates status and origin; origin selects by meta.origin', async () => {
    const { a, actorId, running } = await seed();
    const scheduled = await makeRun(a.token, actorId, 'SUCCEEDED', 40, 'SCHEDULER');

    const bad = await app.inject({
      method: 'GET',
      url: `/v2/acts/${actorId}/runs/last?status=DONE`,
      headers: auth(a.token),
    });
    expect(bad.statusCode).toBe(400);

    const byOrigin = async (origin: string) =>
      app.inject({
        method: 'GET',
        url: `/v2/acts/${actorId}/runs/last?origin=${origin}`,
        headers: auth(a.token),
      });
    expect((await byOrigin('SCHEDULER')).json().data.id).toBe(scheduled.id);
    expect((await byOrigin('API')).json().data.id).toBe(running.id);
    expect((await byOrigin('WEBHOOK')).statusCode).toBe(404);
  });

  it('waitForFinish holds the request like GET /actor-runs/:runId', async () => {
    const { a, actorId, running } = await seed();
    const t0 = Date.now();
    const r = await app.inject({
      method: 'GET',
      url: `/v2/acts/${actorId}/runs/last?waitForFinish=1`,
      headers: auth(a.token),
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().data).toMatchObject({ id: running.id, status: 'RUNNING' });
    expect(Date.now() - t0).toBeGreaterThanOrEqual(900);
  });

  it("never reaches another user's actor or runs", async () => {
    const { b, actorId, running } = await seed();
    for (const path of [
      `/v2/acts/${actorId}/runs/last`,
      `/v2/acts/${actorId}/runs/last/dataset/items`,
      `/v2/actor-runs/${running.id}/dataset`,
    ]) {
      const r = await app.inject({ method: 'GET', url: path, headers: auth(b.token) });
      expect(r.statusCode, path).toBe(404);
      expect(r.json().error.type, path).toBe('record-not-found');
    }
    const abort = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actorId}/runs/last/abort`,
      headers: auth(b.token),
    });
    expect(abort.statusCode).toBe(404);
  });

  it('a run token reaches the last run and its storages, but not refused actions', async () => {
    const { actorId, running, client } = await seed();
    await client.dataset(running.defaultDatasetId).pushItems([{ n: 7 }]);

    const { pool } = await import('../../src/db/index.js');
    const { mintRunToken } = await import('../../../runner/src/run-token.js');
    const row = await pool.query<{ id: string; user_id: string; timeout_secs: number }>(
      'SELECT id, user_id, timeout_secs FROM runs WHERE id = $1',
      [running.id]
    );
    const runToken = await mintRunToken(pool, row.rows[0]);

    const get = await app.inject({
      method: 'GET',
      url: `/v2/acts/${actorId}/runs/last`,
      headers: auth(runToken),
    });
    expect(get.statusCode, get.body).toBe(200);
    expect(get.json().data.id).toBe(running.id);

    const items = await app.inject({
      method: 'GET',
      url: `/v2/acts/${actorId}/runs/last/dataset/items`,
      headers: auth(runToken),
    });
    expect(items.statusCode, items.body).toBe(200);
    expect(items.json()).toEqual([{ n: 7 }]);

    const meta = await app.inject({
      method: 'GET',
      url: `/v2/acts/${actorId}/runs/last/dataset`,
      headers: auth(runToken),
    });
    expect(meta.statusCode, meta.body).toBe(200);

    // The inner route is checked against the token's scope again:
    // resurrect is refused for run tokens, so it is refused here too.
    const resurrect = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actorId}/runs/last/resurrect`,
      headers: auth(runToken),
    });
    expect(resurrect.statusCode).toBe(403);
  });

  it("serves a run's default storages under its own path", async () => {
    const { a, succeeded, client } = await seed();
    await client.dataset(succeeded.defaultDatasetId).pushItems([{ n: 1 }]);
    await client.keyValueStore(succeeded.defaultKeyValueStoreId).setRecord({
      key: 'OUTPUT',
      value: 'hello',
      contentType: 'text/plain',
    });

    const run = client.run(succeeded.id);
    expect((await run.dataset().get())?.itemCount).toBe(1);
    const keys = (await run.keyValueStore().listKeys()).items.map((k) => k.key);
    expect(keys.sort()).toEqual(['INPUT', 'OUTPUT']);
    expect((await run.keyValueStore().getRecord('OUTPUT'))?.value).toBe('hello');
    expect((await run.requestQueue().get())?.id).toBe(succeeded.defaultRequestQueueId);

    const noStore = await app.inject({
      method: 'GET',
      url: `/v2/actor-runs/${succeeded.id}/dataset/no-such-route`,
      headers: auth(a.token),
    });
    expect(noStore.statusCode).toBe(404);
    expect(noStore.json().error.type).toBe('page-not-found');
  });
});
