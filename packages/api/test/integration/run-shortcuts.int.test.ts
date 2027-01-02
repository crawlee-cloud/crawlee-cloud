/**
 * Run shortcut routes with no other coverage (integration, #217):
 *
 * - GET /v2/actor-runs/:runId/key-value-store/records/:key reads a record of
 *   the run's default key-value store: body and content type as stored,
 *   404 record-not-found for a missing record, an unknown run or another
 *   user's run, 401 without credentials.
 * - GET /v2/actor-runs/:runId/logs/stream is not served: the WebSocket route
 *   is a TODO in src/routes/logs.ts. It answers the platform 404
 *   (page-not-found), not a 5xx and not a record-not-found that apify-client
 *   would read as a missing run. When the route lands, this test must change.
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

describe('Run shortcut routes (integration)', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
  });

  afterEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await app.close();
  });

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  /** Create an actor and start a run; returns the run id and its default KV store. */
  async function startRun(token: string): Promise<{ runId: string; kvId: string }> {
    const actor = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: auth(token),
      payload: { name: 'shortcut-actor' },
    });
    expect(actor.statusCode).toBe(201);
    const run = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actor.json().data.id as string}/runs`,
      headers: auth(token),
      payload: {},
    });
    expect(run.statusCode).toBe(201);
    const data = run.json().data as { id: string; defaultKeyValueStoreId: string };
    return { runId: data.id, kvId: data.defaultKeyValueStoreId };
  }

  describe('GET /v2/actor-runs/:runId/key-value-store/records/:key', () => {
    it('returns records of the run default store with their stored content type', async () => {
      const { token } = await createTestUser('shortcut-kv@test.local', 'pw-shortcut-kv');
      const { runId, kvId } = await startRun(token);

      const putJson = await app.inject({
        method: 'PUT',
        url: `/v2/key-value-stores/${kvId}/records/OUTPUT`,
        headers: { ...auth(token), 'content-type': 'application/json' },
        payload: JSON.stringify({ pages: 3 }),
      });
      expect(putJson.statusCode).toBe(201);
      const putText = await app.inject({
        method: 'PUT',
        url: `/v2/key-value-stores/${kvId}/records/notes`,
        headers: { ...auth(token), 'content-type': 'text/plain' },
        payload: 'plain text value',
      });
      expect(putText.statusCode).toBe(201);

      const json = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs/${runId}/key-value-store/records/OUTPUT`,
        headers: auth(token),
      });
      expect(json.statusCode).toBe(200);
      expect(json.headers['content-type']).toMatch(/^application\/json/);
      expect(json.json()).toEqual({ pages: 3 });

      const text = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs/${runId}/key-value-store/records/notes`,
        headers: auth(token),
      });
      expect(text.statusCode).toBe(200);
      expect(text.headers['content-type']).toMatch(/^text\/plain/);
      expect(text.body).toBe('plain text value');
    });

    it('answers 404 record-not-found for a missing record and an unknown run', async () => {
      const { token } = await createTestUser('shortcut-kv-404@test.local', 'pw-shortcut-kv');
      const { runId } = await startRun(token);

      const missingKey = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs/${runId}/key-value-store/records/NOPE`,
        headers: auth(token),
      });
      expect(missingKey.statusCode).toBe(404);
      expect(missingKey.json().error.type).toBe('record-not-found');

      const missingRun = await app.inject({
        method: 'GET',
        url: '/v2/actor-runs/no-such-run/key-value-store/records/OUTPUT',
        headers: auth(token),
      });
      expect(missingRun.statusCode).toBe(404);
      expect(missingRun.json().error.type).toBe('record-not-found');
    });

    it("does not read another user's run, and needs credentials", async () => {
      const owner = await createTestUser('shortcut-kv-owner@test.local', 'pw-shortcut-kv');
      const other = await createTestUser('shortcut-kv-other@test.local', 'pw-shortcut-kv');
      const { runId, kvId } = await startRun(owner.token);
      const put = await app.inject({
        method: 'PUT',
        url: `/v2/key-value-stores/${kvId}/records/OUTPUT`,
        headers: { ...auth(owner.token), 'content-type': 'application/json' },
        payload: JSON.stringify({ secret: 'owner-only' }),
      });
      expect(put.statusCode).toBe(201);

      const foreign = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs/${runId}/key-value-store/records/OUTPUT`,
        headers: auth(other.token),
      });
      expect(foreign.statusCode).toBe(404);
      expect(foreign.json().error.type).toBe('record-not-found');
      expect(foreign.body).not.toContain('owner-only');

      const anonymous = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs/${runId}/key-value-store/records/OUTPUT`,
      });
      expect(anonymous.statusCode).toBe(401);
      expect(anonymous.body).not.toContain('owner-only');
    });
  });

  describe('GET /v2/actor-runs/:runId/logs/stream', () => {
    it('is not served: the platform 404 (page-not-found), for an owned run too', async () => {
      const { token } = await createTestUser('shortcut-logs@test.local', 'pw-shortcut-logs');
      const { runId } = await startRun(token);
      const logged = await app.inject({
        method: 'POST',
        url: `/v2/actor-runs/${runId}/logs`,
        headers: auth(token),
        payload: { message: 'hello' },
      });
      expect(logged.statusCode).toBe(201);

      for (const headers of [auth(token), {}]) {
        const res = await app.inject({
          method: 'GET',
          url: `/v2/actor-runs/${runId}/logs/stream`,
          headers,
        });
        expect(res.statusCode).toBe(404);
        expect(res.json().error.type).toBe('page-not-found');
        expect(res.body).not.toContain('hello');
      }

      // The logs themselves stay readable through the served routes.
      const page = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs/${runId}/logs`,
        headers: auth(token),
      });
      expect(page.statusCode).toBe(200);
      expect(page.json().data.items.map((l: { message: string }) => l.message)).toEqual(['hello']);
    });
  });
});
