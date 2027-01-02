/**
 * Route scope of run-scoped tokens (src/auth/run-tokens.ts). Default deny:
 * anything not on the allowlist — including every route added later —
 * is refused. The end-to-end behaviour (403s, owner scoping) is covered by
 * test/integration/run-tokens.int.test.ts.
 */
import { describe, it, expect, vi } from 'vitest';

vi.mock('../src/db/index.js', () => ({ pool: { query: vi.fn() } }));

const { isRunTokenRouteAllowed, RUN_TOKEN_PREFIX } = await import('../src/auth/run-tokens.js');

const RUN = 'run-own';
const allowed = (method: string, url: string, params: Record<string, string> = {}) =>
  isRunTokenRouteAllowed(method, url, params, RUN);

describe('isRunTokenRouteAllowed', () => {
  it('uses a prefix the API-key branch never matches', () => {
    expect(RUN_TOKEN_PREFIX.startsWith('cp_')).toBe(false);
  });

  it.each([
    ['GET', '/v2/datasets'],
    ['POST', '/v2/datasets'],
    ['GET', '/v2/datasets/:datasetId/items'],
    ['POST', '/v2/datasets/:datasetId/items'],
    ['DELETE', '/v2/datasets/:datasetId'],
    ['PUT', '/v2/key-value-stores/:storeId/records/:key'],
    ['GET', '/v2/key-value-stores/:storeId/keys'],
    ['POST', '/v2/request-queues/:queueId/head/lock'],
    ['PUT', '/v2/request-queues/:queueId/requests/:requestId'],
    ['DELETE', '/v2/request-queues/:queueId/requests/:requestId/lock'],
    ['GET', '/v2/actor-runs'],
    ['GET', '/v2/actor-runs/:runId'],
    ['POST', '/v2/actor-runs/:runId/abort'],
    ['GET', '/v2/actor-runs/:runId/log'],
    ['GET', '/v2/acts/:actorId'],
    ['POST', '/v2/acts/:actorId/runs'],
    ['POST', '/v2/actors/:actorId/run-sync'],
    ['GET', '/v2/actor-builds/:buildId'],
    ['GET', '/v2/users/me'],
    ['GET', '/v2/users/me/limits'],
    ['GET', '/v2/acts/:actorId/runs/last'],
    ['GET', '/v2/actors/:actorId/runs/last'],
    ['POST', '/v2/acts/:actorId/runs/last/*'],
    ['PUT', '/v2/actors/:actorId/runs/last/*'],
    ['GET', '/v2/actor-runs/:runId/dataset'],
    ['DELETE', '/v2/actor-runs/:runId/request-queue/*'],
    ['PUT', '/v2/actor-runs/:runId/key-value-store/*'],
    // Actor tasks (#148): Actor.callTask / startTask.
    ['GET', '/v2/actor-tasks'],
    ['GET', '/v2/actor-tasks/:actorTaskId'],
    ['GET', '/v2/actor-tasks/:actorTaskId/input'],
    ['GET', '/v2/actor-tasks/:actorTaskId/runs'],
    ['POST', '/v2/actor-tasks/:actorTaskId/runs'],
    ['POST', '/v2/actor-tasks/:actorTaskId/run-sync'],
    ['GET', '/v2/actor-tasks/:actorTaskId/runs/last'],
    ['POST', '/v2/actor-tasks/:actorTaskId/runs/last/*'],
  ])('allows %s %s', (method, url) => {
    expect(allowed(method, url, { runId: 'some-child-run' })).toBe(true);
  });

  it.each([
    ['GET', '/v2/auth/me'],
    ['GET', '/v2/auth/api-keys'],
    ['POST', '/v2/auth/api-keys'],
    ['DELETE', '/v2/auth/api-keys/:keyId'],
    ['PUT', '/v2/users/me'],
    ['GET', '/v2/schedules'],
    ['POST', '/v2/schedules'],
    ['GET', '/v2/system/info'],
    ['GET', '/v2/scaler/status'],
    ['GET', '/metrics'],
    ['GET', '/v2/webhooks'],
    ['GET', '/v2/webhooks/:webhookId'],
    ['PUT', '/v2/webhooks/:webhookId'],
    ['DELETE', '/v2/webhooks/:webhookId'],
    ['POST', '/v2/acts'],
    ['PUT', '/v2/acts/:actorId'],
    ['DELETE', '/v2/actors/:actorId'],
    ['POST', '/v2/acts/:actorId/versions'],
    ['POST', '/v2/acts/:actorId/builds'],
    ['POST', '/v2/actor-runs/:runId/ingest-crawler-stats'],
    ['POST', '/v2/actor-runs/:runId/resurrect'],
    ['POST', '/v2/actor-runs/:runId/rerun'],
    ['GET', '/v2/actor-runs/costs'],
    ['GET', '/v2/some-future-route'],
    ['PUT', '/v2/acts/:actorId/runs/last'],
    ['POST', '/v2/actor-tasks'],
    ['PUT', '/v2/actor-tasks/:actorTaskId'],
    ['DELETE', '/v2/actor-tasks/:actorTaskId'],
    ['PUT', '/v2/actor-tasks/:actorTaskId/input'],
    ['GET', '/v2/actor-tasks/:actorTaskId/webhooks'],
    ['PATCH', '/v2/acts/:actorId/runs/last/*'],
  ])('denies %s %s', (method, url) => {
    expect(allowed(method, url, { runId: RUN })).toBe(false);
  });

  it('during the abort grace, opens only storages and its own run status/log', () => {
    const grace = (method: string, url: string, runId = RUN) =>
      isRunTokenRouteAllowed(method, url, { runId }, RUN, false);
    expect(grace('POST', '/v2/datasets/:datasetId/items')).toBe(true);
    expect(grace('PUT', '/v2/key-value-stores/:storeId/records/:key')).toBe(true);
    expect(grace('POST', '/v2/request-queues/:queueId/requests')).toBe(true);
    expect(grace('PUT', '/v2/actor-runs/:runId')).toBe(true);
    expect(grace('POST', '/v2/actor-runs/:runId/logs')).toBe(true);
    // No new runs, aborts, webhooks or reads of other runs' outputs.
    expect(grace('POST', '/v2/acts/:actorId/runs')).toBe(false);
    expect(grace('POST', '/v2/acts/:actorId/run-sync')).toBe(false);
    expect(grace('POST', '/v2/actor-runs/:runId/abort', 'other')).toBe(false);
    expect(grace('POST', '/v2/webhooks')).toBe(false);
    expect(grace('PUT', '/v2/actor-runs/:runId', 'other')).toBe(false);
    // Sibling runs' records and logs stay closed in the grace (reads too).
    expect(grace('GET', '/v2/actor-runs/:runId', 'other')).toBe(false);
    expect(grace('GET', '/v2/actor-runs/:runId/logs', 'other')).toBe(false);
    expect(grace('GET', '/v2/actor-runs/:runId')).toBe(true);
    // Forwarding routes stay closed in the grace, even for its own run.
    expect(grace('GET', '/v2/acts/:actorId/runs/last')).toBe(false);
    expect(grace('GET', '/v2/acts/:actorId/runs/last/*')).toBe(false);
    expect(grace('GET', '/v2/actor-runs/:runId/dataset/*')).toBe(false);
  });

  it('allows updating and logging to its own run only', () => {
    expect(allowed('PUT', '/v2/actor-runs/:runId', { runId: RUN })).toBe(true);
    expect(allowed('POST', '/v2/actor-runs/:runId/logs', { runId: RUN })).toBe(true);
    expect(allowed('PUT', '/v2/actor-runs/:runId', { runId: 'other' })).toBe(false);
    expect(allowed('POST', '/v2/actor-runs/:runId/logs', { runId: 'other' })).toBe(false);
  });

  it('lets POST /v2/webhooks through to the handler, which checks the run', () => {
    expect(allowed('POST', '/v2/webhooks', {})).toBe(true);
  });

  it('denies when the route is unknown (404 path has no routeOptions.url)', () => {
    expect(allowed('GET', '', {})).toBe(false);
  });
});
