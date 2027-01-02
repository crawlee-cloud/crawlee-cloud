/**
 * Schedule Routes Tests
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';

// Mock authenticate middleware BEFORE importing routes
vi.mock('../src/auth/middleware.js', () => ({
  authenticate: async (request: { user?: { id: string; email: string; role: string } }) => {
    request.user = { id: 'test-user-id', email: 'test@example.com', role: 'user' };
  },
}));

import { schedulesRoutes } from '../src/routes/schedules.js';

const mockQuery = vi.fn();
vi.mock('../src/db/index.js', () => ({
  query: (...args: unknown[]) => mockQuery(...args) as unknown,
  pool: { query: vi.fn() },
}));

vi.mock('../src/storage/redis.js', () => ({
  redis: {
    get: vi.fn(),
    set: vi.fn(),
    publish: vi.fn(),
  },
}));

vi.mock('../src/scheduler.js', () => ({
  // computeNextRun is the only scheduler.js function the routes call now.
  // Return a fixed future Date so the POST/PATCH handlers can include it
  // in the INSERT/UPDATE without computing real cron semantics in tests.
  computeNextRun: vi.fn(() => new Date(Date.now() + 60_000)),
}));

const createScheduleRow = (overrides = {}) => ({
  id: 'schedule-1',
  user_id: 'test-user-id',
  actor_id: 'actor-1',
  name: 'My Schedule',
  cron_expression: '0 * * * *',
  timezone: 'UTC',
  is_enabled: true,
  input: null,
  last_run_at: null,
  next_run_at: null,
  created_at: new Date(),
  modified_at: new Date(),
  ...overrides,
});

describe('Schedule Routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    app.setErrorHandler((error: any, _request, reply) => {
      if (error instanceof ZodError) {
        return reply.status(400).send({
          error: {
            type: 'validation_error',
            message: 'Validation failed',
            details: error.errors,
          },
        });
      }
      reply.status(500).send({ error: { message: error.message } });
    });
    app.register(schedulesRoutes, { prefix: '/v2' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockQuery.mockReset();
  });

  describe('POST /v2/schedules', () => {
    it('should create a schedule', async () => {
      // First query: actor lookup
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'actor-1' }] });
      // Second query: INSERT
      mockQuery.mockResolvedValueOnce({ rows: [createScheduleRow()] });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/schedules',
        payload: {
          actorId: 'actor-1',
          name: 'My Schedule',
          cronExpression: '0 * * * *',
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.data.id).toBe('schedule-1');
      expect(body.data.actorId).toBe('actor-1');
      expect(body.data.name).toBe('My Schedule');
      expect(body.data.cronExpression).toBe('0 * * * *');
      expect(body.data.isEnabled).toBe(true);

      // POST must include a future Date in next_run_at so the next
      // scheduler tick fires without a warm-up cycle.
      const insertCall = mockQuery.mock.calls[1] as [string, unknown[]];
      const insertSql = insertCall[0];
      expect(insertSql).toContain('next_run_at');
      // Last bind param is next_run_at (per INSERT column order in route)
      const insertArgs = insertCall[1];
      const nextRunAtArg = insertArgs[insertArgs.length - 1];
      expect(nextRunAtArg).toBeInstanceOf(Date);
      expect((nextRunAtArg as Date).getTime()).toBeGreaterThan(Date.now());
    });

    it('should return 404 when actor not found', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/schedules',
        payload: {
          actorId: 'non-existent',
          name: 'My Schedule',
          cronExpression: '0 * * * *',
        },
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body.error.message).toBe('Actor not found');
    });

    it('should reject invalid cron expression', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v2/schedules',
        payload: {
          actorId: 'actor-1',
          name: 'My Schedule',
          cronExpression: 'not-valid',
        },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('GET /v2/schedules', () => {
    it('should list user schedules with real total from COUNT(*)', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ total: '0' }] })
        .mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/schedules',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.items).toHaveLength(0);
      expect(body.data.total).toBe(0);
      expect(body.data.offset).toBe(0);
      expect(body.data.limit).toBe(100);
    });

    it('should return schedules when they exist', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ total: '2' }] }).mockResolvedValueOnce({
        rows: [
          createScheduleRow(),
          createScheduleRow({ id: 'schedule-2', name: 'Second Schedule' }),
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/schedules',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.items).toHaveLength(2);
      expect(body.data.total).toBe(2);
    });
  });

  describe('GET /v2/schedules/:scheduleId', () => {
    it('should get schedule by id', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [createScheduleRow()] });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/schedules/schedule-1',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.id).toBe('schedule-1');
    });

    it('should return 404 for non-existent schedule', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/schedules/non-existent',
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body.error.message).toBe('Schedule not found');
    });
  });

  describe('PUT /v2/schedules/:scheduleId', () => {
    it('should update schedule', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [createScheduleRow({ name: 'Updated Name' })],
      });

      const response = await app.inject({
        method: 'PUT',
        url: '/v2/schedules/schedule-1',
        payload: { name: 'Updated Name' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.name).toBe('Updated Name');
    });

    it('should return 404 for non-existent schedule', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'PUT',
        url: '/v2/schedules/non-existent',
        payload: { name: 'Updated' },
      });

      expect(response.statusCode).toBe(404);
    });
  });

  describe('task targets (#148)', () => {
    const taskRow = { id: 'task-1', actor_id: 'actor-1', name: 'my-task', input: {} };
    const create = (payload: Record<string, unknown>) =>
      app.inject({
        method: 'POST',
        url: '/v2/schedules',
        payload: { name: 'S', cronExpression: '0 * * * *', ...payload },
      });

    it('creates a RUN_ACTOR_TASK schedule from actorTaskId', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [taskRow] });
      mockQuery.mockResolvedValueOnce({
        rows: [createScheduleRow({ actor_task_id: 'task-1', input: { a: 1 } })],
      });
      const response = await create({ actorTaskId: 'my-task', input: { a: 1 } });
      expect(response.statusCode).toBe(201);
      const data = response.json().data;
      expect(data.actorTaskId).toBe('task-1');
      expect(data.actions).toEqual([
        { id: 'schedule-1', type: 'RUN_ACTOR_TASK', actorTaskId: 'task-1', input: { a: 1 } },
      ]);
      const insert = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(insert[1].slice(2, 4)).toEqual(['actor-1', 'task-1']);
      expect(insert[1][8]).toBe(JSON.stringify({ a: 1 }));
    });

    it("creates one from a RUN_ACTOR_TASK action with the action's input", async () => {
      mockQuery.mockResolvedValueOnce({ rows: [taskRow] });
      mockQuery.mockResolvedValueOnce({
        rows: [createScheduleRow({ actor_task_id: 'task-1', input: ['not', 'an', 'object'] })],
      });
      const response = await create({
        actions: [{ type: 'RUN_ACTOR_TASK', actorTaskId: 'task-1', input: { b: 2 } }],
      });
      expect(response.statusCode).toBe(201);
      // A stored input that is not an object is reported as null on the action.
      expect(response.json().data.actions[0].input).toBeNull();
      const insert = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(insert[1][8]).toBe(JSON.stringify({ b: 2 }));
    });

    it('404s for an unknown task', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      const response = await create({ actorTaskId: 'nope' });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe('Actor task not found');
    });

    it('400s with no target, and with two targets', async () => {
      const none = await create({});
      expect(none.statusCode).toBe(400);
      expect(none.json().error.message).toBe('A schedule needs actorId, actorTaskId or one action');

      const two = await create({ actorId: 'a', actorTaskId: 't' });
      expect(two.statusCode).toBe(400);
      expect(two.json().error.type).toBe('invalid-input');
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('retargets to a task on update, setting actor_id and actor_task_id', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [taskRow] });
      mockQuery.mockResolvedValueOnce({ rows: [createScheduleRow({ actor_task_id: 'task-1' })] });
      const response = await app.inject({
        method: 'PUT',
        url: '/v2/schedules/schedule-1',
        payload: { actorTaskId: 'my-task', input: { c: 3 } },
      });
      expect(response.statusCode).toBe(200);
      const update = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(update[0]).toContain('actor_task_id = $2');
      expect(update[1].slice(0, 3)).toEqual(['actor-1', 'task-1', JSON.stringify({ c: 3 })]);
    });

    it('retargeting to an actor clears the task', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'actor-2' }] });
      mockQuery.mockResolvedValueOnce({ rows: [createScheduleRow({ actor_id: 'actor-2' })] });
      const response = await app.inject({
        method: 'PUT',
        url: '/v2/schedules/schedule-1',
        payload: { actorId: 'other' },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.actions[0].type).toBe('RUN_ACTOR');
      const update = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(update[1].slice(0, 2)).toEqual(['actor-2', null]);
    });

    it('update refuses an invalid or unknown target', async () => {
      const invalid = await app.inject({
        method: 'PUT',
        url: '/v2/schedules/schedule-1',
        payload: {
          actions: [{ type: 'RUN_ACTOR_TASK', actorTaskId: 't' }],
          input: { a: 1 },
        },
      });
      expect(invalid.statusCode).toBe(400);
      expect(invalid.json().error.message).toBe(
        'Set the input inside the action, not next to actions'
      );

      mockQuery.mockResolvedValueOnce({ rows: [] });
      const unknown = await app.inject({
        method: 'PUT',
        url: '/v2/schedules/schedule-1',
        payload: { actorTaskId: 'nope' },
      });
      expect(unknown.statusCode).toBe(404);
    });
  });

  describe('DELETE /v2/schedules/:scheduleId', () => {
    it('should delete schedule', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'schedule-1' }] });

      const response = await app.inject({
        method: 'DELETE',
        url: '/v2/schedules/schedule-1',
      });

      expect(response.statusCode).toBe(204);
    });

    it('should return 404 for missing schedule', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      const response = await app.inject({
        method: 'DELETE',
        url: '/v2/schedules/non-existent',
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body.error.message).toBe('Schedule not found');
    });
  });
});
