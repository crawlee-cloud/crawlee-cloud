/**
 * Runs list filter + pagination (integration)
 *
 * GET /v2/actor-runs handles user triage at scale: 280 runs/day × 30 days =
 * 8,400 rows/user/month for the platform's target deployment. The route must:
 *   - return real total counts (not the page size — easy bug to ship)
 *   - paginate without overlap or skip across pages
 *   - filter by status, actorId, since/until without seq-scanning everything
 *   - never leak runs across users
 *
 * Each test pins one of those guarantees against real Postgres so the indexes
 * (idx_runs_user_*) plus query shape stay correct as the route evolves.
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

describe('Runs list / filter / pagination (integration)', () => {
  let app: FastifyInstance;
  let token: string;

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

  const authHeaders = () => ({ authorization: `Bearer ${token}` });

  /** Create an actor; return its id. */
  async function makeActor(name: string): Promise<string> {
    const r = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: authHeaders(),
      payload: { name },
    });
    expect(r.statusCode).toBe(201);
    return r.json().data.id;
  }

  /** Start a run on the given actor; return its id. */
  async function startRun(actorId: string): Promise<string> {
    const r = await app.inject({
      method: 'POST',
      url: `/v2/acts/${actorId}/runs`,
      headers: authHeaders(),
    });
    expect(r.statusCode).toBe(201);
    return r.json().data.id;
  }

  /** Force a run into the given terminal/intermediate status via the PUT endpoint. */
  async function setStatus(runId: string, status: string): Promise<void> {
    const r = await app.inject({
      method: 'PUT',
      url: `/v2/actor-runs/${runId}`,
      headers: authHeaders(),
      payload: { status },
    });
    expect(r.statusCode).toBe(200);
  }

  it('reports the REAL total, not the page size', async () => {
    ({ token } = await createTestUser('runs-total@test.local', 'pw-runs-total-1'));
    const actorId = await makeActor('total-actor');

    // Seed 7 runs, paginate at limit=3
    for (let i = 0; i < 7; i++) await startRun(actorId);

    const page = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?limit=3',
      headers: authHeaders(),
    });
    expect(page.statusCode).toBe(200);
    const body = page.json().data;

    // The original bug: total was set to result.rows.length (= page size).
    // After fix: total is COUNT(*) from the matching set.
    expect(body.total).toBe(7);
    expect(body.count).toBe(3);
    expect(body.limit).toBe(3);
    expect(body.items).toHaveLength(3);
  });

  it('paginates without overlap and without skipping rows', async () => {
    ({ token } = await createTestUser('runs-page@test.local', 'pw-runs-page-1'));
    const actorId = await makeActor('page-actor');

    for (let i = 0; i < 5; i++) await startRun(actorId);

    const p1 = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?limit=2&offset=0',
      headers: authHeaders(),
    });
    const p2 = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?limit=2&offset=2',
      headers: authHeaders(),
    });
    const p3 = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?limit=2&offset=4',
      headers: authHeaders(),
    });

    const ids1 = (p1.json().data.items as Array<{ id: string }>).map((r) => r.id);
    const ids2 = (p2.json().data.items as Array<{ id: string }>).map((r) => r.id);
    const ids3 = (p3.json().data.items as Array<{ id: string }>).map((r) => r.id);

    // No id appears on more than one page
    const seen = new Set<string>();
    for (const id of [...ids1, ...ids2, ...ids3]) {
      expect(seen.has(id)).toBe(false);
      seen.add(id);
    }
    // All 5 rows accounted for across 3 pages of 2/2/1
    expect(seen.size).toBe(5);
    expect(ids3).toHaveLength(1);
    expect(p3.json().data.total).toBe(5);
  });

  it('filters by status with the right total', async () => {
    ({ token } = await createTestUser('runs-status@test.local', 'pw-runs-status-1'));
    const actorId = await makeActor('status-actor');

    const a = await startRun(actorId);
    const b = await startRun(actorId);
    const c = await startRun(actorId);
    await setStatus(a, 'RUNNING');
    await setStatus(b, 'FAILED');
    // c stays READY

    const failed = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?status=FAILED',
      headers: authHeaders(),
    });
    expect(failed.json().data.total).toBe(1);
    expect(failed.json().data.items[0].id).toBe(b);

    const ready = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?status=READY',
      headers: authHeaders(),
    });
    expect(ready.json().data.total).toBe(1);
    expect(ready.json().data.items[0].id).toBe(c);
  });

  it('filters by actorId', async () => {
    ({ token } = await createTestUser('runs-actor@test.local', 'pw-runs-actor-1'));
    const actorA = await makeActor('actor-a');
    const actorB = await makeActor('actor-b');

    await startRun(actorA);
    await startRun(actorA);
    await startRun(actorB);

    const onlyA = await app.inject({
      method: 'GET',
      url: `/v2/actor-runs?actorId=${actorA}`,
      headers: authHeaders(),
    });
    expect(onlyA.json().data.total).toBe(2);
    for (const item of onlyA.json().data.items) {
      expect(item.actId).toBe(actorA);
    }
  });

  it('filters by actorId given as a name, username~name or username/name (#141)', async () => {
    // A 21-char username makes every full-name ref longer than the old 21-char cap.
    ({ token } = await createTestUser(
      'runs-actor-ref@test.local',
      'pw-runs-actor-ref-1',
      'runs-actor-ref-owner1'
    ));
    const actorA = await makeActor('ref-actor-a');
    const actorB = await makeActor('ref-actor-b');
    const a1 = await startRun(actorA);
    const a2 = await startRun(actorA);
    await startRun(actorB);

    const refs = [
      actorA,
      'ref-actor-a',
      'REF-Actor-A',
      'runs-actor-ref-owner1~ref-actor-a',
      'runs-actor-ref-owner1/ref-actor-a',
    ];
    for (const ref of refs) {
      const r = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs?actorId=${encodeURIComponent(ref)}`,
        headers: authHeaders(),
      });
      expect(r.statusCode, ref).toBe(200);
      expect(r.json().data.total, ref).toBe(2);
      expect(r.json().data.items.map((i: { id: string }) => i.id)).toEqual([a2, a1]);
    }

    // Combines with the other filters and pagination.
    const page = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?actorId=runs-actor-ref-owner1~ref-actor-a&limit=1&desc=0',
      headers: authHeaders(),
    });
    expect(page.json().data).toMatchObject({ total: 2, count: 1, limit: 1, desc: false });
    expect(page.json().data.items[0].id).toBe(a1);

    // A ref that resolves to nothing is a 404, not an empty page.
    for (const ref of [
      'no-such-actor',
      'runs-actor-ref-owner1~no-such-actor',
      'nobody~ref-actor-a',
    ]) {
      const r = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs?actorId=${encodeURIComponent(ref)}`,
        headers: authHeaders(),
      });
      expect(r.statusCode, ref).toBe(404);
      expect(r.json()).toEqual({
        error: { type: 'record-not-found', message: 'Actor not found' },
      });
    }

    // Over the longest valid ref (30-char username + `~` + 100-char name) is a 400.
    const tooLong = await app.inject({
      method: 'GET',
      url: `/v2/actor-runs?actorId=${'a'.repeat(30)}~${'b'.repeat(101)}`,
      headers: authHeaders(),
    });
    expect(tooLong.statusCode).toBe(400);

    // Another user gets the same 404 for the owner's actor by every form, and
    // its own name ref never matches the owner's actor of the same name.
    ({ token } = await createTestUser('runs-actor-ref-other@test.local', 'pw-runs-actor-ref-2'));
    for (const ref of refs) {
      const r = await app.inject({
        method: 'GET',
        url: `/v2/actor-runs?actorId=${encodeURIComponent(ref)}`,
        headers: authHeaders(),
      });
      expect(r.statusCode, ref).toBe(404);
      expect(r.json().error.type).toBe('record-not-found');
    }
    const ownA = await makeActor('ref-actor-a');
    const own1 = await startRun(ownA);
    expect(await listIds('/v2/actor-runs?actorId=ref-actor-a')).toEqual([own1]);
  });

  it('rejects malformed limit / offset / status', async () => {
    ({ token } = await createTestUser('runs-validate@test.local', 'pw-runs-validate-1'));

    // limit=300 over the 200 cap → 400
    const tooBig = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?limit=300',
      headers: authHeaders(),
    });
    expect(tooBig.statusCode).toBe(400);

    // status not in enum → 400
    const badStatus = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs?status=SLEEPING',
      headers: authHeaders(),
    });
    expect(badStatus.statusCode).toBe(400);
  });

  /** GET a run list and return its item ids (asserting 200). */
  async function listIds(url: string): Promise<string[]> {
    const r = await app.inject({ method: 'GET', url, headers: authHeaders() });
    expect(r.statusCode).toBe(200);
    return (r.json().data.items as Array<{ id: string }>).map((i) => i.id);
  }

  it('accepts apify-client 1/0 booleans for desc; absent stays descending', async () => {
    ({ token } = await createTestUser('runs-desc@test.local', 'pw-runs-desc-1'));
    const actorId = await makeActor('desc-actor');
    const a = await startRun(actorId);
    const b = await startRun(actorId);
    const c = await startRun(actorId);

    expect(await listIds('/v2/actor-runs?desc=0')).toEqual([a, b, c]);
    expect(await listIds('/v2/actor-runs?desc=1')).toEqual([c, b, a]);
    expect(await listIds('/v2/actor-runs')).toEqual([c, b, a]);
  });

  it('filters by a comma-separated status list and accepts TIMING-OUT', async () => {
    ({ token } = await createTestUser('runs-multistatus@test.local', 'pw-runs-multistatus-1'));
    const actorId = await makeActor('multistatus-actor');
    const a = await startRun(actorId);
    const b = await startRun(actorId);
    await startRun(actorId); // stays READY
    await setStatus(a, 'SUCCEEDED');
    await setStatus(b, 'FAILED');

    const both = await listIds('/v2/actor-runs?status=SUCCEEDED,FAILED&desc=0');
    expect(both).toEqual([a, b]);

    expect(await listIds('/v2/actor-runs?status=TIMING-OUT')).toEqual([]);
  });

  it('filters startedAfter/startedBefore on start time, inclusive; since/until stay on created_at', async () => {
    ({ token } = await createTestUser('runs-started@test.local', 'pw-runs-started-1'));
    const actorId = await makeActor('started-actor');
    const a = await startRun(actorId);
    const b = await startRun(actorId);
    const c = await startRun(actorId); // stays READY: started_at IS NULL

    // Start times well before creation, so start-time and created-time
    // filters give different answers.
    const t1 = '2026-01-01T00:00:00.000Z';
    const t2 = '2026-01-02T00:00:00.000Z';
    const { pool } = await import('../../src/db/index.js');
    await pool.query("UPDATE runs SET status = 'RUNNING', started_at = $2 WHERE id = $1", [a, t1]);
    await pool.query("UPDATE runs SET status = 'RUNNING', started_at = $2 WHERE id = $1", [b, t2]);

    // Inclusive lower bound on start time; the READY run falls back to its
    // (recent) created_at.
    expect(await listIds(`/v2/actor-runs?desc=0&startedAfter=${t2}`)).toEqual([b, c]);
    // Inclusive upper bound on start time.
    expect(await listIds(`/v2/actor-runs?desc=0&startedBefore=${t2}`)).toEqual([a, b]);
    // Both bounds on the exact start instant select that run.
    expect(await listIds(`/v2/actor-runs?desc=0&startedAfter=${t1}&startedBefore=${t1}`)).toEqual([
      a,
    ]);

    // since/until (extension) keep filtering on created_at.
    expect(await listIds(`/v2/actor-runs?desc=0&since=${t2}`)).toEqual([a, b, c]);
    expect(await listIds(`/v2/actor-runs?desc=0&until=${t2}`)).toEqual([]);
  });

  it('startedBefore includes the run whose startedAt is passed back as returned', async () => {
    ({ token } = await createTestUser('runs-precision@test.local', 'pw-runs-precision-1'));
    const id = await startRun(await makeActor('precision-actor'));
    const { pool } = await import('../../src/db/index.js');
    await pool.query("UPDATE runs SET status = 'RUNNING', started_at = $2 WHERE id = $1", [
      id,
      '2026-01-01T00:00:00.123456Z',
    ]);

    const run = await app.inject({
      method: 'GET',
      url: `/v2/actor-runs/${id}`,
      headers: authHeaders(),
    });
    const { startedAt } = run.json().data;
    expect(
      await listIds(`/v2/actor-runs?startedAfter=${startedAt}&startedBefore=${startedAt}`)
    ).toEqual([id]);
  });

  it('GET /v2/acts/:actorId/runs lists only that actor, by id or name; 404 for a foreign actor', async () => {
    ({ token } = await createTestUser('runs-peractor@test.local', 'pw-runs-peractor-1'));
    const actorA = await makeActor('per-actor-a');
    const actorB = await makeActor('per-actor-b');
    const a1 = await startRun(actorA);
    const a2 = await startRun(actorA);
    await startRun(actorB);

    expect(await listIds(`/v2/acts/${actorA}/runs`)).toEqual([a2, a1]);
    expect(await listIds('/v2/acts/per-actor-a/runs?desc=0')).toEqual([a1, a2]);

    const page = await app.inject({
      method: 'GET',
      url: '/v2/acts/per-actor-a/runs?limit=1',
      headers: authHeaders(),
    });
    expect(page.json().data).toMatchObject({ total: 2, count: 1, limit: 1, offset: 0, desc: true });

    // Another user can neither see the actor by id nor by name.
    ({ token } = await createTestUser('runs-peractor-other@test.local', 'pw-runs-peractor-2'));
    for (const ref of [actorA, 'per-actor-a']) {
      const r = await app.inject({
        method: 'GET',
        url: `/v2/acts/${ref}/runs`,
        headers: authHeaders(),
      });
      expect(r.statusCode).toBe(404);
      expect(r.json().error.type).toBe('record-not-found');
    }
  });

  it('does not leak runs across users (IDOR via list)', async () => {
    // User A creates 3 runs
    ({ token } = await createTestUser('runs-owner@test.local', 'pw-runs-owner-1'));
    const actorId = await makeActor('owned-runs-actor');
    for (let i = 0; i < 3; i++) await startRun(actorId);

    // User B should see total=0
    ({ token } = await createTestUser('runs-otheruser@test.local', 'pw-runs-otheruser-1'));
    const r = await app.inject({
      method: 'GET',
      url: '/v2/actor-runs',
      headers: authHeaders(),
    });
    expect(r.statusCode).toBe(200);
    expect(r.json().data.total).toBe(0);
    expect(r.json().data.items).toHaveLength(0);
  });
});
