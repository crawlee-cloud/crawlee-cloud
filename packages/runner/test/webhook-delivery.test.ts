/**
 * Tests for webhook delivery (queue.ts): triggerWebhooks fan-out and
 * attemptWebhookDelivery outcomes. The pg pool is a plain fake passed
 * through the DI parameters; the network is a mocked SSRF-safe dispatcher
 * (safe-http.ts has its own behavioural suite).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import type pg from 'pg';
import type * as SafeHttp from '../src/safe-http.js';

vi.mock('../src/safe-http.js', async (importOriginal) => {
  const actual = await importOriginal<typeof SafeHttp>();
  return { ...actual, safeRequest: vi.fn() };
});

import { attemptWebhookDelivery, triggerWebhooks, type RunJob } from '../src/queue.js';
import { safeRequest, SafeRequestError } from '../src/safe-http.js';

const safeRequestMock = vi.mocked(safeRequest);

function mockPool(...results: { rows: unknown[] }[]) {
  const query = vi.fn();
  for (const r of results) query.mockResolvedValueOnce(r);
  query.mockResolvedValue({ rows: [] });
  return { query } as unknown as pg.Pool & { query: ReturnType<typeof vi.fn> };
}

const RUN: RunJob = {
  id: 'run-1',
  actor_id: 'actor-1',
  user_id: 'user-1',
  status: 'SUCCEEDED',
  default_dataset_id: 'ds-1',
  default_key_value_store_id: 'kv-1',
  default_request_queue_id: 'rq-1',
  timeout_secs: 300,
  memory_mbytes: 1024,
  retry_count: 0,
  origin_run_id: null,
  run_after: null,
  started_at: new Date('2026-07-21T10:00:00Z'),
  finished_at: new Date('2026-07-21T10:05:00Z'),
  exit_code: 0,
};

const WEBHOOK = {
  id: 'wh-1',
  request_url: 'https://hooks.example.com/receive',
  payload_template: null,
  headers: null,
};

function stubFetch(response: {
  ok: boolean;
  status: number;
  body?: string;
  privateTarget?: boolean;
}) {
  safeRequestMock.mockReset();
  safeRequestMock.mockResolvedValue({
    ok: response.ok,
    status: response.status,
    body: response.body ?? '',
    truncated: false,
    url: WEBHOOK.request_url,
    privateTarget: response.privateTarget ?? false,
  });
  return safeRequestMock;
}

beforeEach(() => {
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  safeRequestMock.mockReset();
});

describe('attemptWebhookDelivery', () => {
  it('marks the delivery DELIVERED on a 2xx response', async () => {
    const fetchMock = stubFetch({ ok: true, status: 200, body: 'received' });
    const db = mockPool();

    await attemptWebhookDelivery('dlv-1', WEBHOOK, RUN, 'ACTOR.RUN.SUCCEEDED', db);

    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [url, init] = fetchMock.mock.calls[0] as [
      string,
      { method?: string; headers?: Record<string, string>; body?: string },
    ];
    expect(url).toBe(WEBHOOK.request_url);
    expect(init.method).toBe('POST');
    expect(init.headers['Content-Type']).toBe('application/json');
    const sent = JSON.parse(init.body) as {
      eventType: string;
      resource: { id: string; status: string; exitCode: number };
    };
    expect(sent.eventType).toBe('ACTOR.RUN.SUCCEEDED');
    expect(sent.resource.id).toBe('run-1');
    expect(sent.resource.status).toBe('SUCCEEDED');
    expect(sent.resource.exitCode).toBe(0);

    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'DELIVERED'");
    expect(params[1]).toBe(200);
    expect(params[2]).toBe('received');
    expect(params[3]).toBe('dlv-1');
  });

  it('does not store the body of a receiver reached through the private allowlist', async () => {
    stubFetch({ ok: true, status: 200, body: 'internal service data', privateTarget: true });
    const db = mockPool();

    await attemptWebhookDelivery('dlv-1', WEBHOOK, RUN, 'ACTOR.RUN.SUCCEEDED', db);

    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'DELIVERED'");
    expect(params[1]).toBe(200);
    expect(params[2]).toBe('');
  });

  it('merges custom webhook headers into the request', async () => {
    const fetchMock = stubFetch({ ok: true, status: 204 });
    const db = mockPool();

    await attemptWebhookDelivery(
      'dlv-1',
      { ...WEBHOOK, headers: { 'X-Auth': 'secret-header' } },
      RUN,
      'ACTOR.RUN.SUCCEEDED',
      db
    );

    const [, init] = fetchMock.mock.calls[0] as [
      string,
      { method?: string; headers?: Record<string, string>; body?: string },
    ];
    expect(init.headers['X-Auth']).toBe('secret-header');
  });

  it('applies the payload template with typed splicing', async () => {
    const fetchMock = stubFetch({ ok: true, status: 200 });
    const db = mockPool();

    await attemptWebhookDelivery(
      'dlv-1',
      { ...WEBHOOK, payload_template: '{"evt": "{{eventType}}", "data": "{{eventData}}"}' },
      RUN,
      'ACTOR.RUN.FAILED',
      db
    );

    const [, init] = fetchMock.mock.calls[0] as [
      string,
      { method?: string; headers?: Record<string, string>; body?: string },
    ];
    const sent = JSON.parse(init.body) as {
      evt: string;
      data: { actorId: string; actorRunId: string };
    };
    expect(sent.evt).toBe('ACTOR.RUN.FAILED');
    // "{{eventData}}" splices the object itself, not its stringification.
    expect(sent.data).toEqual({ actorId: 'actor-1', actorRunId: 'run-1' });
  });

  it("names the run's task in eventData and resource for a task run (#148)", async () => {
    const fetchMock = stubFetch({ ok: true, status: 200 });
    const db = mockPool();

    await attemptWebhookDelivery(
      'dlv-1',
      WEBHOOK,
      { ...RUN, actor_task_id: 'task-1' },
      'ACTOR.RUN.SUCCEEDED',
      db
    );

    const [, init] = fetchMock.mock.calls[0] as [string, { body: string }];
    const sent = JSON.parse(init.body) as {
      eventData: Record<string, unknown>;
      resource: Record<string, unknown>;
    };
    expect(sent.eventData).toEqual({
      actorId: 'actor-1',
      actorRunId: 'run-1',
      actorTaskId: 'task-1',
    });
    expect(sent.resource.actorTaskId).toBe('task-1');
  });

  it('schedules a retry with the first backoff delay on an HTTP error', async () => {
    stubFetch({ ok: false, status: 503, body: 'unavailable' });
    // scheduleRetry: SELECT attempt_count, then UPDATE with next_retry_at.
    const db = mockPool({ rows: [{ attempt_count: 0, max_attempts: 5 }] });

    await attemptWebhookDelivery('dlv-1', WEBHOOK, RUN, 'ACTOR.RUN.SUCCEEDED', db);

    expect(db.query).toHaveBeenCalledTimes(2);
    const [sql, params] = db.query.mock.calls[1] as [string, unknown[]];
    expect(sql).toContain('next_retry_at = NOW()');
    // [newAttempt, requestBody, responseStatus, responseBody, delaySecs, id]
    expect(params[0]).toBe(1);
    expect(params[2]).toBe(503);
    expect(params[3]).toBe('unavailable');
    expect(params[4]).toBe(10); // first rung of the backoff ladder
    expect(params[5]).toBe('dlv-1');
  });

  it('schedules a retry with a null status and a generic message on a network error', async () => {
    safeRequestMock.mockReset();
    safeRequestMock.mockRejectedValue(new SafeRequestError('NETWORK'));
    const db = mockPool({ rows: [{ attempt_count: 0, max_attempts: 5 }] });

    await attemptWebhookDelivery('dlv-1', WEBHOOK, RUN, 'ACTOR.RUN.SUCCEEDED', db);

    const [, params] = db.query.mock.calls[1] as [string, unknown[]];
    expect(params[2]).toBeNull();
    expect(params[3]).toBe('Webhook request failed (connection error)');
    // The body was rendered before fetch threw, so the stored copy is real.
    expect(typeof params[1]).toBe('string');
  });

  it('never stores raw error text, which can name internal hosts', async () => {
    safeRequestMock.mockReset();
    safeRequestMock.mockRejectedValue(new Error('connect ECONNREFUSED 10.0.0.7:5432'));
    const db = mockPool({ rows: [{ attempt_count: 0, max_attempts: 5 }] });

    await attemptWebhookDelivery('dlv-1', WEBHOOK, RUN, 'ACTOR.RUN.SUCCEEDED', db);

    const [, params] = db.query.mock.calls[1] as [string, unknown[]];
    expect(params[3]).toBe('Webhook request failed');
  });

  it('fails permanently (no retry) when the URL targets a private address', async () => {
    // Real dispatcher: an IP-literal target is refused before any DNS or socket.
    const actual = await vi.importActual<typeof SafeHttp>('../src/safe-http.js');
    safeRequestMock.mockReset();
    safeRequestMock.mockImplementation(actual.safeRequest);
    const db = mockPool();

    await attemptWebhookDelivery(
      'dlv-1',
      { ...WEBHOOK, request_url: 'http://[::ffff:169.254.169.254]/latest' },
      RUN,
      'ACTOR.RUN.SUCCEEDED',
      db
    );

    expect(db.query).toHaveBeenCalledTimes(1);
    const [sql, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain("status = 'FAILED'");
    expect(sql).toContain('next_retry_at = NULL');
    expect(params[1]).toBe('Webhook URL targets a private/internal network address');
    expect(params[2]).toBe('dlv-1');
  });

  it('redacts secret-bearing template output in the stored request body only', async () => {
    const fetchMock = stubFetch({ ok: true, status: 200 });
    const db = mockPool();

    await attemptWebhookDelivery(
      'dlv-1',
      { ...WEBHOOK, payload_template: '{"apiToken": "rendered-secret-value-123"}' },
      RUN,
      'ACTOR.RUN.SUCCEEDED',
      db
    );

    // Receiver gets the raw secret…
    const [, init] = fetchMock.mock.calls[0] as [
      string,
      { method?: string; headers?: Record<string, string>; body?: string },
    ];
    expect(init.body).toContain('rendered-secret-value-123');
    // …while the persisted copy is masked.
    const [, params] = db.query.mock.calls[0] as [string, unknown[]];
    expect(params[0]).toContain('••• -123');
    expect(params[0]).not.toContain('rendered-secret-value-123');
  });
});

describe('triggerWebhooks', () => {
  it('translates hyphenated statuses to underscore event types and delivers', async () => {
    const fetchMock = stubFetch({ ok: true, status: 200 });
    const db = mockPool(
      { rows: [RUN] }, // run lookup
      { rows: [WEBHOOK] }, // matching webhooks
      { rows: [] } // delivery INSERT
    );

    await triggerWebhooks('run-1', 'TIMED-OUT', db);

    const [insertSql, insertParams] = db.query.mock.calls[2] as [string, unknown[]];
    expect(insertSql).toContain('INSERT INTO webhook_deliveries');
    expect(insertParams[3]).toBe('ACTOR.RUN.TIMED_OUT');
    // The webhook-match query filters on the translated event type.
    const [, matchParams] = db.query.mock.calls[1] as [string, unknown[]];
    expect(matchParams[0]).toBe('ACTOR.RUN.TIMED_OUT');
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it("matches only the run owner's webhooks (global ones included)", async () => {
    stubFetch({ ok: true, status: 200 });
    const db = mockPool({ rows: [RUN] }, { rows: [] });

    await triggerWebhooks('run-1', 'SUCCEEDED', db);

    // actor_id NULL means "all of the owner's actors", not every tenant's:
    // the owner predicate keeps user B's global webhook off user A's runs.
    const [matchSql, matchParams] = db.query.mock.calls[1] as [string, unknown[]];
    expect(matchSql).toContain('AND (actor_id IS NULL OR actor_id = $2)');
    expect(matchSql).toContain('AND user_id = $4');
    expect(matchParams).toEqual(['ACTOR.RUN.SUCCEEDED', 'actor-1', 'run-1', 'user-1', null]);
  });

  it("matches a task's webhooks only for runs started from that task (#148)", async () => {
    stubFetch({ ok: true, status: 200 });
    const db = mockPool({ rows: [{ ...RUN, actor_task_id: 'task-1' }] }, { rows: [] });

    await triggerWebhooks('run-1', 'SUCCEEDED', db);

    // A run of the actor itself passes NULL, which no task-scoped webhook matches.
    const [matchSql, matchParams] = db.query.mock.calls[1] as [string, unknown[]];
    expect(matchSql).toContain('AND (actor_task_id IS NULL OR actor_task_id = $5)');
    expect(matchParams).toEqual(['ACTOR.RUN.SUCCEEDED', 'actor-1', 'run-1', 'user-1', 'task-1']);
  });

  it('does nothing when the run row is gone', async () => {
    const fetchMock = stubFetch({ ok: true, status: 200 });
    const db = mockPool({ rows: [] });

    await triggerWebhooks('run-missing', 'SUCCEEDED', db);

    expect(db.query).toHaveBeenCalledTimes(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('does nothing when no webhooks match', async () => {
    const fetchMock = stubFetch({ ok: true, status: 200 });
    const db = mockPool({ rows: [RUN] }, { rows: [] });

    await triggerWebhooks('run-1', 'SUCCEEDED', db);

    expect(db.query).toHaveBeenCalledTimes(2);
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
