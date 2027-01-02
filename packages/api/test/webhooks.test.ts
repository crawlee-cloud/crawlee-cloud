/**
 * Webhook Routes Tests
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { ZodError } from 'zod';
import type * as SafeHttp from '../src/lib/safe-http.js';

// Mock authenticate middleware BEFORE importing routes
vi.mock('../src/auth/middleware.js', () => ({
  authenticate: async (request: {
    headers: Record<string, string | string[] | undefined>;
    user?: { id: string; email: string; role: string; runId?: string };
  }) => {
    request.user = { id: 'test-user-id', email: 'test@example.com', role: 'user' };
    // Simulates a run-scoped token (Actor.addWebhook) for that run.
    const runId = request.headers['x-test-run-id'];
    if (typeof runId === 'string') request.user.runId = runId;
  },
}));

// The SSRF-safe dispatcher has its own behavioural suite (safe-http.test.ts);
// here it is mocked so route tests never open sockets.
vi.mock('../src/lib/safe-http.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SafeHttp>();
  return { ...actual, safeRequest: vi.fn() };
});

import { webhooksRoutes } from '../src/routes/webhooks.js';
import { safeRequest, SafeRequestError } from '../src/lib/safe-http.js';

const dispatched = (status: number, body: string) => ({
  ok: status >= 200 && status < 300,
  status,
  body,
  truncated: false,
  url: 'https://example.com/hook',
});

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

const createWebhookRow = (overrides = {}) => ({
  id: 'webhook-1',
  user_id: 'test-user-id',
  event_types: ['ACTOR.RUN.SUCCEEDED'],
  request_url: 'https://example.com/hook',
  payload_template: null,
  actor_id: null,
  run_id: null,
  headers: null,
  description: 'Test webhook',
  is_enabled: true,
  created_at: new Date(),
  modified_at: new Date(),
  ...overrides,
});

const createDeliveryRow = (overrides = {}) => ({
  id: 'delivery-1',
  webhook_id: 'webhook-1',
  run_id: 'run-1',
  event_type: 'ACTOR.RUN.SUCCEEDED',
  status: 'DELIVERED',
  attempt_count: 1,
  max_attempts: 3,
  next_retry_at: null,
  response_status: 200,
  response_body: '{"ok":true}',
  created_at: new Date(),
  finished_at: new Date(),
  ...overrides,
});

describe('Webhook Routes', () => {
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
    app.register(webhooksRoutes, { prefix: '/v2' });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockQuery.mockReset();
  });

  describe('POST /v2/webhooks', () => {
    it('should create a webhook', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [createWebhookRow()] });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        payload: {
          eventTypes: ['ACTOR.RUN.SUCCEEDED'],
          requestUrl: 'https://example.com/hook',
          description: 'Test webhook',
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.data.id).toBe('webhook-1');
      expect(body.data.eventTypes).toEqual(['ACTOR.RUN.SUCCEEDED']);
      expect(body.data.requestUrl).toBe('https://example.com/hook');
      expect(body.data.isEnabled).toBe(true);
    });

    it('a run token may only add a webhook for its own run', async () => {
      const hook = { eventTypes: ['ACTOR.RUN.SUCCEEDED'], requestUrl: 'https://example.com/hook' };
      const headers = { 'x-test-run-id': 'run-own' };

      // Global (no condition): refused before anything is written.
      const global = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        headers,
        payload: hook,
      });
      expect(global.statusCode).toBe(403);
      expect(mockQuery).not.toHaveBeenCalled();

      // Another run of the same owner: refused.
      mockQuery.mockResolvedValueOnce({ rows: [{ id: 'run-other', status: 'RUNNING' }] });
      const other = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        headers,
        payload: { ...hook, condition: { actorRunId: 'run-other' } },
      });
      expect(other.statusCode).toBe(403);
      expect(mockQuery).toHaveBeenCalledTimes(1); // the run lookup only

      // Its own run: created.
      mockQuery
        .mockResolvedValueOnce({ rows: [{ id: 'run-own', status: 'RUNNING' }] })
        .mockResolvedValueOnce({ rows: [createWebhookRow({ run_id: 'run-own' })] });
      const own = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        headers,
        payload: { ...hook, isAdHoc: true, condition: { actorRunId: 'run-own' } },
      });
      expect(own.statusCode).toBe(201);
    });

    it('should reject invalid request body', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        payload: {
          eventTypes: [],
          requestUrl: 'not-a-url',
        },
      });

      expect(response.statusCode).toBe(400);
    });

    // Apify defines ACTOR.RUN.CREATED and ACTOR.RUN.RESURRECTED but Crawlee
    // Cloud doesn't fire them yet — accepting subscriptions would create rows
    // that silently never deliver. The Zod enum closes that off; this asserts
    // the rejection. See docs/apify-compatibility.md "ACTOR.RUN.CREATED +
    // ACTOR.RUN.RESURRECTED events" row.
    it('rejects subscription to events Crawlee Cloud does not fire', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        payload: {
          eventTypes: ['ACTOR.RUN.CREATED'],
          requestUrl: 'https://example.com/hook',
        },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('GET /v2/webhooks', () => {
    it('should list user webhooks with real total from COUNT(*)', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ total: '2' }] }).mockResolvedValueOnce({
        rows: [
          createWebhookRow(),
          createWebhookRow({ id: 'webhook-2', description: 'Second webhook' }),
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/webhooks',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.items).toHaveLength(2);
      expect(body.data.total).toBe(2);
      expect(body.data.offset).toBe(0);
      expect(body.data.limit).toBe(100);
    });

    it('should return empty list when no webhooks exist', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ total: '0' }] })
        .mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/webhooks',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.items).toHaveLength(0);
      expect(body.data.total).toBe(0);
    });

    it('excludes per-run webhooks (run_id IS NOT NULL) from admin list', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ count: '0' }] }) // COUNT(*)
        .mockResolvedValueOnce({ rows: [] }); // page

      const response = await app.inject({ method: 'GET', url: '/v2/webhooks' });
      expect(response.statusCode).toBe(200);

      const queries = mockQuery.mock.calls.map((c) => c[0] as string);
      expect(queries.some((q) => /run_id\s+IS\s+NULL/i.test(q))).toBe(true);
    });

    it('honours ?q for substring search across (id, description, request_url)', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ total: '1' }] })
        .mockResolvedValueOnce({ rows: [createWebhookRow()] });

      await app.inject({ method: 'GET', url: '/v2/webhooks?q=example.com' });

      // Webhooks have no `name` column — search hits id/description/request_url.
      const sql = mockQuery.mock.calls[0]?.[0] as string;
      expect(sql).toContain('id ILIKE');
      expect(sql).toContain('description ILIKE');
      expect(sql).toContain('request_url ILIKE');
      expect(mockQuery.mock.calls[0]?.[1]).toEqual(['test-user-id', '%example.com%']);
    });

    it('?scope=run flips the filter to include only per-run webhooks', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ total: '0' }] })
        .mockResolvedValueOnce({ rows: [] });

      await app.inject({ method: 'GET', url: '/v2/webhooks?scope=run' });

      const sql = mockQuery.mock.calls[0]?.[0] as string;
      // scope=run uses `run_id IS NOT NULL`; the default catalog filter
      // (run_id IS NULL) MUST NOT appear or the predicate contradicts.
      expect(sql).toMatch(/run_id\s+IS\s+NOT\s+NULL/i);
      expect(sql).not.toMatch(/run_id\s+IS\s+NULL/i);
    });

    it('?scope=bogus is rejected with 400 and the valid-scope list', async () => {
      const response = await app.inject({ method: 'GET', url: '/v2/webhooks?scope=bogus' });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body);
      expect(body.error.type).toBe('invalid-scope');
      // The error message echoes the valid scopes so API users self-recover
      // without reading docs.
      expect(body.error.message).toMatch(/catalog, run, actor, task, global, all/);
      // Importantly, no DB query was issued — the validation short-circuits
      // before touching the connection pool.
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('?runActorId binds user_id INSIDE the runs subquery (cross-user isolation)', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ total: '0' }] })
        .mockResolvedValueOnce({ rows: [] });

      // Adversarial scenario: caller (authenticated as test-user-id) tries
      // to enumerate per-run hooks belonging to ANOTHER user's actor by
      // passing that actor's id. The subquery MUST scope to the caller's
      // user_id, not the target actor's owner — otherwise we leak the
      // existence (and configured URL / template) of hooks across users.
      await app.inject({
        method: 'GET',
        url: '/v2/webhooks?runActorId=actor-belonging-to-other-user',
      });

      const sql = mockQuery.mock.calls[0]?.[0] as string;
      const params = mockQuery.mock.calls[0]?.[1] as unknown[];

      // The subquery must filter runs by BOTH user_id AND actor_id, in
      // that order, against the caller's authenticated user_id ($1).
      // Without the user_id bind, a guessed runActorId would leak data.
      expect(sql).toMatch(
        /run_id\s+IN\s*\(\s*SELECT\s+id\s+FROM\s+runs\s+WHERE\s+user_id\s*=\s*\$1\s+AND\s+actor_id\s*=/i
      );
      // params[0] is the authenticated user's id (test-user-id from the
      // mocked authenticate middleware). The runActorId rides in a later
      // slot, NOT in $1 — verifying the bind order matches the SQL.
      expect(params[0]).toBe('test-user-id');
      expect(params).toContain('actor-belonging-to-other-user');
    });

    it('?runId narrows to one specific run and auto-relaxes the default scope', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ total: '0' }] })
        .mockResolvedValueOnce({ rows: [] });

      await app.inject({ method: 'GET', url: '/v2/webhooks?runId=run-xyz' });

      const sql = mockQuery.mock.calls[0]?.[0] as string;
      // When a context filter (runId) is set, the API auto-defaults scope
      // to 'all' instead of 'catalog' — otherwise the user'd get an empty
      // result (catalog requires run_id IS NULL, contradicting run_id = X).
      expect(sql).not.toMatch(/run_id\s+IS\s+NULL/i);
      expect(sql).toContain('run_id = $');
      expect(mockQuery.mock.calls[0]?.[1]).toContain('run-xyz');
    });
  });

  describe('GET /v2/webhooks/:webhookId', () => {
    it('should get webhook by id', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [createWebhookRow()] });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/webhooks/webhook-1',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.id).toBe('webhook-1');
    });

    it('should return 404 for non-existent webhook', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/webhooks/non-existent',
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body.error.message).toBe('Webhook not found');
    });

    // Per-run webhooks are reachable by exact ID even though they're hidden
    // from the admin list — the formatter must surface `runId` so operators
    // debugging delivery can see which run the webhook is bound to.
    it('surfaces runId on per-run webhooks', async () => {
      mockQuery.mockResolvedValueOnce({
        rows: [createWebhookRow({ run_id: 'run-1', actor_id: null })],
      });

      const response = await app.inject({ method: 'GET', url: '/v2/webhooks/webhook-1' });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.runId).toBe('run-1');
      expect(body.data.actorId).toBeNull();
    });
  });

  describe('PUT /v2/webhooks/:webhookId', () => {
    it('should update webhook', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ run_id: null }] }) // existence / per-run pre-check
        .mockResolvedValueOnce({
          rows: [createWebhookRow({ description: 'Updated description' })],
        });

      const response = await app.inject({
        method: 'PUT',
        url: '/v2/webhooks/webhook-1',
        payload: { description: 'Updated description' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.description).toBe('Updated description');
      // The UPDATE keeps `run_id IS NULL` as a race guard for per-run rows.
      const update = mockQuery.mock.calls
        .map((c) => c[0] as string)
        .find((q) => /^\s*UPDATE/i.test(q));
      expect(update).toMatch(/run_id\s+IS\s+NULL/i);
    });

    it('should return 404 for non-existent webhook', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'PUT',
        url: '/v2/webhooks/non-existent',
        payload: { description: 'Updated' },
      });

      expect(response.statusCode).toBe(404);
    });

    it('rejects PUT on a per-run webhook with a 400 that says why, without updating', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [{ run_id: 'run-1' }] });

      const response = await app.inject({
        method: 'PUT',
        url: '/v2/webhooks/webhook-1',
        payload: { isEnabled: false },
      });

      expect(response.statusCode).toBe(400);
      expect(JSON.parse(response.body).error.type).toBe('invalid-request');
      const queries = mockQuery.mock.calls.map((c) => c[0] as string);
      expect(queries.some((q) => /^\s*UPDATE/i.test(q))).toBe(false);
    });
  });

  describe('condition.actorTaskId (#148)', () => {
    const hook = { eventTypes: ['ACTOR.RUN.SUCCEEDED'], requestUrl: 'https://example.com/hook' };

    it('create resolves the task and stores actor_task_id', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ id: 'task-1', actor_id: 'actor-1' }] }) // resolveTask
        .mockResolvedValueOnce({ rows: [createWebhookRow({ actor_task_id: 'task-1' })] });
      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        payload: { ...hook, condition: { actorTaskId: 'alice~my-task' } },
      });
      expect(response.statusCode).toBe(201);
      expect(response.json().data.condition).toEqual({ actorTaskId: 'task-1' });
      const insert = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(insert[1][5]).toBeNull(); // actor_id
      expect(insert[1][6]).toBeNull(); // run_id
      expect(insert[1][10]).toBe('task-1');
    });

    it('404s for an unknown task', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] });
      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        payload: { ...hook, condition: { actorTaskId: 'nope' } },
      });
      expect(response.statusCode).toBe(404);
      expect(response.json().error.message).toBe('Actor task not found');
    });

    it('refuses actorId together with condition.actorTaskId', async () => {
      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks',
        payload: { ...hook, actorId: 'actor-1', condition: { actorTaskId: 'task-1' } },
      });
      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        'actorId and condition.actorTaskId are different scopes; send one of them'
      );
      expect(mockQuery).not.toHaveBeenCalled();
    });

    it('update retargets to the task, clearing the actor', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ run_id: null }] })
        .mockResolvedValueOnce({ rows: [{ id: 'task-1', actor_id: 'actor-1' }] })
        .mockResolvedValueOnce({ rows: [createWebhookRow({ actor_task_id: 'task-1' })] });
      const response = await app.inject({
        method: 'PUT',
        url: '/v2/webhooks/webhook-1',
        payload: { condition: { actorTaskId: 'task-1' } },
      });
      expect(response.statusCode).toBe(200);
      const [sql, values] = mockQuery.mock.calls[2] as [string, unknown[]];
      expect(sql).toContain('actor_id = $1');
      expect(sql).toContain('actor_task_id = $2');
      expect(values.slice(0, 2)).toEqual([null, 'task-1']);
    });

    it('condition: null clears every scope on update', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ run_id: null }] })
        .mockResolvedValueOnce({ rows: [createWebhookRow()] });
      const response = await app.inject({
        method: 'PUT',
        url: '/v2/webhooks/webhook-1',
        payload: { condition: null },
      });
      expect(response.statusCode).toBe(200);
      expect(response.json().data.condition).toEqual({});
      const [sql] = mockQuery.mock.calls[1] as [string, unknown[]];
      expect(sql).toContain('actor_task_id = $2');
    });

    it('GET ?scope=task filters task-bound webhooks', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [{ total: '0' }] })
        .mockResolvedValueOnce({ rows: [] });
      const response = await app.inject({ method: 'GET', url: '/v2/webhooks?scope=task' });
      expect(response.statusCode).toBe(200);
      const sqls = mockQuery.mock.calls.map((c) => c[0] as string);
      expect(sqls.every((q) => q.includes('actor_task_id IS NOT NULL'))).toBe(true);
    });
  });

  describe('DELETE /v2/webhooks/:webhookId', () => {
    it('should delete webhook', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 1, rows: [{ id: 'webhook-1' }] });

      const response = await app.inject({
        method: 'DELETE',
        url: '/v2/webhooks/webhook-1',
      });

      expect(response.statusCode).toBe(204);
    });

    it('should return 404 for missing webhook', async () => {
      mockQuery.mockResolvedValueOnce({ rowCount: 0, rows: [] });

      const response = await app.inject({
        method: 'DELETE',
        url: '/v2/webhooks/non-existent',
      });

      expect(response.statusCode).toBe(404);
      const body = JSON.parse(response.body);
      expect(body.error.message).toBe('Webhook not found');
    });
  });

  describe('GET /v2/webhooks/:webhookId/deliveries', () => {
    it('should list webhook deliveries', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [createWebhookRow()] }) // ownership check
        .mockResolvedValueOnce({ rows: [createDeliveryRow()] }) // deliveries
        .mockResolvedValueOnce({ rows: [{ count: '1' }] }); // count

      const response = await app.inject({
        method: 'GET',
        url: '/v2/webhooks/webhook-1/deliveries',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.items).toHaveLength(1);
      expect(body.data.items[0].id).toBe('delivery-1');
      expect(body.data.items[0].status).toBe('DELIVERED');
      expect(body.data.total).toBe(1);
    });

    it('should return 404 when webhook not found', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] }); // ownership check fails

      const response = await app.inject({
        method: 'GET',
        url: '/v2/webhooks/non-existent/deliveries',
      });

      expect(response.statusCode).toBe(404);
    });

    it('should support pagination parameters', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [createWebhookRow()] })
        .mockResolvedValueOnce({ rows: [] })
        .mockResolvedValueOnce({ rows: [{ count: '0' }] });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/webhooks/webhook-1/deliveries?offset=10&limit=5',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.offset).toBe(10);
      expect(body.data.limit).toBe(5);
    });
  });

  describe('POST /v2/webhooks/:webhookId/test', () => {
    // `fetchMock` is the mocked SSRF-safe dispatcher; no request leaves the test.
    const fetchMock = vi.mocked(safeRequest);

    beforeEach(() => {
      fetchMock.mockReset();
    });

    it('returns DELIVERED with the response status when receiver accepts the test event', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [createWebhookRow()] }) // ownership lookup
        .mockResolvedValueOnce({
          rows: [
            createDeliveryRow({ status: 'PENDING', response_status: null, response_body: null }),
          ],
        }) // INSERT ... RETURNING (initial PENDING row)
        .mockResolvedValueOnce({
          rows: [
            createDeliveryRow({ status: 'DELIVERED', response_status: 200, response_body: 'ok' }),
          ],
        }); // UPDATE ... RETURNING (final DELIVERED row)

      fetchMock.mockResolvedValue(dispatched(200, 'ok'));

      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks/webhook-1/test',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body) as {
        data: { status: string; responseStatus: number };
      };
      expect(body.data.status).toBe('DELIVERED');
      expect(body.data.responseStatus).toBe(200);
      expect(fetchMock).toHaveBeenCalledOnce();
      const [url, init] = fetchMock.mock.calls[0] as [string, { body: string }];
      expect(url).toBe('https://example.com/hook');
      const payload = JSON.parse(init.body) as { test: boolean; eventType: string };
      // Test payload must self-identify so receivers can opt out of side effects.
      expect(payload.test).toBe(true);
      expect(payload.eventType).toBe('ACTOR.RUN.SUCCEEDED');
    });

    it('returns FAILED with the receiver error body when delivery returns non-2xx', async () => {
      mockQuery
        .mockResolvedValueOnce({ rows: [createWebhookRow()] })
        .mockResolvedValueOnce({ rows: [createDeliveryRow({ status: 'PENDING' })] })
        .mockResolvedValueOnce({
          rows: [
            createDeliveryRow({
              status: 'FAILED',
              response_status: 503,
              response_body: 'service unavailable',
            }),
          ],
        });

      fetchMock.mockResolvedValue(dispatched(503, 'service unavailable'));

      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks/webhook-1/test',
      });

      // Use 502 to signal "test fired but the receiver rejected it" — distinct
      // from 200 (success) and 5xx-on-our-side (we didn't even reach them).
      expect(response.statusCode).toBe(502);
      const body = JSON.parse(response.body) as {
        data: { status: string; responseStatus: number; responseBody: string };
      };
      expect(body.data.status).toBe('FAILED');
      expect(body.data.responseStatus).toBe(503);
      expect(body.data.responseBody).toBe('service unavailable');
    });

    it('records a generic FAILED delivery when the dispatcher blocks the target', async () => {
      // Real dispatcher: an IP-literal private target is refused before any
      // DNS lookup or socket (proven in safe-http.test.ts).
      const actual = await vi.importActual<typeof SafeHttp>('../src/lib/safe-http.js');
      fetchMock.mockImplementation(actual.safeRequest);
      mockQuery
        .mockResolvedValueOnce({
          rows: [createWebhookRow({ request_url: 'http://[::ffff:169.254.169.254]/latest' })],
        })
        .mockResolvedValueOnce({ rows: [createDeliveryRow({ status: 'PENDING' })] })
        .mockResolvedValueOnce({
          rows: [
            createDeliveryRow({
              status: 'FAILED',
              response_status: null,
              response_body: 'Webhook URL targets a private/internal network address',
            }),
          ],
        });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks/webhook-1/test',
      });

      expect(response.statusCode).toBe(502);
      const [sql, params] = mockQuery.mock.calls[2] as [string, unknown[]];
      expect(sql).toContain('UPDATE webhook_deliveries');
      expect(params[0]).toBe('FAILED');
      expect(params[2]).toBeNull();
      expect(params[3]).toBe('Webhook URL targets a private/internal network address');
    });

    it('stores only a generic message when delivery fails at the network level', async () => {
      fetchMock.mockRejectedValue(new SafeRequestError('TIMEOUT'));
      mockQuery
        .mockResolvedValueOnce({ rows: [createWebhookRow()] })
        .mockResolvedValueOnce({ rows: [createDeliveryRow({ status: 'PENDING' })] })
        .mockResolvedValueOnce({ rows: [createDeliveryRow({ status: 'FAILED' })] });

      await app.inject({ method: 'POST', url: '/v2/webhooks/webhook-1/test' });

      const [, params] = mockQuery.mock.calls[2] as [string, unknown[]];
      expect(params[0]).toBe('FAILED');
      expect(params[3]).toBe('Webhook request timed out');
    });

    it('never stores raw error text, which can name internal hosts', async () => {
      fetchMock.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.7:5432'));
      mockQuery
        .mockResolvedValueOnce({ rows: [createWebhookRow()] })
        .mockResolvedValueOnce({ rows: [createDeliveryRow({ status: 'PENDING' })] })
        .mockResolvedValueOnce({ rows: [createDeliveryRow({ status: 'FAILED' })] });

      await app.inject({ method: 'POST', url: '/v2/webhooks/webhook-1/test' });

      const [, params] = mockQuery.mock.calls[2] as [string, unknown[]];
      expect(params[3]).toBe('Webhook request failed');
    });

    it('returns 404 when the webhook is owned by a different user', async () => {
      mockQuery.mockResolvedValueOnce({ rows: [] }); // ownership check fails

      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks/foreign/test',
      });

      expect(response.statusCode).toBe(404);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('uses the requested eventType from the body when subscribed', async () => {
      // Multi-event webhook with [SUCCEEDED, FAILED]. Test that requesting
      // FAILED specifically picks FAILED, not the first event (SUCCEEDED).
      const subscribed = ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED'];
      mockQuery
        .mockResolvedValueOnce({ rows: [createWebhookRow({ event_types: subscribed })] })
        .mockResolvedValueOnce({
          rows: [createDeliveryRow({ status: 'PENDING', event_type: 'ACTOR.RUN.FAILED' })],
        })
        .mockResolvedValueOnce({
          rows: [
            createDeliveryRow({
              status: 'DELIVERED',
              event_type: 'ACTOR.RUN.FAILED',
              response_status: 200,
              response_body: 'ok',
            }),
          ],
        });
      fetchMock.mockResolvedValue(dispatched(200, 'ok'));

      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks/webhook-1/test',
        payload: { eventType: 'ACTOR.RUN.FAILED' },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body) as { data: { eventType: string } };
      expect(body.data.eventType).toBe('ACTOR.RUN.FAILED');
      const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
      const payload = JSON.parse(init.body) as { eventType: string };
      expect(payload.eventType).toBe('ACTOR.RUN.FAILED');
    });

    it('synthetic test payload has the Apify-compatible shape with a full resource block', async () => {
      // Locks the wire contract receivers depend on. KEEP IN SYNC with the
      // runner's attemptWebhookDelivery default payload (queue.ts) — both
      // endpoints must produce the same shape so receivers tested with the
      // dashboard work in production unchanged.
      const subscribed = ['ACTOR.RUN.SUCCEEDED'];
      mockQuery
        .mockResolvedValueOnce({
          rows: [createWebhookRow({ event_types: subscribed, user_id: 'owner-123' })],
        })
        .mockResolvedValueOnce({ rows: [createDeliveryRow({ status: 'PENDING' })] })
        .mockResolvedValueOnce({
          rows: [createDeliveryRow({ status: 'DELIVERED', response_status: 200 })],
        });
      fetchMock.mockResolvedValue(dispatched(200, 'ok'));

      await app.inject({
        method: 'POST',
        url: '/v2/webhooks/webhook-1/test',
        payload: { eventType: 'ACTOR.RUN.SUCCEEDED' },
      });

      const init = fetchMock.mock.calls[0]?.[1] as { body: string };
      const sent = JSON.parse(init.body) as Record<string, unknown>;

      // Top-level shape (Apify webhook docs)
      expect(sent).toMatchObject({
        userId: 'owner-123',
        eventType: 'ACTOR.RUN.SUCCEEDED',
        test: true,
      });
      expect(sent.createdAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(sent.eventData).toMatchObject({
        actorId: expect.any(String),
        actorRunId: expect.any(String),
      });

      // Resource block — full run context. Receivers branch on these fields.
      const resource = sent.resource as Record<string, unknown>;
      expect(resource).toMatchObject({
        id: expect.any(String),
        actId: expect.any(String),
        userId: 'owner-123',
        usageTotalUsd: 0,
        status: 'SUCCEEDED',
        defaultDatasetId: expect.stringMatching(/^test-dataset-/),
        defaultKeyValueStoreId: expect.stringMatching(/^test-kv-/),
        defaultRequestQueueId: expect.stringMatching(/^test-rq-/),
        options: { timeoutSecs: 3600, memoryMbytes: 1024 },
        exitCode: 0, // SUCCEEDED → exit 0
        stats: {
          inputBodyLen: 0,
          restartCount: 0,
          resurrectCount: 0,
          runTimeSecs: expect.any(Number),
          computeUnits: 0,
        },
      });
      expect(resource.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
      expect(resource.finishedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    });

    it('exitCode reflects the eventType for terminal states', async () => {
      // FAILED/TIMED_OUT/ABORTED → non-zero exit. SUCCEEDED → 0. RUNNING → null.
      const cases = [
        { eventType: 'ACTOR.RUN.SUCCEEDED', expectedExit: 0 },
        { eventType: 'ACTOR.RUN.FAILED', expectedExit: 1 },
        { eventType: 'ACTOR.RUN.TIMED_OUT', expectedExit: 1 },
        { eventType: 'ACTOR.RUN.ABORTED', expectedExit: 1 },
      ];
      for (const { eventType, expectedExit } of cases) {
        mockQuery
          .mockResolvedValueOnce({ rows: [createWebhookRow({ event_types: [eventType] })] })
          .mockResolvedValueOnce({ rows: [createDeliveryRow({ status: 'PENDING' })] })
          .mockResolvedValueOnce({
            rows: [createDeliveryRow({ status: 'DELIVERED', response_status: 200 })],
          });
        fetchMock.mockResolvedValueOnce(dispatched(200, 'ok'));

        await app.inject({
          method: 'POST',
          url: '/v2/webhooks/webhook-1/test',
          payload: { eventType },
        });
        const init = fetchMock.mock.calls.at(-1)?.[1] as { body: string };
        const sent = JSON.parse(init.body) as { resource: { exitCode: number | null } };
        expect(sent.resource.exitCode).toBe(expectedExit);
      }
    });

    it('resource.status matches the requested eventType across all terminal states', async () => {
      // Regression: status used to be hardcoded to 'SUCCEEDED' regardless of
      // eventType, so a FAILED test fired an inconsistent payload at the
      // receiver (eventType=FAILED, status=SUCCEEDED). Status now lives in
      // resource.status (Apify-compat shape), and is derived from eventType.
      const cases: { eventType: string; expectedStatus: string }[] = [
        { eventType: 'ACTOR.RUN.FAILED', expectedStatus: 'FAILED' },
        { eventType: 'ACTOR.RUN.TIMED_OUT', expectedStatus: 'TIMED-OUT' },
        { eventType: 'ACTOR.RUN.ABORTED', expectedStatus: 'ABORTED' },
        { eventType: 'ACTOR.RUN.SUCCEEDED', expectedStatus: 'SUCCEEDED' },
      ];

      for (const { eventType, expectedStatus } of cases) {
        mockQuery
          .mockResolvedValueOnce({ rows: [createWebhookRow({ event_types: [eventType] })] })
          .mockResolvedValueOnce({
            rows: [createDeliveryRow({ status: 'PENDING', event_type: eventType })],
          })
          .mockResolvedValueOnce({
            rows: [
              createDeliveryRow({
                status: 'DELIVERED',
                event_type: eventType,
                response_status: 200,
              }),
            ],
          });
        fetchMock.mockResolvedValueOnce(dispatched(200, 'ok'));

        const response = await app.inject({
          method: 'POST',
          url: '/v2/webhooks/webhook-1/test',
          payload: { eventType },
        });

        expect(response.statusCode).toBe(200);
        const init = fetchMock.mock.calls.at(-1)?.[1] as { body: string };
        const sentPayload = JSON.parse(init.body) as {
          eventType: string;
          resource: { status: string };
        };
        expect(sentPayload.eventType).toBe(eventType);
        expect(sentPayload.resource.status).toBe(expectedStatus);
      }
    });

    it('rejects an eventType the webhook is not subscribed to', async () => {
      // Receivers shouldn't have to handle events the platform "promised" not
      // to send them. The test endpoint enforces subscription scope.
      mockQuery.mockResolvedValueOnce({
        rows: [createWebhookRow({ event_types: ['ACTOR.RUN.SUCCEEDED'] })],
      });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/webhooks/webhook-1/test',
        payload: { eventType: 'ACTOR.BUILD.FAILED' },
      });

      expect(response.statusCode).toBe(400);
      const body = JSON.parse(response.body) as { error: { type: string; message: string } };
      expect(body.error.type).toBe('invalid-event-type');
      expect(body.error.message).toContain('ACTOR.BUILD.FAILED');
      expect(body.error.message).toContain('ACTOR.RUN.SUCCEEDED');
      expect(fetchMock).not.toHaveBeenCalled();
    });
  });
});
