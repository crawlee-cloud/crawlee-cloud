/**
 * Registry Routes Tests — actor versions and builds.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';

// Mock authenticate middleware BEFORE importing routes
vi.mock('../src/auth/middleware.js', () => ({
  authenticate: async (request: { user?: { id: string; email: string; role: string } }) => {
    request.user = { id: 'test-user-id', email: 'test@example.com', role: 'user' };
  },
}));

import { registryRoutes } from '../src/routes/registry.js';
import { CreateVersionSchema } from '@crawlee-cloud/contract';

const mockQuery = vi.fn();
// resolveActor's lookup (actors joined with users) is answered by
// mockResolveActor, so each test's mockQuery queue covers only the route's
// own version/build queries.
const mockResolveActor = vi.fn();
vi.mock('../src/db/index.js', () => ({
  query: (sql: string, params?: unknown[]) =>
    sql.includes('JOIN users u ON u.id = a.user_id')
      ? mockResolveActor(sql, params)
      : mockQuery(sql, params),
  // Transactions (DELETE version) run on a client whose queries are recorded.
  getClient: async () => ({
    query: (sql: string, params?: unknown[]) => mockClientQuery(sql, params),
    release: () => mockClientRelease(),
  }),
}));
const mockClientQuery = vi.fn();
const mockClientRelease = vi.fn();

const OWN_ACTOR = {
  id: 'actor-1',
  name: 'test-actor',
  user_id: 'test-user-id',
  username: 'alice',
};

const mockRedisRpush = vi.fn();
const mockRedisLrange = vi.fn();
vi.mock('../src/storage/redis.js', () => ({
  redis: {
    rpush: (...args: unknown[]) => mockRedisRpush(...args),
    lrange: (...args: unknown[]) => mockRedisLrange(...args),
  },
}));

const createVersionRow = (overrides = {}) => ({
  id: 'ver-1',
  actor_id: 'actor-1',
  version_number: '0.1',
  source_type: 'GIT_REPO',
  source_url: 'https://github.com/example/actor',
  dockerfile: null,
  build_tag: 'latest',
  env_vars: { FOO: 'bar' },
  is_deprecated: false,
  created_at: new Date('2026-07-01T00:00:00Z'),
  ...overrides,
});

const createBuildRow = (overrides = {}) => ({
  id: 'build-1',
  actor_id: 'actor-1',
  version_id: 'ver-1',
  status: 'RUNNING',
  started_at: new Date('2026-07-01T00:00:00Z'),
  finished_at: null,
  image_name: 'crawlee-cloud/test-actor:build-1',
  image_digest: null,
  image_size_bytes: null,
  log_count: 0,
  git_branch: 'main',
  git_commit: 'abc1234',
  created_at: new Date('2026-07-01T00:00:00Z'),
  ...overrides,
});

describe('Registry Routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    app.register(registryRoutes, { prefix: '/v2' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockQuery.mockReset();
    mockClientQuery.mockReset();
    mockClientRelease.mockReset();
    mockResolveActor.mockReset();
    mockResolveActor.mockResolvedValue({ rows: [OWN_ACTOR] });
    mockRedisRpush.mockReset();
    mockRedisLrange.mockReset();
  });

  describe('GET /v2/acts/:actorId/versions', () => {
    it('lists versions in camelCase format', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [createVersionRow()] });

      const response = await app.inject({ method: 'GET', url: '/v2/acts/actor-1/versions' });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data.total).toBe(1);
      expect(body.data.items[0]).toMatchObject({
        id: 'ver-1',
        actorId: 'actor-1',
        versionNumber: '0.1',
        sourceType: 'GIT_REPO',
        buildTag: 'latest',
        // Apify's shape (apify-client 3 validates it): an array of { name, value }.
        envVars: [{ name: 'FOO', value: 'bar' }],
        isDeprecated: false,
      });
      const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(sql).toContain('FROM actor_versions');
      expect(params).toEqual(['actor-1']);
    });
  });

  describe('POST /v2/acts/:actorId/versions', () => {
    // The route runs in a transaction on a client: answer its statements and
    // record them. `existing` is what the version-number lookup finds.
    function answerVersionTx(row: Record<string, unknown>, existing: unknown[] = []) {
      mockClientQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('INSERT INTO actor_versions')) return { rows: [row] };
        if (sql.includes('SELECT 1 FROM actor_versions')) return { rows: existing };
        return { rows: [] };
      });
    }
    const txCalls = () => mockClientQuery.mock.calls as [string, unknown[] | undefined][];
    const insertParams = () => txCalls().find(([sql]) => sql.includes('INSERT INTO'))[1];

    it('creates a version with defaults and clears sibling build tags', async () => {
      answerVersionTx(createVersionRow());

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/versions',
        payload: { versionNumber: '0.1', buildTag: 'latest', envVars: { FOO: 'bar' } },
      });

      expect(response.statusCode).toBe(201);
      expect(response.json().data.versionNumber).toBe('0.1');
      const sqls = txCalls().map(([sql]) => sql.trim().split(/\s+/).slice(0, 3).join(' '));
      // Lock the actor, check the number, clear the tag, then insert: the
      // clear is its own statement, before the INSERT's unique check.
      expect(sqls).toEqual([
        'BEGIN',
        'SELECT 1 FROM',
        'SELECT 1 FROM',
        'UPDATE actor_versions SET',
        'INSERT INTO actor_versions',
        'COMMIT',
      ]);
      expect(txCalls()[1][0]).toContain('FOR UPDATE');
      expect(txCalls()[3][1]).toEqual(['actor-1', 'latest']);
      const params = insertParams();
      expect(params[1]).toBe('actor-1'); // the resolved actor id
      expect(params[2]).toBe('0.1');
      expect(params[3]).toBe('GIT_REPO'); // sourceType default
      expect(params[7]).toBe(JSON.stringify({ FOO: 'bar' }));
      expect(mockClientRelease).toHaveBeenCalledOnce();
    });

    // Found by the input robustness suite (#217): the unique violation
    // answered 500.
    it('answers 409 version-already-exists for an existing versionNumber', async () => {
      answerVersionTx(createVersionRow(), [{ '?column?': 1 }]);

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/versions',
        payload: { versionNumber: '0.1', buildTag: 'latest' },
      });

      expect(response.statusCode).toBe(409);
      expect(response.json().error.type).toBe('version-already-exists');
      const sqls = txCalls().map(([sql]) => sql);
      expect(sqls.some((sql) => sql.includes('INSERT INTO'))).toBe(false);
      expect(sqls.some((sql) => sql.includes('UPDATE actor_versions'))).toBe(false);
      expect(sqls.at(-1)).toBe('ROLLBACK');
      expect(mockClientRelease).toHaveBeenCalledOnce();
    });

    it('rolls back and releases the client when the insert fails', async () => {
      mockClientQuery.mockImplementation(async (sql: string) => {
        if (sql.includes('INSERT INTO')) throw new Error('boom');
        return { rows: [] };
      });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/versions',
        payload: { versionNumber: '0.1' },
      });

      expect(response.statusCode).toBe(500);
      expect(txCalls().at(-1)[0]).toBe('ROLLBACK');
      expect(mockClientRelease).toHaveBeenCalledOnce();
    });

    it("accepts Apify's array envVars (what apify-client 3 sends) and stores the map", async () => {
      answerVersionTx(createVersionRow());

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/versions',
        payload: {
          versionNumber: '0.1',
          envVars: [
            { name: 'FOO', value: 'bar' },
            { name: 'BAZ', value: 'qux', isSecret: false },
          ],
        },
      });

      expect(response.statusCode).toBe(201);
      expect(insertParams()[7]).toBe(JSON.stringify({ FOO: 'bar', BAZ: 'qux' }));
    });

    it.each([
      [
        [
          { name: 'FOO', value: 'a' },
          { name: 'FOO', value: 'b' },
        ],
      ],
      [[{ name: 'TOKEN', value: 's3cret', isSecret: true }]],
    ])('rejects envVars %j (duplicate names, secrets)', (envVars) => {
      // The route parses with this schema; the app's ZodError handler makes it a 400.
      expect(CreateVersionSchema.safeParse({ versionNumber: '0.1', envVars }).success).toBe(false);
    });

    it('returns 404 when the actor does not exist', async () => {
      mockResolveActor.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/nope/versions',
        payload: { versionNumber: '0.1' },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.type).toBe('record-not-found');
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockClientQuery).not.toHaveBeenCalled();
    });

    it('stores null env vars and clears no tag when none are provided', async () => {
      answerVersionTx(createVersionRow({ env_vars: null }));

      await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/versions',
        payload: { versionNumber: '0.2' },
      });

      expect(insertParams()[7]).toBeNull();
      expect(txCalls().some(([sql]) => sql.includes('UPDATE actor_versions'))).toBe(false);
    });
  });

  describe('GET /v2/acts/:actorId/versions/:versionId', () => {
    it('returns the version scoped to the actor', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [createVersionRow()] });

      const response = await app.inject({ method: 'GET', url: '/v2/acts/actor-1/versions/ver-1' });

      expect(response.statusCode).toBe(200);
      const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual(['ver-1', 'actor-1']);
    });

    it('returns 404 for a missing version', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({ method: 'GET', url: '/v2/acts/actor-1/versions/nope' });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe('Version not found');
    });
  });

  describe('DELETE /v2/acts/:actorId/versions/:versionId', () => {
    it('clears current_version_id and deletes in one transaction, returning 204', async () => {
      mockClientQuery.mockResolvedValue({ rows: [] });

      const response = await app.inject({
        method: 'DELETE',
        url: '/v2/acts/actor-1/versions/ver-1',
      });

      expect(response.statusCode).toBe(204);
      const calls = mockClientQuery.mock.calls as Array<[string, unknown[] | undefined]>;
      expect(calls.map(([sql]) => sql.trim().split(/\s+/)[0])).toEqual([
        'BEGIN',
        'SELECT',
        'UPDATE',
        'DELETE',
        'COMMIT',
      ]);
      expect(calls[2][0]).toContain('SET current_version_id = NULL');
      expect(calls[2][1]).toEqual(['actor-1', 'ver-1']);
      expect(calls[3][0]).toContain('DELETE FROM actor_versions');
      expect(calls[3][1]).toEqual(['ver-1', 'actor-1']);
      expect(mockClientRelease).toHaveBeenCalledTimes(1);
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('rolls back and releases the client when a statement fails', async () => {
      mockClientQuery
        .mockResolvedValueOnce({ rows: [] }) // BEGIN
        .mockResolvedValueOnce({ rows: [] }) // lock
        .mockRejectedValueOnce(new Error('boom')) // UPDATE
        .mockResolvedValue({ rows: [] }); // ROLLBACK

      const response = await app.inject({
        method: 'DELETE',
        url: '/v2/acts/actor-1/versions/ver-1',
      });

      expect(response.statusCode).toBe(500);
      expect(mockClientQuery.mock.calls.at(-1)?.[0]).toBe('ROLLBACK');
      expect(mockClientRelease).toHaveBeenCalledTimes(1);
    });
  });

  describe('GET /v2/acts/:actorId/builds', () => {
    it('lists builds with joined version info', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ total: '1' }] }).mockResolvedValueOnce({
        rows: [createBuildRow({ version_number: '0.1', build_tag: 'latest' })],
      });

      const response = await app.inject({ method: 'GET', url: '/v2/acts/actor-1/builds' });

      expect(response.statusCode).toBe(200);
      const body = response.json();
      expect(body.data).toMatchObject({ total: 1, count: 1, offset: 0, limit: 1000, desc: true });
      expect(body.data.items[0]).toMatchObject({
        id: 'build-1',
        actorId: 'actor-1',
        versionNumber: '0.1',
        buildTag: 'latest',
        status: 'RUNNING',
        imageName: 'crawlee-cloud/test-actor:build-1',
      });
      expect(mockQuery.mock.calls[0]?.[0]).toContain('COUNT(*)');
      const [sql, params] = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(sql).toContain('LEFT JOIN actor_versions');
      expect(sql).toMatch(/ORDER BY b\.created_at DESC/i);
      expect(params).toEqual(['actor-1', 1000, 0]);
      // actor_definition can be up to ~3.5 MB per row (#112) — lists must select
      // explicit columns and never pull it.
      expect(sql).not.toMatch(/\bb\.\*|SELECT \*/);
      expect(sql).not.toContain('actor_definition');
    });

    it('nulls the joined fields for builds whose version was deleted', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ total: '1' }] })
        .mockResolvedValueOnce({ rows: [createBuildRow({ version_id: null })] });

      const response = await app.inject({ method: 'GET', url: '/v2/acts/actor-1/builds' });

      const item = response.json().data.items[0];
      expect(item.versionNumber).toBeNull();
      expect(item.buildTag).toBeNull();
    });
  });

  describe('POST /v2/acts/:actorId/builds', () => {
    it('creates a RUNNING build and queues the job in Redis', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ '?column?': 1 }] }) // version is the actor's
        .mockResolvedValueOnce({ rows: [createBuildRow()] });
      mockRedisRpush.mockResolvedValueOnce(1);

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/builds',
        payload: { versionId: 'ver-1', gitBranch: 'main', gitCommit: 'abc1234' },
      });

      expect(response.statusCode).toBe(201);
      const [versionSql, versionParams] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(versionSql).toContain('FROM actor_versions WHERE id = $1 AND actor_id = $2');
      expect(versionParams).toEqual(['ver-1', 'actor-1']);
      const [insertSql, insertParams] = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(insertSql).toContain("'RUNNING'");
      // Image name derives from the actor name + build id prefix.
      expect(insertParams[3]).toMatch(/^crawlee-cloud\/test-actor:[A-Za-z0-9_-]{8}$/);

      expect(mockRedisRpush).toHaveBeenCalledTimes(1);
      const [queueKey, jobJson] = mockRedisRpush.mock.calls[0] as [string, string];
      expect(queueKey).toBe('build_queue');
      const job = JSON.parse(jobJson) as Record<string, unknown>;
      expect(job).toMatchObject({
        actorId: 'actor-1',
        versionId: 'ver-1',
        gitBranch: 'main',
        gitCommit: 'abc1234',
      });
      expect(job.buildId).toBeTruthy();
      expect(job.imageName).toBe(insertParams[3]);
    });

    it("returns 404 without inserting or queueing when versionId is not the actor's", async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] }); // version lookup misses

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/builds',
        payload: { versionId: 'someone-elses-version' },
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error).toEqual({
        type: 'record-not-found',
        message: 'Version not found',
      });
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockRedisRpush).not.toHaveBeenCalled();
    });

    it('skips the version check when no versionId is sent', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [createBuildRow()] });
      mockRedisRpush.mockResolvedValueOnce(1);

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/builds',
        payload: {},
      });

      expect(response.statusCode).toBe(201);
      expect(mockQuery).toHaveBeenCalledTimes(1);
      expect(mockQuery.mock.calls[0][0]).toContain('INSERT INTO actor_builds');
    });

    it('returns 404 without queueing when the actor is missing', async () => {
      mockResolveActor.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/nope/builds',
        payload: {},
      });

      expect(response.statusCode).toBe(404);
      expect(mockRedisRpush).not.toHaveBeenCalled();
    });
  });

  describe('GET /v2/acts/:actorId/builds/:buildId', () => {
    it('returns the build scoped to the actor', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [createBuildRow()] });

      const response = await app.inject({ method: 'GET', url: '/v2/acts/actor-1/builds/build-1' });

      expect(response.statusCode).toBe(200);
      const [sql, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual(['build-1', 'actor-1']);
      // actor_definition is served only by the build-detail endpoints of #117.
      expect(sql).not.toContain('*');
      expect(sql).not.toContain('actor_definition');
    });

    it('returns 404 for a missing build', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({ method: 'GET', url: '/v2/acts/actor-1/builds/nope' });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('POST /v2/acts/:actorId/builds/:buildId/abort', () => {
    it('aborts a RUNNING build', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [createBuildRow({ status: 'ABORTED', finished_at: new Date() })],
      });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/builds/build-1/abort',
      });

      expect(response.statusCode).toBe(200);
      expect(response.json().data.status).toBe('ABORTED');
      const [sql] = mockQuery.mock.calls[0] as [string];
      // Only RUNNING builds are abortable — the guard lives in the WHERE.
      expect(sql).toContain("status = 'RUNNING'");
      expect(sql).toContain("SET status = 'ABORTED'");
    });

    it('returns 404 when the build is not running (or missing)', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/acts/actor-1/builds/build-1/abort',
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe('Build not found or not running');
    });
  });

  describe('GET /v2/acts/:actorId/builds/:buildId/logs', () => {
    it('reads the requested log window from Redis', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] }); // build is the actor's
      mockRedisLrange.mockResolvedValueOnce([
        JSON.stringify({ line: 'step 1' }),
        JSON.stringify({ line: 'step 2' }),
      ]);

      const response = await app.inject({
        method: 'GET',
        url: '/v2/acts/actor-1/builds/build-1/logs?offset=10&limit=2',
      });

      expect(response.statusCode).toBe(200);
      expect(mockRedisLrange).toHaveBeenCalledWith('build_logs:build-1', 10, 11);
      const [buildSql, buildParams] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(buildSql).toContain('FROM actor_builds WHERE id = $1 AND actor_id = $2');
      expect(buildParams).toEqual(['build-1', 'actor-1']);
      const body = response.json();
      expect(body.data).toMatchObject({ offset: 10, limit: 2, count: 2 });
      expect(body.data.items[1].line).toBe('step 2');
    });

    it('defaults to offset 0 and limit 100', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
      mockRedisLrange.mockResolvedValueOnce([]);

      const response = await app.inject({
        method: 'GET',
        url: '/v2/acts/actor-1/builds/build-1/logs',
      });

      expect(mockRedisLrange).toHaveBeenCalledWith('build_logs:build-1', 0, 99);
      expect(response.json().data.count).toBe(0);
    });

    // Found by the input robustness suite (#217): NaN and out-of-range bounds
    // went to LRANGE as-is, and Redis's refusal answered 500.
    it.each([
      ['offset=abc&limit=abc', 0, 99],
      ['offset=-5&limit=0', 0, 99],
      ['offset=99999999999999999999&limit=5000', 2 ** 32, 2 ** 32 + 999],
    ])('clamps %s to a valid LRANGE window', async (qs, start, stop) => {
      mockQuery.mockResolvedValueOnce({ rows: [{ '?column?': 1 }] });
      mockRedisLrange.mockResolvedValueOnce([]);

      const response = await app.inject({
        method: 'GET',
        url: `/v2/acts/actor-1/builds/build-1/logs?${qs}`,
      });

      expect(response.statusCode).toBe(200);
      expect(mockRedisLrange).toHaveBeenCalledWith('build_logs:build-1', start, stop);
    });
  });

  // #77: every registry route resolves :actorId to one of the caller's own
  // actors first. Another user's actor (or an unknown one) is a 404 before
  // any version/build query or Redis call runs.
  describe("another user's actor (#77)", () => {
    const routes: Array<{ method: 'GET' | 'POST' | 'DELETE'; path: string; payload?: object }> = [
      { method: 'GET', path: 'versions' },
      { method: 'POST', path: 'versions', payload: { versionNumber: '0.1' } },
      { method: 'GET', path: 'versions/ver-1' },
      { method: 'DELETE', path: 'versions/ver-1' },
      { method: 'GET', path: 'builds' },
      { method: 'POST', path: 'builds', payload: {} },
      { method: 'GET', path: 'builds/default' },
      { method: 'GET', path: 'builds/build-1' },
      { method: 'POST', path: 'builds/build-1/abort' },
      { method: 'GET', path: 'builds/build-1/logs' },
    ];

    it.each(routes)('$method /v2/acts/:actorId/$path returns 404', async (route) => {
      mockResolveActor.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: route.method,
        url: `/v2/acts/bobs-actor-id/${route.path}`,
        ...(route.payload ? { payload: route.payload } : {}),
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.type).toBe('record-not-found');
      // The lookup is scoped to the caller.
      const [, params] = mockResolveActor.mock.calls[0] as [string, unknown[]];
      expect(params.slice(0, 2)).toEqual(['bobs-actor-id', 'test-user-id']);
      expect(mockQuery).not.toHaveBeenCalled();
      expect(mockRedisRpush).not.toHaveBeenCalled();
      expect(mockRedisLrange).not.toHaveBeenCalled();
    });

    it.each([
      { method: 'GET' as const, path: 'builds/bobs-build' },
      { method: 'POST' as const, path: 'builds/bobs-build/abort' },
      { method: 'GET' as const, path: 'builds/bobs-build/logs' },
    ])("$method /v2/acts/:ownActor/$path returns 404 for another actor's build", async (route) => {
      // The build query filters on the resolved actor id, so a build of
      // another (user's) actor matches nothing.
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: route.method,
        url: `/v2/acts/actor-1/${route.path}`,
      });

      expect(response.statusCode).toBe(404);
      expect(response.json().error.type).toBe('record-not-found');
      const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual(['bobs-build', 'actor-1']);
      expect(mockRedisLrange).not.toHaveBeenCalled();
    });

    it('resolves username~name to the caller’s actor', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [createVersionRow()] });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/acts/alice~test-actor/versions',
      });

      expect(response.statusCode).toBe(200);
      const [, resolveParams] = mockResolveActor.mock.calls[0] as [string, unknown[]];
      expect(resolveParams).toEqual(['alice~test-actor', 'test-user-id', 'alice', 'test-actor']);
      // Versions are read by the resolved id, never the raw path param.
      const [, params] = mockQuery.mock.calls[0] as [string, unknown[]];
      expect(params).toEqual(['actor-1']);
    });
  });
});
