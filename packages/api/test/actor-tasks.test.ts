/**
 * Actor task routes (#148), unit level: /v2/actor-tasks CRUD, input merge,
 * task runs (lib/start-run.ts), run-sync and run-sync-get-dataset-items
 * (lib/run-sync.ts, lib/forward-request.ts), the task's webhooks and its
 * runs/last group. The database answers by SQL shape (dbAnswer); the
 * endpoints run-sync and runs/last forward to (dataset items, run sub-paths)
 * are stubs registered on the same app. The real behaviour against
 * PostgreSQL is in test/integration/actor-tasks.int.test.ts.
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';

// Mock authenticate middleware BEFORE importing routes. `x-test-run-id`
// makes the caller a run token of that run (origin ACTOR).
vi.mock('../src/auth/middleware.js', () => ({
  authenticate: async (request: {
    headers: Record<string, string | undefined>;
    user?: { id: string; email: string; role: string; runId?: string };
  }) => {
    const runId = request.headers['x-test-run-id'];
    request.user = {
      id: 'user-1',
      email: 'u@example.com',
      role: 'user',
      ...(runId ? { runId } : {}),
    };
  },
}));

type DbResult = { rows: unknown[]; rowCount?: number };
type DbAnswer = (sql: string, params: unknown[]) => DbResult | Error | undefined;
const queries: Array<{ sql: string; params: unknown[] }> = [];
let dbAnswer: DbAnswer = () => undefined;

vi.mock('../src/db/index.js', () => ({
  query: (sql: string, params: unknown[] = []) => {
    queries.push({ sql, params });
    const answer = dbAnswer(sql, params) ?? defaultAnswer(sql, params);
    return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
  },
}));

const mockResolveActor = vi.fn();
vi.mock('../src/lib/resolve-actor.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  resolveActor: (...args: unknown[]) => mockResolveActor(...args),
}));

const mockListRuns = vi.fn();
const mockLoadRun = vi.fn();
const mockSendRun = vi.fn();
vi.mock('../src/routes/runs.js', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  listRuns: (...args: unknown[]) => mockListRuns(...args),
  loadRun: (...args: unknown[]) => mockLoadRun(...args),
  sendRun: (...args: unknown[]) => mockSendRun(...args),
}));

const mockPutKVRecord = vi.fn().mockResolvedValue(undefined);
vi.mock('../src/storage/s3.js', () => ({
  putKVRecord: (...args: unknown[]) => mockPutKVRecord(...args),
}));

const mockPublish = vi.fn().mockResolvedValue(1);
const mockRedisSet = vi.fn().mockResolvedValue('OK');
vi.mock('../src/storage/redis.js', () => ({
  redis: {
    publish: (...args: unknown[]) => mockPublish(...args),
    set: (...args: unknown[]) => mockRedisSet(...args),
  },
}));

import { actorTasksRoutes, actorTaskLastRunRoutes } from '../src/routes/actor-tasks.js';
import { configureHttp } from '../src/http-setup.js';
import { runSyncLimits } from '../src/lib/run-sync.js';

const CREATED = new Date('2026-07-01T00:00:00Z');

function taskRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'task-1',
    user_id: 'user-1',
    actor_id: 'actor-1',
    name: 'my-task',
    title: 'My task',
    description: null,
    options: { timeoutSecs: 120 },
    input: { a: 1, b: 2 },
    created_at: CREATED,
    modified_at: CREATED,
    username: 'alice',
    actor_name: 'my-actor',
    actor_username: 'alice',
    ...overrides,
  };
}

function runRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'run-1',
    actor_id: 'actor-1',
    user_id: 'user-1',
    actor_task_id: 'task-1',
    status: 'READY',
    status_message: null,
    started_at: null,
    finished_at: null,
    default_dataset_id: 'ds-1',
    default_key_value_store_id: 'kv-1',
    default_request_queue_id: 'rq-1',
    timeout_secs: 120,
    memory_mbytes: 1024,
    container_url: null,
    created_at: CREATED,
    modified_at: CREATED,
    default_dataset_item_count: 0,
    ...overrides,
  };
}

function webhookRow(overrides: Record<string, unknown> = {}) {
  return {
    id: 'wh-1',
    user_id: 'user-1',
    event_types: ['ACTOR.RUN.SUCCEEDED'],
    request_url: 'https://example.com/hook',
    payload_template: null,
    actor_id: null,
    actor_task_id: 'task-1',
    run_id: null,
    headers: null,
    description: null,
    is_enabled: true,
    created_at: CREATED,
    modified_at: CREATED,
    ...overrides,
  };
}

/** The task resolveTask finds (for any reference), or null for none. */
let currentTask: ReturnType<typeof taskRow> | null;

