/**
 * Run-scoped API tokens.
 *
 * The runner mints one token per run (packages/runner/src/run-token.ts)
 * and passes it to the actor container as APIFY_TOKEN. This module
 * validates it and decides what it may do.
 *
 * A valid run token authenticates as the run's OWNER with role 'user', so
 * every existing owner check (`user_id = request.user.id`) applies: the
 * actor sees the owner's storages, runs and actors and nothing else, and
 * storages it creates belong to the owner. On top of that it is limited
 * to RUN_TOKEN_SCOPE below (default deny), which leaves out user and
 * API-key management, admin/system endpoints, schedules, webhooks (except
 * an ad-hoc webhook for its own run), actor, task and build management, and
 * the runner-only stats ingest.
 *
 * A token is accepted only while all of these hold:
 *   - its row exists (the runner deletes it when the container is gone;
 *     revokeRunTokens() does the same for API callers),
 *   - expires_at is in the future (run timeout + grace, set at mint),
 *   - its run is RUNNING — so Actor.fail() via PUT, the scaler's zombie
 *     reaper and normal completion end it immediately, even if the runner
 *     died before revoking — or was ABORTED less than
 *     RUN_TOKEN_ABORT_GRACE_SECS ago. An abort stops the container with
 *     SIGTERM and a 10 s grace (stopRun in the runner), and the SDK uses
 *     that time to persist state and flush pushData; refusing its token at
 *     once lost those writes. During that grace only storages and the
 *     run's own status message and log are open (no new runs, aborts,
 *     webhooks). The runner revokes the token as soon as the container is
 *     gone, so the window is normally the container's own shutdown; the
 *     cap only bounds it if the runner died.
 *
 * Validation is one indexed query per request and is never cached, so
 * revocation and status changes take effect on the next request on every
 * replica.
 *
 * KEEP-IN-SYNC with packages/runner/src/run-token.ts: prefix and hashing
 * (SHA-256 hex of the raw token).
 */
import { createHash } from 'node:crypto';
import { pool } from '../db/index.js';

export const RUN_TOKEN_PREFIX = 'cpr_';

export function hashRunToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * How long after an abort the run's token keeps working, so the actor can
 * finish its shutdown writes. Longer than the runner's 10 s stop grace.
 */
export const RUN_TOKEN_ABORT_GRACE_SECS = 30;

/**
 * Owner and run of a currently valid run token, or null. `running` is
 * false during the abort grace (see the module comment), when only
 * isRunTokenRouteAllowed's shutdown routes are open.
 */
export async function validateRunToken(
  token: string
): Promise<{ userId: string; runId: string; running: boolean } | null> {
  const result = await pool.query<{ user_id: string; run_id: string; status: string }>(
    `SELECT t.user_id, t.run_id, r.status
       FROM run_tokens t
       JOIN runs r ON r.id = t.run_id
      WHERE t.token_sha256 = $1
        AND t.expires_at > NOW()
        AND (r.status = 'RUNNING'
             OR (r.status = 'ABORTED'
                 AND r.finished_at > NOW() - make_interval(secs => $2)))`,
    [hashRunToken(token), RUN_TOKEN_ABORT_GRACE_SECS]
  );
  const row = result.rows[0];
  return row ? { userId: row.user_id, runId: row.run_id, running: row.status === 'RUNNING' } : null;
}

/**
 * Revoke every token of a run. Returns how many were removed. Safe to call
 * for runs that never had one.
 */
export async function revokeRunTokens(runId: string): Promise<number> {
  const result = await pool.query('DELETE FROM run_tokens WHERE run_id = $1', [runId]);
  return result.rowCount ?? 0;
}

/**
 * 'any': no extra check. 'own-run': `:runId` must be the token's run.
 * 'handler': the route handler restricts run tokens itself (the decision
 * depends on the parsed body), keyed off `request.user.runId`.
 * 'forward': the route only resolves which resource is meant and forwards
 * the request to that resource's own route (lib/forward-request.ts), where
 * this scope is checked again against the inner route. It reaches nothing
 * the token could not call directly.
 */
type Scope = 'any' | 'own-run' | 'handler' | 'forward';

/**
 * Routes a run token may call, keyed by `METHOD route-pattern` (Fastify's
 * routeOptions.url). 'own-run' routes additionally require `:runId` to be
 * the token's own run. Everything else is refused with 403.
 */
