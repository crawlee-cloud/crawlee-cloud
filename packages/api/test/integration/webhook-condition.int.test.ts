/**
 * Apify webhook `condition` over the wire (#149).
 *
 * apify-client sends the scope as `condition: { actorId | actorTaskId |
 * actorRunId }`. Zod used to strip it, so the webhook was stored unscoped and
 * fired for every run of the user. Here the real client creates webhooks and
 * the stored scope is checked against the runner's match predicate
 * (packages/runner/src/queue.ts triggerWebhooks).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ApifyClient } from 'apify-client';
import type { FastifyInstance } from 'fastify';
import { createTestApp, runMigrations, createTestUser, ensureS3Bucket } from './setup.js';

describe('webhook condition (integration, #149)', () => {
  let app: FastifyInstance;
  let client: ApifyClient;
  let actorId: string;
  let actorName: string;
  let otherActorId: string;
  let runId: string;
  let otherRunId: string;
  let userId: string;

  /** Webhook ids the runner would select for this run (same WHERE as queue.ts). */
  async function matching(run: { id: string; actId: string }): Promise<string[]> {
    const { query } = await import('../../src/db/index.js');
    const res = await query<{ id: string }>(
      `SELECT id FROM webhooks
        WHERE is_enabled = true
          AND (actor_id IS NULL OR actor_id = $1)
          AND (run_id IS NULL OR run_id = $2)
          AND user_id = $3`,
      [run.actId, run.id, userId]
    );
    return res.rows.map((r) => r.id);
  }

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
    const address = await app.listen({ port: 0, host: '127.0.0.1' });
    const user = await createTestUser('webhook-condition@test.local', 'pw-webhook-cond-1');
    userId = user.userId;
    client = new ApifyClient({
      token: user.token,
      baseUrl: address.replace(/\/$/, ''),
      maxRetries: 0,
    });

    actorName = `cond-actor-${Date.now()}`;
    actorId = (await client.actors().create({ name: actorName })).id;
    otherActorId = (await client.actors().create({ name: `cond-other-${Date.now()}` })).id;
    runId = (await client.actor(actorId).start({})).id;
    otherRunId = (await client.actor(otherActorId).start({})).id;
  });

  afterAll(async () => {
    await app.close();
  });

  it('condition.actorId scopes the webhook to that actor and reads back', async () => {
    const hook = await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      requestUrl: 'https://consumer.example.com/hook',
      condition: { actorId },
    });
    expect(hook.condition).toEqual({ actorId });

    const fetched = await client.webhook(hook.id).get();
    expect(fetched?.condition).toEqual({ actorId });

    expect(await matching({ id: runId, actId: actorId })).toContain(hook.id);
    expect(await matching({ id: otherRunId, actId: otherActorId })).not.toContain(hook.id);
  });

  it('condition.actorId accepts the actor name and stores the id', async () => {
    const hook = await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.FAILED'],
      requestUrl: 'https://consumer.example.com/hook',
      condition: { actorId: actorName },
    });
    expect(hook.condition).toEqual({ actorId });
  });

  it('condition.actorRunId scopes the webhook to that run', async () => {
    const hook = await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      requestUrl: 'https://consumer.example.com/hook',
      condition: { actorRunId: runId },
    });
    expect(hook.condition).toEqual({ actorRunId: runId });
    expect(await matching({ id: runId, actId: actorId })).toContain(hook.id);
    expect(await matching({ id: otherRunId, actId: actorId })).not.toContain(hook.id);
  });

  it('rejects an unknown actor or run with record-not-found', async () => {
    for (const condition of [{ actorId: 'no-such-actor' }, { actorRunId: 'no-such-run' }]) {
      await expect(
        client.webhooks().create({
          eventTypes: ['ACTOR.RUN.SUCCEEDED'],
          requestUrl: 'https://consumer.example.com/hook',
          condition,
        })
      ).rejects.toMatchObject({ statusCode: 404, type: 'record-not-found' });
    }
  });

  // Task-scoped webhooks themselves are covered in actor-tasks.int.test.ts (#148).
  it('answers 404 for condition.actorTaskId naming no task of the caller', async () => {
    await expect(
      client.webhooks().create({
        eventTypes: ['ACTOR.RUN.SUCCEEDED'],
        requestUrl: 'https://consumer.example.com/hook',
        condition: { actorTaskId: 'some-task' },
      })
    ).rejects.toMatchObject({ statusCode: 404, type: 'record-not-found' });
  });

  it('rejects a condition with more than one target', async () => {
    await expect(
      client.webhooks().create({
        eventTypes: ['ACTOR.RUN.SUCCEEDED'],
        requestUrl: 'https://consumer.example.com/hook',
        condition: { actorId, actorRunId: runId },
      })
    ).rejects.toMatchObject({ statusCode: 400 });
  });

  it('headersTemplate is stored as headers', async () => {
    const hook = await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      requestUrl: 'https://consumer.example.com/hook',
      condition: { actorId },
      headersTemplate: JSON.stringify({ 'X-Secret': 'abc' }),
    });
    const fetched = (await client.webhook(hook.id).get()) as unknown as {
      headers: Record<string, string>;
    };
    expect(fetched.headers).toEqual({ 'X-Secret': 'abc' });
  });

  it('update moves the webhook to another actor via condition.actorId', async () => {
    const hook = await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      requestUrl: 'https://consumer.example.com/hook',
      condition: { actorId },
    });
    const updated = await client.webhook(hook.id).update({ condition: { actorId: otherActorId } });
    expect(updated.condition).toEqual({ actorId: otherActorId });
    expect(await matching({ id: runId, actId: actorId })).not.toContain(hook.id);
  });

  describe('review fixes', () => {
    const base = {
      eventTypes: ['ACTOR.RUN.SUCCEEDED' as const],
      requestUrl: 'https://consumer.example.com/hook',
    };
    type UpdateBody = Parameters<ReturnType<ApifyClient['webhook']>['update']>[0];

    async function db() {
      return (await import('../../src/db/index.js')).query;
    }

    it('deleting the actor deletes its webhooks instead of making them global', async () => {
      const doomed = (await client.actors().create({ name: `cond-doomed-${Date.now()}` })).id;
      const hook = await client.webhooks().create({ ...base, condition: { actorId: doomed } });
      await client.actor(doomed).delete();

      expect(await client.webhook(hook.id).get()).toBeUndefined();
      expect(await matching({ id: otherRunId, actId: otherActorId })).not.toContain(hook.id);
    });

    it('re-running the migration keeps the cascading FK (idempotent)', async () => {
      await runMigrations();
      const query = await db();
      const fk = await query<{ confdeltype: string }>(
        `SELECT confdeltype FROM pg_constraint
          WHERE conrelid = 'webhooks'::regclass AND contype = 'f'
            AND confrelid = 'actors'::regclass`
      );
      expect(fk.rows.map((r) => r.confdeltype)).toEqual(['c']);
    });

    it('a GET -> PUT round trip of the same object validates (global and scoped)', async () => {
      for (const condition of [undefined, { actorId }]) {
        const hook = await client
          .webhooks()
          .create({ ...base, ...(condition ? { condition } : {}) });
        const fetched = await client.webhook(hook.id).get();
        const updated = await client
          .webhook(hook.id)
          .update({ ...fetched, isEnabled: false } as UpdateBody);
        expect(updated.isEnabled).toBe(false);
        // A global webhook reads back as `condition: {}` (the spec requires an
        // object); sending that `{}` back keeps it global.
        expect(updated.condition).toEqual(condition ?? {});
      }
    });

    it('condition: null, condition: {} and actorId: null on update make the webhook global', async () => {
      for (const clear of [{ condition: null }, { condition: {} }, { actorId: null }]) {
        const hook = await client.webhooks().create({ ...base, condition: { actorId } });
        const updated = await client.webhook(hook.id).update(clear as unknown);
        expect(updated.condition).toEqual({});
        expect(await matching({ id: otherRunId, actId: otherActorId })).toContain(hook.id);
      }
    });

    it('an unknown condition key is a 400 and leaves the scope alone (not global)', async () => {
      const hook = await client.webhooks().create({ ...base, condition: { actorId } });
      for (const condition of [{ actorID: otherActorId }, { actorId, extra: 1 }]) {
        await expect(
          client.webhook(hook.id).update({ condition } as unknown)
        ).rejects.toMatchObject({ statusCode: 400 });
        await expect(
          client.webhooks().create({ ...base, condition } as unknown)
        ).rejects.toMatchObject({ statusCode: 400 });
      }
      expect((await client.webhook(hook.id).get())?.condition).toEqual({ actorId });
      expect(await matching({ id: otherRunId, actId: otherActorId })).not.toContain(hook.id);
    });

    it('headers: null clears stored headers to SQL NULL', async () => {
      const hook = await client.webhooks().create({
        ...base,
        headersTemplate: JSON.stringify({ 'X-A': '1' }),
      });
      await client.webhook(hook.id).update({ headers: null } as unknown);
      const query = await db();
      const row = await query<{ is_null: boolean }>(
        'SELECT headers IS NULL AS is_null FROM webhooks WHERE id = $1',
        [hook.id]
      );
      expect(row.rows[0]?.is_null).toBe(true);
    });

    it('legacy actorId resolves names and rejects other users’ actors', async () => {
      const byName = await client.webhooks().create({ ...base, actorId: actorName } as unknown);
      expect(byName.condition).toEqual({ actorId });

      const other = await createTestUser('webhook-condition-2@test.local', 'pw-webhook-cond-2');
      const otherClient = new ApifyClient({
        token: other.token,
        baseUrl: client.baseUrl.replace(/\/v2$/, ''),
        maxRetries: 0,
      });
      for (const body of [{ actorId }, { condition: { actorId } }]) {
        await expect(otherClient.webhooks().create({ ...base, ...body })).rejects.toMatchObject({
          statusCode: 404,
          type: 'record-not-found',
        });
      }
    });

    it('rejects actorId and condition.actorId naming different actors', async () => {
      await expect(
        client.webhooks().create({
          ...base,
          actorId: otherActorId,
          condition: { actorId },
        } as unknown)
      ).rejects.toMatchObject({ statusCode: 400, type: 'invalid-request' });
    });

    it('rejects a run-scoped webhook for a run that already finished', async () => {
      const finished = (await client.actor(actorId).start({})).id;
      const query = await db();
      await query(`UPDATE runs SET status = 'SUCCEEDED', finished_at = NOW() WHERE id = $1`, [
        finished,
      ]);
      await expect(
        client.webhooks().create({ ...base, condition: { actorRunId: finished } })
      ).rejects.toMatchObject({ statusCode: 400, type: 'invalid-request' });
    });

    it('PUT on a run-scoped webhook is a 400 that says why, not a 404', async () => {
      const hook = await client.webhooks().create({ ...base, condition: { actorRunId: runId } });
      expect(await client.webhook(hook.id).get()).toBeTruthy();
      await expect(
        client.webhook(hook.id).update({ isEnabled: false } as UpdateBody)
      ).rejects.toMatchObject({ statusCode: 400, type: 'invalid-request' });
    });
  });

  it('a webhook without condition stays global (legacy behaviour)', async () => {
    const hook = await client.webhooks().create({
      eventTypes: ['ACTOR.RUN.SUCCEEDED'],
      requestUrl: 'https://consumer.example.com/hook',
    });
    expect(hook.condition).toEqual({});
    expect(await matching({ id: otherRunId, actId: otherActorId })).toContain(hook.id);
  });
});