function defaultAnswer(sql: string, params: unknown[]): DbResult {
  if (sql.includes('FROM actor_tasks t') && sql.includes('LIMIT 1')) {
    const found = currentTask ? [currentTask] : [];
    return { rows: found, rowCount: found.length };
  }
  if (sql.includes('AS total_runs, MAX(created_at)')) {
    return { rows: [{ total_runs: 0, last_run_started_at: null }] };
  }
  if (sql.startsWith('INSERT INTO runs') || sql.includes('INSERT INTO runs')) {
    return {
      rows: [
        runRow({
          id: params[0],
          timeout_secs: params[6],
          memory_mbytes: params[7],
          origin: params[10],
          actor_task_id: params[11],
        }),
      ],
      rowCount: 1,
    };
  }
  if (sql.includes('SELECT id FROM runs')) return { rows: [] };
  return { rows: [], rowCount: 1 };
}

describe('actor tasks routes', () => {
  let app: FastifyInstance;
  const datasetItemsCalls: Array<{ id: string; url: string }> = [];
  const runSubCalls: Array<{ method: string; url: string; body: unknown }> = [];

  beforeAll(async () => {
    app = Fastify();
    await configureHttp(app);
    await app.register(actorTasksRoutes, { prefix: '/v2' });
    await app.register(actorTaskLastRunRoutes, { prefix: '/v2' });
    // Stand-ins for the routes run-sync and runs/last forward to.
    app.get<{ Params: { id: string } }>('/v2/datasets/:id/items', async (request, reply) => {
      datasetItemsCalls.push({ id: request.params.id, url: request.url });
      reply.header('x-apify-pagination-total', '1');
      return [{ item: 1 }];
    });
    app.route({
      method: ['GET', 'POST', 'PUT', 'DELETE'],
      url: '/v2/actor-runs/:runId/*',
      handler: async (request) => {
        runSubCalls.push({ method: request.method, url: request.url, body: request.body });
        return { forwarded: request.url };
      },
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    queries.length = 0;
    datasetItemsCalls.length = 0;
    runSubCalls.length = 0;
    dbAnswer = () => undefined;
    currentTask = taskRow();
    mockResolveActor.mockReset().mockResolvedValue({
      id: 'actor-1',
      name: 'my-actor',
      default_run_options: null,
    });
    mockListRuns.mockReset();
    mockLoadRun.mockReset();
    mockSendRun.mockReset();
    mockPutKVRecord.mockClear();
    mockPublish.mockClear();
    mockRedisSet.mockClear();
    runSyncLimits.waitSecs = 300;
  });

  const lastSql = (fragment: string) => queries.filter((q) => q.sql.includes(fragment));

  describe('GET /v2/actor-tasks', () => {
    it('lists the tasks with stats, defaults and the real total', async () => {
      dbAnswer = (sql) => {
        if (sql.includes('COUNT(*)::text AS total FROM actor_tasks')) {
          return { rows: [{ total: '2' }] };
        }
        if (sql.includes('LEFT JOIN LATERAL')) {
          return {
            rows: [
              { ...taskRow(), total_runs: 3, last_run: CREATED },
              { ...taskRow({ id: 'task-2', name: 'other' }), total_runs: 0, last_run: null },
            ],
          };
        }
        return undefined;
      };
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks' });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data).toMatchObject({ total: 2, count: 2, offset: 0, limit: 100, desc: false });
      expect(data.items[0]).toMatchObject({
        id: 'task-1',
        actId: 'actor-1',
        actName: 'my-actor',
        username: 'alice',
        isPublic: false,
        stats: { totalRuns: 3, lastRunStartedAt: CREATED.toISOString() },
      });
      // A task that never ran has no lastRunStartedAt (Apify omits it).
      expect(data.items[1].stats).toEqual({ totalRuns: 0 });
      expect(lastSql('LEFT JOIN LATERAL')[0].sql).toContain('ASC');
    });

    it('honours offset, limit (clamped) and desc; an empty count is 0', async () => {
      dbAnswer = (sql) => (sql.includes('COUNT(*)::text') ? { rows: [] } : undefined);
      const res = await app.inject({
        method: 'GET',
        url: '/v2/actor-tasks?offset=5&limit=5000&desc=true',
      });
      expect(res.json().data).toMatchObject({
        total: 0,
        count: 0,
        offset: 5,
        limit: 1000,
        desc: true,
      });
      const page = lastSql('LEFT JOIN LATERAL')[0];
      expect(page.sql).toContain('DESC');
      expect(page.params).toEqual(['user-1', 1000, 5]);
    });

    it('limit=0 falls back to the default page size', async () => {
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks?limit=0' });
      expect(res.json().data.limit).toBe(100);
    });
  });

  describe('POST /v2/actor-tasks', () => {
    it('creates a task, storing only the options that have a value', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks',
        payload: {
          actId: 'my-actor',
          name: 'my-task',
          title: 'My task',
          options: { timeoutSecs: 120, memoryMbytes: null, build: undefined },
          input: { a: 1 },
        },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toMatchObject({
        id: 'task-1',
        stats: { totalRuns: 0 },
        removedAt: null,
      });
      const insert = lastSql('INSERT INTO actor_tasks')[0];
      expect(insert.params.slice(1)).toEqual([
        'user-1',
        'actor-1',
        'my-task',
        'My task',
        null,
        JSON.stringify({ timeoutSecs: 120 }),
        JSON.stringify({ a: 1 }),
      ]);
    });

    it('stores {} for no options and no input', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks',
        payload: { actId: 'my-actor', name: 'my-task' },
      });
      expect(res.statusCode).toBe(201);
      const insert = lastSql('INSERT INTO actor_tasks')[0];
      expect(insert.params.slice(4)).toEqual([null, null, '{}', '{}']);
    });

    it('404s for an actor the caller does not have', async () => {
      mockResolveActor.mockResolvedValue(null);
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks',
        payload: { actId: 'nope', name: 'my-task' },
      });
      expect(res.statusCode).toBe(404);
      expect(lastSql('INSERT INTO actor_tasks')).toHaveLength(0);
    });

    it('answers 400 actor-task-name-not-unique on a duplicate name', async () => {
      dbAnswer = (sql) =>
        sql.includes('INSERT INTO actor_tasks')
          ? Object.assign(new Error('dup'), {
              code: '23505',
              constraint: 'actor_tasks_user_id_name_key',
            })
          : undefined;
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks',
        payload: { actId: 'my-actor', name: 'my-task' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.type).toBe('actor-task-name-not-unique');
    });

    it('rethrows any other insert error (500)', async () => {
      dbAnswer = (sql) =>
        sql.includes('INSERT INTO actor_tasks')
          ? Object.assign(new Error('fk'), { code: '23503' })
          : undefined;
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks',
        payload: { actId: 'my-actor', name: 'my-task' },
      });
      expect(res.statusCode).toBe(500);
    });

    it('validates the body (400)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks',
        payload: { actId: 'my-actor', name: 'bad name!' },
      });
      expect(res.statusCode).toBe(400);
    });
  });

  describe('GET /v2/actor-tasks/:actorTaskId', () => {
    it('answers the task with its stats', async () => {
      dbAnswer = (sql) =>
        sql.includes('AS total_runs, MAX(created_at)')
          ? { rows: [{ total_runs: 4, last_run_started_at: CREATED }] }
          : undefined;
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/my-task' });
      expect(res.statusCode).toBe(200);
      expect(res.json().data).toMatchObject({
        id: 'task-1',
        options: { timeoutSecs: 120 },
        input: { a: 1, b: 2 },
        stats: { totalRuns: 4, lastRunStartedAt: CREATED.toISOString() },
      });
    });

    it('treats missing stats as a task that never ran', async () => {
      dbAnswer = (sql) => (sql.includes('AS total_runs') ? { rows: [] } : undefined);
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/task-1' });
      expect(res.json().data.stats).toEqual({ totalRuns: 0 });
    });

    it('resolves username~name', async () => {
      await app.inject({ method: 'GET', url: '/v2/actor-tasks/alice~my-task' });
      expect(lastSql('FROM actor_tasks t')[0].params).toEqual([
        'alice~my-task',
        'user-1',
        'alice',
        'my-task',
      ]);
    });

    it('404s for an unknown task', async () => {
      currentTask = null;
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/nope' });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.message).toBe('Actor task not found');
    });
  });

  describe('PUT /v2/actor-tasks/:actorTaskId', () => {
    it('sets only the fields sent', async () => {
      const res = await app.inject({
        method: 'PUT',
        url: '/v2/actor-tasks/task-1',
        payload: {
          name: 'renamed',
          title: null,
          description: 'd',
          options: { memoryMbytes: 256, build: null },
          input: null,
        },
      });
      expect(res.statusCode).toBe(200);
      const update = lastSql('UPDATE actor_tasks SET')[0];
      expect(update.sql).toContain('name = $1');
      expect(update.sql).toContain('input = $5');
      expect(update.params).toEqual([
        'renamed',
        null,
        'd',
        JSON.stringify({ memoryMbytes: 256 }),
        '{}',
        'task-1',
        'user-1',
      ]);
    });

    it('with no body only bumps modified_at', async () => {
      const res = await app.inject({ method: 'PUT', url: '/v2/actor-tasks/task-1' });
      expect(res.statusCode).toBe(200);
      const update = lastSql('UPDATE actor_tasks SET')[0];
      expect(update.params).toEqual(['task-1', 'user-1']);
    });

    it('sets the input when sent', async () => {
      await app.inject({
        method: 'PUT',
        url: '/v2/actor-tasks/task-1',
        payload: { input: { z: 1 } },
      });
      expect(lastSql('UPDATE actor_tasks SET')[0].params[0]).toBe(JSON.stringify({ z: 1 }));
    });

    it('404s for an unknown task', async () => {
      currentTask = null;
      const res = await app.inject({ method: 'PUT', url: '/v2/actor-tasks/nope', payload: {} });
      expect(res.statusCode).toBe(404);
    });

    it('404s when the task is deleted before the update', async () => {
      dbAnswer = (sql) =>
        sql.includes('UPDATE actor_tasks SET') ? { rows: [], rowCount: 0 } : undefined;
      const res = await app.inject({ method: 'PUT', url: '/v2/actor-tasks/task-1', payload: {} });
      expect(res.statusCode).toBe(404);
    });

    it('404s when the task is deleted after the update', async () => {
      let lookups = 0;
      dbAnswer = (sql) =>
        sql.includes('FROM actor_tasks t') && ++lookups === 2 ? { rows: [] } : undefined;
      const res = await app.inject({ method: 'PUT', url: '/v2/actor-tasks/task-1', payload: {} });
      expect(res.statusCode).toBe(404);
    });

    it('answers 400 on a duplicate name and rethrows other errors', async () => {
      dbAnswer = (sql) =>
        sql.includes('UPDATE actor_tasks SET')
          ? Object.assign(new Error('dup'), {
              code: '23505',
              constraint: 'actor_tasks_user_id_name_key',
            })
          : undefined;
      const dup = await app.inject({
        method: 'PUT',
        url: '/v2/actor-tasks/task-1',
        payload: { name: 'taken' },
      });
      expect(dup.statusCode).toBe(400);
      expect(dup.json().error.type).toBe('actor-task-name-not-unique');

      dbAnswer = (sql) => (sql.includes('UPDATE actor_tasks SET') ? new Error('boom') : undefined);
      const other = await app.inject({
        method: 'PUT',
        url: '/v2/actor-tasks/task-1',
        payload: { name: 'x' },
      });
      expect(other.statusCode).toBe(500);
    });
  });

  describe('DELETE /v2/actor-tasks/:actorTaskId', () => {
    it('deletes the task (204)', async () => {
      const res = await app.inject({ method: 'DELETE', url: '/v2/actor-tasks/task-1' });
      expect(res.statusCode).toBe(204);
      expect(lastSql('DELETE FROM actor_tasks')[0].params).toEqual(['task-1', 'user-1']);
    });

    it('404s for an unknown task', async () => {
      currentTask = null;
      const res = await app.inject({ method: 'DELETE', url: '/v2/actor-tasks/nope' });
      expect(res.statusCode).toBe(404);
      expect(lastSql('DELETE FROM actor_tasks')).toHaveLength(0);
    });
  });

  describe('/v2/actor-tasks/:actorTaskId/input', () => {
    it('GET answers the saved input without a data wrapper', async () => {
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/task-1/input' });
      expect(res.json()).toEqual({ a: 1, b: 2 });
    });

    it('GET 404s for an unknown task', async () => {
      currentTask = null;
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/nope/input' });
      expect(res.statusCode).toBe(404);
    });

    it('PUT merges the keys and answers the new input', async () => {
      dbAnswer = (sql) =>
        sql.includes('SET input = input ||') ? { rows: [{ input: { a: 9, b: 2 } }] } : undefined;
      const res = await app.inject({
        method: 'PUT',
        url: '/v2/actor-tasks/task-1/input',
        payload: { a: 9 },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ a: 9, b: 2 });
      expect(lastSql('SET input = input ||')[0].params).toEqual([
        'task-1',
        'user-1',
        JSON.stringify({ a: 9 }),
      ]);
    });

    it('PUT with no body merges nothing', async () => {
      dbAnswer = (sql) =>
        sql.includes('SET input = input ||') ? { rows: [{ input: { a: 1 } }] } : undefined;
      const res = await app.inject({ method: 'PUT', url: '/v2/actor-tasks/task-1/input' });
      expect(res.statusCode).toBe(200);
      expect(lastSql('SET input = input ||')[0].params[2]).toBe('{}');
    });

    it('PUT 404s for an unknown task, or one deleted meanwhile', async () => {
      currentTask = null;
      const unknown = await app.inject({
        method: 'PUT',
        url: '/v2/actor-tasks/nope/input',
        payload: {},
      });
      expect(unknown.statusCode).toBe(404);

      currentTask = taskRow();
      dbAnswer = (sql) => (sql.includes('SET input = input ||') ? { rows: [] } : undefined);
      const gone = await app.inject({
        method: 'PUT',
        url: '/v2/actor-tasks/task-1/input',
        payload: {},
      });
      expect(gone.statusCode).toBe(404);
    });
  });

  describe('GET /v2/actor-tasks/:actorTaskId/runs', () => {
    it("lists the task's runs through listRuns", async () => {
      mockListRuns.mockResolvedValue({ total: 0, items: [] });
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/task-1/runs?limit=5' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ data: { total: 0, items: [] } });
      expect(mockListRuns.mock.calls[0][0]).toBe('user-1');
      expect(mockListRuns.mock.calls[0][1]).toMatchObject({ limit: 5, actorTaskId: 'task-1' });
    });

    it('404s for an unknown task', async () => {
      currentTask = null;
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/nope/runs' });
      expect(res.statusCode).toBe(404);
      expect(mockListRuns).not.toHaveBeenCalled();
    });
  });

  describe('POST /v2/actor-tasks/:actorTaskId/runs', () => {
    const insertedRun = () => lastSql('INSERT INTO runs')[0].params;

    it("runs the saved input with the task's options", async () => {
      const res = await app.inject({ method: 'POST', url: '/v2/actor-tasks/task-1/runs' });
      expect(res.statusCode).toBe(201);
      expect(res.json().data).toMatchObject({ actId: 'actor-1', status: 'READY' });
      expect(mockPutKVRecord).toHaveBeenCalledWith(
        expect.any(String),
        'INPUT',
        JSON.stringify({ a: 1, b: 2 }),
        'application/json'
      );
      const params = insertedRun();
      expect(params[6]).toBe(120); // task timeoutSecs
      expect(params[7]).toBe(1024); // platform default memory
      expect(params[10]).toBe('API');
      expect(params[11]).toBe('task-1');
      expect(mockPublish).toHaveBeenCalledWith('run:new', params[0]);
    });

    it('an empty JSON body is no body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs',
        headers: { 'content-type': 'application/json' },
        payload: '',
      });
      expect(res.statusCode).toBe(201);
    });

    it("puts the body's keys on top of the saved input", async () => {
      await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs',
        payload: { b: 3, c: 4 },
      });
      expect(mockPutKVRecord.mock.calls[0][2]).toBe(JSON.stringify({ a: 1, b: 3, c: 4 }));
    });

    it('query options beat the task, the task beats the actor defaults', async () => {
      mockResolveActor.mockResolvedValue({
        id: 'actor-1',
        default_run_options: { timeoutSecs: 50, memoryMbytes: 512 },
      });
      await app.inject({ method: 'POST', url: '/v2/actor-tasks/task-1/runs?memory=2048' });
      expect(insertedRun().slice(6, 8)).toEqual([120, 2048]);

      queries.length = 0;
      currentTask = taskRow({ options: {} });
      await app.inject({ method: 'POST', url: '/v2/actor-tasks/task-1/runs' });
      expect(insertedRun().slice(6, 8)).toEqual([50, 512]);

      queries.length = 0;
      await app.inject({ method: 'POST', url: '/v2/actor-tasks/task-1/runs?timeout=7' });
      expect(insertedRun()[6]).toBe(7);
    });

    it('a run token starts an ACTOR-origin run', async () => {
      await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs',
        headers: { 'x-test-run-id': 'parent-run' },
      });
      expect(insertedRun()[10]).toBe('ACTOR');
    });

    it('stores envVars in Redis and persists ad-hoc webhooks', async () => {
      const webhooks = Buffer.from(
        JSON.stringify([
          {
            eventTypes: ['ACTOR.RUN.SUCCEEDED'],
            requestUrl: 'https://example.com/a',
            headersTemplate: '{"x-a":"1"}',
          },
          {
            eventTypes: ['ACTOR.RUN.FAILED'],
            requestUrl: 'https://example.com/b',
            headersTemplate: 'not json',
          },
        ])
      ).toString('base64');
      const envVars = Buffer.from(JSON.stringify({ FOO: 'bar' })).toString('base64');
      const res = await app.inject({
        method: 'POST',
        url: `/v2/actor-tasks/task-1/runs?webhooks=${encodeURIComponent(webhooks)}&envVars=${encodeURIComponent(envVars)}`,
      });
      expect(res.statusCode).toBe(201);
      expect(mockRedisSet).toHaveBeenCalledWith(
        expect.stringMatching(/^run:.*:envVars$/),
        JSON.stringify({ FOO: 'bar' }),
        'EX',
        86400
      );
      const hooks = lastSql('INSERT INTO webhooks');
      expect(hooks).toHaveLength(2);
      expect(hooks[0].params[6]).toBe(JSON.stringify({ 'x-a': '1' }));
      expect(hooks[1].params[6]).toBeNull();
    });

    it('stamps the latest successful build', async () => {
      dbAnswer = (sql) =>
        sql.includes('FROM actor_builds b')
          ? { rows: [{ build_id: 'b-1', build_number: '0.1.2' }] }
          : undefined;
      await app.inject({ method: 'POST', url: '/v2/actor-tasks/task-1/runs' });
      expect(insertedRun().slice(8, 10)).toEqual(['b-1', '0.1.2']);
    });

    it('waitForFinish answers the terminal run', async () => {
      mockLoadRun.mockResolvedValue(runRow({ status: 'SUCCEEDED' }));
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs?waitForFinish=5',
      });
      expect(res.statusCode).toBe(201);
      expect(res.json().data.status).toBe('SUCCEEDED');
    });

    it('waitForFinish falls back to the created run when the run vanished or the wait failed', async () => {
      mockLoadRun.mockResolvedValueOnce(null);
      const gone = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs?waitForFinish=5',
      });
      expect(gone.statusCode).toBe(201);
      expect(gone.json().data.status).toBe('READY');

      mockLoadRun.mockRejectedValueOnce(new Error('db down'));
      const failed = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs?waitForFinish=5',
      });
      expect(failed.statusCode).toBe(201);
      expect(failed.json().data.status).toBe('READY');
    });

    it('refuses a body that is not a JSON object (400)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs',
        payload: [1, 2],
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error.type).toBe('invalid-input');
    });

    it('refuses a non-JSON body (415)', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs',
        headers: { 'content-type': 'text/plain' },
        payload: 'hello',
      });
      expect(res.statusCode).toBe(415);
    });

    it('404s for an unknown task, or a task whose actor is gone', async () => {
      currentTask = null;
      const task = await app.inject({ method: 'POST', url: '/v2/actor-tasks/nope/runs' });
      expect(task.statusCode).toBe(404);
      expect(task.json().error.message).toBe('Actor task not found');

      currentTask = taskRow();
      mockResolveActor.mockResolvedValue(null);
      const actor = await app.inject({ method: 'POST', url: '/v2/actor-tasks/task-1/runs' });
      expect(actor.statusCode).toBe(404);
      expect(lastSql('INSERT INTO runs')).toHaveLength(0);
    });
  });

  describe('POST /v2/actor-tasks/:actorTaskId/run-sync', () => {
    it("relays the start route's answer", async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/my-task/run-sync?timeout=9',
        headers: { authorization: 'Bearer tok' },
        payload: { c: 1 },
      });
      expect(res.statusCode).toBe(201);
      expect(res.headers['content-type']).toContain('application/json');
      expect(res.json().data.status).toBe('READY');
      expect(insertedTimeout()).toBe(9);
      expect(mockPutKVRecord.mock.calls[0][2]).toBe(JSON.stringify({ a: 1, b: 2, c: 1 }));
    });

    it('relays a refusal unchanged', async () => {
      currentTask = null;
      const res = await app.inject({ method: 'POST', url: '/v2/actor-tasks/nope/run-sync' });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.message).toBe('Actor task not found');
    });

    function insertedTimeout() {
      return lastSql('INSERT INTO runs')[0].params[6];
    }
  });

  describe('/v2/actor-tasks/:actorTaskId/run-sync-get-dataset-items', () => {
    it("POST answers the run's dataset items with 201, without the run options", async () => {
      mockLoadRun.mockResolvedValue(runRow({ status: 'SUCCEEDED', default_dataset_id: 'ds-9' }));
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/run-sync-get-dataset-items?timeout=9&format=json&clean=1&&%E0%A4%A=x&memory%3D=1',
        payload: { c: 1 },
      });
      expect(res.statusCode).toBe(201);
      expect(res.json()).toEqual([{ item: 1 }]);
      expect(res.headers['x-apify-pagination-total']).toBe('1');
      expect(datasetItemsCalls).toHaveLength(1);
      expect(datasetItemsCalls[0].id).toBe('ds-9');
      expect(datasetItemsCalls[0].url).toBe(
        '/v2/datasets/ds-9/items?format=json&clean=1&%E0%A4%A=x&memory%3D=1'
      );
      expect(mockPutKVRecord.mock.calls[0][2]).toBe(JSON.stringify({ a: 1, b: 2, c: 1 }));
    });

    it('GET runs the saved input and forwards no query when there is none', async () => {
      mockLoadRun.mockResolvedValue(runRow({ status: 'SUCCEEDED' }));
      const res = await app.inject({
        method: 'GET',
        url: '/v2/actor-tasks/task-1/run-sync-get-dataset-items',
      });
      expect(res.statusCode).toBe(201);
      expect(datasetItemsCalls[0].url).toBe('/v2/datasets/ds-1/items');
      expect(mockPutKVRecord.mock.calls[0][2]).toBe(JSON.stringify({ a: 1, b: 2 }));
    });

    it('relays a refused start unchanged', async () => {
      currentTask = null;
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/nope/run-sync-get-dataset-items',
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.message).toBe('Actor task not found');
    });

    it('relays a 415 for a raw body', async () => {
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/run-sync-get-dataset-items',
        headers: { 'content-type': 'text/plain' },
        payload: 'hello',
      });
      expect(res.statusCode).toBe(415);
    });

    it('408 run-timeout-exceeded when the run does not finish in time', async () => {
      runSyncLimits.waitSecs = 0;
      mockLoadRun.mockResolvedValue(runRow({ status: 'RUNNING' }));
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/run-sync-get-dataset-items',
      });
      expect(res.statusCode).toBe(408);
      expect(res.json().error.type).toBe('run-timeout-exceeded');
    });

    it('408 when the run vanished', async () => {
      mockLoadRun.mockResolvedValue(null);
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/run-sync-get-dataset-items',
      });
      expect(res.statusCode).toBe(408);
    });

    it('answers the last state when a re-poll fails', async () => {
      mockLoadRun
        .mockResolvedValueOnce(runRow({ status: 'RUNNING' }))
        .mockRejectedValueOnce(new Error('db down'));
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/run-sync-get-dataset-items',
      });
      expect(res.statusCode).toBe(408);
    });

    it('400 run-failed for a run that did not succeed', async () => {
      mockLoadRun.mockResolvedValue(runRow({ id: 'run-x', status: 'FAILED' }));
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/run-sync-get-dataset-items',
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toEqual({
        type: 'run-failed',
        message: 'Actor run did not succeed (run ID: run-x, status: FAILED)',
      });
    });

    it('404 for a succeeded run without a default dataset', async () => {
      mockLoadRun.mockResolvedValue(runRow({ status: 'SUCCEEDED', default_dataset_id: null }));
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/run-sync-get-dataset-items',
      });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.message).toBe('Dataset not found');
    });
  });

  describe('GET /v2/actor-tasks/:actorTaskId/webhooks', () => {
    it("lists the task's webhooks, paginated", async () => {
      dbAnswer = (sql) => {
        if (sql.includes('COUNT(*)::text AS total FROM webhooks')) {
          return { rows: [{ total: '1' }] };
        }
        if (sql.includes('SELECT * FROM webhooks')) return { rows: [webhookRow()] };
        return undefined;
      };
      const res = await app.inject({
        method: 'GET',
        url: '/v2/actor-tasks/task-1/webhooks?offset=-3&limit=abc',
      });
      expect(res.statusCode).toBe(200);
      const data = res.json().data;
      expect(data).toMatchObject({ total: 1, count: 1, offset: 0, limit: 100, desc: true });
      expect(data.items[0].condition).toEqual({ actorTaskId: 'task-1' });
      expect(lastSql('SELECT * FROM webhooks')[0].params).toEqual(['user-1', 'task-1', 100, 0]);
    });

    it('clamps the limit and counts an empty answer as 0', async () => {
      dbAnswer = (sql) => (sql.includes('COUNT(*)::text AS total') ? { rows: [] } : undefined);
      const res = await app.inject({
        method: 'GET',
        url: '/v2/actor-tasks/task-1/webhooks?offset=2&limit=99999',
      });
      expect(res.json().data).toMatchObject({ total: 0, offset: 2, limit: 1000 });
    });

    it('404s for an unknown task', async () => {
      currentTask = null;
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/nope/webhooks' });
      expect(res.statusCode).toBe(404);
    });
  });

  describe('/v2/actor-tasks/:actorTaskId/runs/last', () => {
    it("answers the task's newest run through sendRun", async () => {
      dbAnswer = (sql) =>
        sql.includes('SELECT id FROM runs') ? { rows: [{ id: 'run-7' }] } : undefined;
      mockSendRun.mockImplementation(async (_req, _reply, runId: string) => ({
        data: { id: runId },
      }));
      const res = await app.inject({
        method: 'GET',
        url: '/v2/actor-tasks/task-1/runs/last?status=SUCCEEDED&origin=API',
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ data: { id: 'run-7' } });
      const sel = lastSql('SELECT id FROM runs')[0];
      expect(sel.sql).toContain('actor_task_id = $2');
      expect(sel.params).toEqual(['user-1', 'task-1', 'SUCCEEDED', 'API']);
    });

    it('404 for an unknown task, and for a task with no run', async () => {
      currentTask = null;
      const task = await app.inject({ method: 'GET', url: '/v2/actor-tasks/nope/runs/last' });
      expect(task.statusCode).toBe(404);
      expect(task.json().error.message).toBe('Actor task not found');

      currentTask = taskRow();
      const run = await app.inject({ method: 'GET', url: '/v2/actor-tasks/task-1/runs/last' });
      expect(run.statusCode).toBe(404);
      expect(run.json().error.message).toBe('Run not found');
    });

    it('forwards a sub-path to the run, without the selectors', async () => {
      dbAnswer = (sql) =>
        sql.includes('SELECT id FROM runs') ? { rows: [{ id: 'run-7' }] } : undefined;
      const res = await app.inject({
        method: 'POST',
        url: '/v2/actor-tasks/task-1/runs/last/abort?status=RUNNING&gracefully=true',
        headers: { 'content-type': 'application/json' },
        payload: '{"x":1}',
      });
      expect(res.statusCode).toBe(200);
      expect(runSubCalls[0]).toMatchObject({
        method: 'POST',
        url: '/v2/actor-runs/run-7/abort?gracefully=true',
        body: { x: 1 },
      });
    });

    it('404 page-not-found for a sub-path Apify does not serve', async () => {
      const res = await app.inject({ method: 'GET', url: '/v2/actor-tasks/task-1/runs/last/nope' });
      expect(res.statusCode).toBe(404);
      expect(res.json().error.type).toBe('page-not-found');
    });

    it('404 for a sub-path of a task with no run', async () => {
      const res = await app.inject({
        method: 'GET',
        url: '/v2/actor-tasks/task-1/runs/last/dataset/items',
      });
      expect(res.statusCode).toBe(404);
      expect(runSubCalls).toHaveLength(0);
    });
  });
});