const RUN_TOKEN_SCOPE: ReadonlyMap<string, Scope> = (() => {
  const m = new Map<string, Scope>();
  const add = (methods: string[], url: string, scope: Scope = 'any') => {
    for (const method of methods) m.set(`${method} ${url}`, scope);
  };

  // Storages: full access within the owner's storages (Actor.pushData,
  // Actor.openDataset/KeyValueStore/RequestQueue, crawler queue locking).
  add(['GET', 'POST'], '/v2/datasets');
  add(['GET', 'DELETE'], '/v2/datasets/:datasetId');
  add(['GET', 'POST'], '/v2/datasets/:datasetId/items');
  add(['GET', 'POST'], '/v2/key-value-stores');
  add(['GET', 'DELETE'], '/v2/key-value-stores/:storeId');
  add(['GET'], '/v2/key-value-stores/:storeId/keys');
  add(['GET', 'PUT', 'DELETE'], '/v2/key-value-stores/:storeId/records/:key');
  add(['GET', 'POST'], '/v2/request-queues');
  add(['GET', 'DELETE'], '/v2/request-queues/:queueId');
  add(['GET'], '/v2/request-queues/:queueId/head');
  add(['POST'], '/v2/request-queues/:queueId/head/lock');
  add(['POST'], '/v2/request-queues/:queueId/requests');
  add(['POST'], '/v2/request-queues/:queueId/requests/batch');
  add(['GET', 'PUT'], '/v2/request-queues/:queueId/requests/:requestId');
  add(['PUT', 'DELETE'], '/v2/request-queues/:queueId/requests/:requestId/lock');

  // Runs: read the owner's runs (Actor.call / waitForFinish on child
  // runs), abort them, read their logs and outputs. Status updates and
  // log writes only for the token's own run.
  add(['GET'], '/v2/actor-runs');
  add(['GET'], '/v2/actor-runs/:runId');
  add(['PUT'], '/v2/actor-runs/:runId', 'own-run');
  add(['POST'], '/v2/actor-runs/:runId/abort');
  add(['GET'], '/v2/actor-runs/:runId/log');
  add(['GET'], '/v2/actor-runs/:runId/logs');
  add(['GET'], '/v2/actor-runs/:runId/logs/raw');
  add(['POST'], '/v2/actor-runs/:runId/logs', 'own-run');
  add(['GET'], '/v2/actor-runs/:runId/dataset/items');
  add(['GET'], '/v2/actor-runs/:runId/key-value-store/records/:key');
  // A run's default storages under its path (routes/run-storages.ts),
  // forwarded to the storage routes above.
  const forwarded = ['GET', 'POST', 'PUT', 'DELETE'];
  for (const storage of ['dataset', 'key-value-store', 'request-queue']) {
    add(forwarded, `/v2/actor-runs/:runId/${storage}`, 'forward');
    add(forwarded, `/v2/actor-runs/:runId/${storage}/*`, 'forward');
  }

  // Actors: read and start the owner's actors (Actor.call / Actor.start);
  // no create/update/delete, versions or builds.
  for (const seg of ['acts', 'actors']) {
    add(['GET'], `/v2/${seg}`);
    add(['GET'], `/v2/${seg}/:actorId`);
    add(['GET', 'POST'], `/v2/${seg}/:actorId/runs`);
    add(['POST'], `/v2/${seg}/:actorId/run-sync`);
    // Starts through the run route and reads the items through the dataset
    // route, both checked again as inner requests.
    add(['GET', 'POST'], `/v2/${seg}/:actorId/run-sync-get-dataset-items`);
    add(['GET'], `/v2/${seg}/:actorId/builds/default`);
    add(['GET'], `/v2/${seg}/:actorId/builds/:buildId`);
    // The actor's last run (routes/last-run.ts): the run object is GET
    // /v2/actor-runs/:runId's answer; every sub-path is forwarded to the
    // run's own route (so e.g. runs/last/resurrect stays refused).
    add(['GET'], `/v2/${seg}/:actorId/runs/last`);
    add(forwarded, `/v2/${seg}/:actorId/runs/last/*`, 'forward');
  }
  add(['GET'], '/v2/actor-builds/:buildId');

  // Actor tasks (#148): read and run the owner's tasks (Actor.callTask /
  // client.task(id).start/call), the same reach as the actors above; no
  // create/update/delete, input updates or task webhooks.
  add(['GET'], '/v2/actor-tasks');
  add(['GET'], '/v2/actor-tasks/:actorTaskId');
  add(['GET'], '/v2/actor-tasks/:actorTaskId/input');
  add(['GET', 'POST'], '/v2/actor-tasks/:actorTaskId/runs');
  add(['POST'], '/v2/actor-tasks/:actorTaskId/run-sync');
  add(['GET', 'POST'], '/v2/actor-tasks/:actorTaskId/run-sync-get-dataset-items');
  add(['GET'], '/v2/actor-tasks/:actorTaskId/runs/last');
  add(forwarded, '/v2/actor-tasks/:actorTaskId/runs/last/*', 'forward');

  // Actor.addWebhook(): an ad-hoc webhook for the token's own run only
  // (condition.actorRunId). The handler enforces that after resolving the
  // condition; actor-scoped and global webhooks, and every other webhook
  // route, stay refused.
  add(['POST'], '/v2/webhooks', 'handler');

  // The owner's profile (SDK proxy-password fallback) and limits; not PUT.
  add(['GET'], '/v2/users/me');
  add(['GET'], '/v2/users/me/limits');
  return m;
})();

/**
 * Routes still open to an aborted run's token during the shutdown grace:
 * its storages, and its own run's status message (PUT) and log.
 */
const SHUTDOWN_ROUTE =
  /^\/v2\/(?:datasets|key-value-stores|request-queues)(?:\/|$)|^\/v2\/actor-runs\/:runId(?:\/logs)?$/;

/**
 * Whether a run token for `tokenRunId` may call `method routeUrl`.
 * `routeUrl` is the matched route pattern (empty when no route matched).
 */
export function isRunTokenRouteAllowed(
  method: string,
  routeUrl: string | undefined,
  params: unknown,
  tokenRunId: string,
  /** False during the abort grace: only shutdown writes are allowed. */
  runActive = true
): boolean {
  if (!routeUrl) return false;
  // Fastify answers HEAD with the GET handler.
  const verb = method.toUpperCase() === 'HEAD' ? 'GET' : method.toUpperCase();
  const scope = RUN_TOKEN_SCOPE.get(`${verb} ${routeUrl}`);
  if (!scope) return false;
  if (!runActive) {
    if (!SHUTDOWN_ROUTE.test(routeUrl)) return false;
    // Run routes in the grace are the token's own run only, reads included.
    if (routeUrl.startsWith('/v2/actor-runs/')) {
      return (params as { runId?: unknown } | undefined)?.runId === tokenRunId;
    }
  }
  if (scope === 'own-run') {
    return (params as { runId?: unknown } | undefined)?.runId === tokenRunId;
  }
  return true;
}
