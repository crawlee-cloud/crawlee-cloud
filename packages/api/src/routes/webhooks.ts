/**
 * Webhook routes - CRUD endpoints for managing webhooks and viewing delivery history.
 */

import type { FastifyPluginAsync, FastifyReply } from 'fastify';
import { nanoid } from 'nanoid';
import type { z } from 'zod';
import {
  CreateWebhookSchema,
  UpdateWebhookSchema,
  TERMINAL_RUN_STATUSES,
  type RunStatus,
} from '@crawlee-cloud/contract';
import { resolveActor, ACTOR_NOT_FOUND } from '../lib/resolve-actor.js';
import { resolveTask, TASK_NOT_FOUND } from '../lib/resolve-task.js';
import { query } from '../db/index.js';
import { appendSearchCondition } from '../db/search.js';
import { authenticate } from '../auth/middleware.js';
import { applyWebhookTemplate } from '../webhooks/apply-template.js';
import { parsePrivateAllowlist, publicErrorMessage, safeRequest } from '../lib/safe-http.js';
import { config } from '../config.js';

/**
 * Redaction + length cap for the rendered webhook body before persisting
 * to `webhook_deliveries.request_body`. The receiver still gets the raw
 * bytes — only the stored copy is transformed. See the runner's identical
 * helper in `packages/runner/src/queue.ts` for full rationale; KEEP IN
 * SYNC with it (both code paths write to the same column from the same
 * threat model).
 */
const REQUEST_BODY_STORAGE_CAP = 4096;
// See packages/runner/src/queue.ts for the `key$` suffix-anchor rationale.
const SECRET_KEY_PATTERN = /auth|token|password|secret|cookie|signature|hmac|key$/i;
const MIN_REDACTED_VALUE_LEN = 8;

function redactSecretsForStorage(jsonString: string): string {
  let parsed: unknown;
  try {
    parsed = JSON.parse(jsonString);
  } catch {
    return jsonString.slice(0, REQUEST_BODY_STORAGE_CAP);
  }
  return JSON.stringify(walkAndRedact(parsed)).slice(0, REQUEST_BODY_STORAGE_CAP);
}

function walkAndRedact(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(walkAndRedact);
  if (node && typeof node === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(node as Record<string, unknown>)) {
      if (
        typeof v === 'string' &&
        v.length > MIN_REDACTED_VALUE_LEN &&
        SECRET_KEY_PATTERN.test(k)
      ) {
        out[k] = `••• ${v.slice(-4)}`;
      } else {
        out[k] = walkAndRedact(v);
      }
    }
    return out;
  }
  return node;
}

export interface WebhookRow {
  id: string;
  user_id: string;
  event_types: string[];
  request_url: string;
  payload_template: string | null;
  actor_id: string | null;
  /** condition.actorTaskId (#148): only runs started from that task. */
  actor_task_id: string | null;
  run_id: string | null;
  headers: Record<string, string> | null;
  description: string | null;
  is_enabled: boolean;
  created_at: Date;
  modified_at: Date;
}

interface DeliveryRow {
  id: string;
  webhook_id: string;
  run_id: string | null;
  event_type: string;
  status: string;
  attempt_count: number;
  max_attempts: number;
  next_retry_at: Date | null;
  response_status: number | null;
  response_body: string | null;
  request_body: string | null;
  created_at: Date;
  finished_at: Date | null;
}

type WebhookBody = Partial<z.infer<typeof CreateWebhookSchema>>;

/**
 * Where a webhook applies, from Apify's `condition` (or the legacy top-level
 * `actorId`). Before, `condition` was stripped by Zod and the row was stored
 * unscoped, so it fired for every run of the user (#149).
 *   condition.actorId    -> actor_id (resolved like actor routes: id, name, username~name)
 *   condition.actorTaskId-> actor_task_id (resolved like task routes, #148)
 *   condition.actorRunId -> run_id, as per-run webhooks from run start are stored
 *   condition: null / actorId: null -> global (clears the scope on update)
 * Setting one scope clears the other two (a webhook has at most one).
 * The legacy `actorId` goes through the same resolver, so it gets the same
 * ownership check and name resolution. Sent together with
 * `condition.actorId` (a GET -> PUT round trip does), both must name the
 * same actor.
 * Sends the error reply and returns null when the scope is invalid.
 */
async function resolveWebhookScope(
  data: WebhookBody,
  userId: string,
  reply: FastifyReply,
  allowRun: boolean
): Promise<{ actorId?: string | null; actorTaskId?: string | null; runId?: string | null } | null> {
  const resolveActorId = async (ref: string): Promise<string | null> => {
    const actor = await resolveActor(ref, userId);
    if (!actor) reply.status(404).send(ACTOR_NOT_FOUND);
    return actor?.id ?? null;
  };

  const condition = data.condition;
  if (condition === undefined || condition === null) {
    if (typeof data.actorId === 'string') {
      const actorId = await resolveActorId(data.actorId);
      return actorId ? { actorId, actorTaskId: null, runId: null } : null;
    }
    // Explicit null (either field) clears the scope; absent leaves it alone.
    return condition === null || data.actorId === null
      ? { actorId: null, actorTaskId: null, runId: null }
      : {};
  }
  if (condition.actorTaskId !== undefined) {
    if (typeof data.actorId === 'string') {
      reply.status(400).send({
        error: {
          type: 'invalid-request',
          message: 'actorId and condition.actorTaskId are different scopes; send one of them',
        },
      });
      return null;
    }
    const task = await resolveTask(condition.actorTaskId, userId);
    if (!task) {
      reply.status(404).send(TASK_NOT_FOUND);
      return null;
    }
    return { actorId: null, actorTaskId: task.id, runId: null };
  }
  if (condition.actorId !== undefined) {
    const actorId = await resolveActorId(condition.actorId);
    if (!actorId) return null;
    if (typeof data.actorId === 'string') {
      const legacyId = await resolveActorId(data.actorId);
      if (!legacyId) return null;
      if (legacyId !== actorId) {
        reply.status(400).send({
          error: {
            type: 'invalid-request',
            message: 'actorId and condition.actorId name different actors; send one of them',
          },
        });
        return null;
      }
    }
    return { actorId, actorTaskId: null, runId: null };
  }
  if (!allowRun) {
    reply.status(400).send({
      error: {
        type: 'invalid-request',
        message: 'A webhook cannot be moved to a run; create a new one with condition.actorRunId',
      },
    });
    return null;
  }
  const run = await query<{ id: string; status: RunStatus }>(
    'SELECT id, status FROM runs WHERE id = $1 AND user_id = $2',
    [condition.actorRunId, userId]
  );
  if (!run.rows[0]) {
    reply.status(404).send({ error: { type: 'record-not-found', message: 'Run not found' } });
    return null;
  }
  // The runner fires run webhooks once, when the run ends. A webhook for a
  // run that already ended would be accepted and never fire.
  if (TERMINAL_RUN_STATUSES.includes(run.rows[0].status)) {
    reply.status(400).send({
      error: {
        type: 'invalid-request',
        message: `Run ${run.rows[0].id} has already finished (${run.rows[0].status}); its webhooks would never fire`,
      },
    });
    return null;
  }
  return { actorId: null, actorTaskId: null, runId: run.rows[0].id };
}

/**
 * `headers`, or Apify's `headersTemplate` (a JSON-string object) when
 * `headers` is absent. `null` (what GET returns when there are none) clears
 * them; absent leaves them alone. Sends a 400 and returns false when the
 * template doesn't parse.
 */
function resolveHeaders(
  data: WebhookBody,
  reply: FastifyReply
): Record<string, string> | null | undefined | false {
  if (data.headers !== undefined) return data.headers;
  if (data.headersTemplate === undefined || data.headersTemplate === null) {
    return data.headersTemplate;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data.headersTemplate);
  } catch {
    parsed = undefined;
  }
  const valid =
    parsed !== null &&
    typeof parsed === 'object' &&
    !Array.isArray(parsed) &&
    Object.values(parsed).every((v) => typeof v === 'string');
  if (!valid) {
    reply.status(400).send({
      error: {
        type: 'validation_error',
        message: 'headersTemplate must be a JSON object with string values',
      },
    });
    return false;
  }
  return parsed as Record<string, string>;
}

export const webhooksRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);

  /**
   * POST /v2/webhooks - Create webhook
   */
  fastify.post<{ Body: WebhookBody }>('/webhooks', async (request, reply) => {
    const data = CreateWebhookSchema.parse(request.body);
    const scope = await resolveWebhookScope(data, request.user!.id, reply, true);
    if (!scope) return reply;
    // A run token (Actor.addWebhook) may only add a webhook for its own run.
    const tokenRunId = request.user!.runId;
    if (tokenRunId && scope.runId !== tokenRunId) {
      reply.status(403);
      return {
        error: {
          type: 'insufficient-permissions',
          message:
            'A run-scoped token can only add a webhook for its own run (condition.actorRunId)',
        },
      };
    }
    const headers = resolveHeaders(data, reply);
    if (headers === false) return reply;

    const id = nanoid();
    const result = await query<WebhookRow>(
      `INSERT INTO webhooks (id, user_id, event_types, request_url, payload_template, actor_id, run_id, headers, description, is_enabled, actor_task_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       RETURNING *`,
      [
        id,
        request.user!.id,
        data.eventTypes,
        data.requestUrl,
        data.payloadTemplate ?? null,
        scope.actorId ?? null,
        scope.runId ?? null,
        headers ? JSON.stringify(headers) : null,
        data.description ?? null,
        data.isEnabled ?? true,
        scope.actorTaskId ?? null,
      ]
    );

    reply.status(201);
    return { data: formatWebhook(result.rows[0]!) };
  });

  /**
   * GET /v2/webhooks - List user's webhooks
   *
   * `scope` selects which webhook flavor to return. Default `catalog`
   * preserves the original behavior (excludes per-run hooks), so existing
   * API consumers and the historical dashboard see no change. The other
   * scopes exist so operators can introspect per-run hooks for debugging
   * (e.g. "why isn't my receiver getting hit when I POST /acts/:id/runs
   * with a webhooks: [...] body?") without polluting the catalog view.
   *
   *   catalog (default) — anything that's NOT per-run (actor-scoped + global).
   *                       This is the "configured hooks" operator list.
   *   run               — per-run hooks only. One-shot, immutable post-dispatch,
   *                       created via POST /v2/acts/:id/runs. Accumulate.
   *   actor             — actor-bound hooks only.
   *   task              — task-bound hooks only (condition.actorTaskId).
   *   global            — neither actor-, task- nor run-bound (fires on every run).
   *   all               — no scope filter at all.
   *
   * Context filters (compose with `scope` via AND):
   *   runId=X           — narrow to webhooks bound to a specific run. Used by
   *                       the run detail page to surface "the hooks for THIS
   *                       run". Pair with scope=all (or just don't pass scope)
   *                       — defaults to 'catalog' would zero-out the result.
   *   runActorId=X      — narrow to per-run webhooks whose run belongs to
   *                       actor X (via a subquery against runs). Used by the
   *                       actor detail page to surface the per-run history
   *                       without dumping every actor's hooks. Pair with
   *                       scope=run for the intended result.
   *
   * When `runId` or `runActorId` is set, the scope param defaults to `all`
   * (not `catalog`) so callers get the obvious result without having to
   * remember to pass `scope=all`. Explicit scope wins if both are passed.
   */
  fastify.get<{
    Querystring: {
      offset?: string;
      limit?: string;
      q?: string;
      scope?: string;
      runId?: string;
      runActorId?: string;
    };
  }>('/webhooks', async (request, reply) => {
    const offset = Math.max(0, parseInt(request.query.offset || '0', 10) || 0);
    const limit = Math.min(1000, Math.max(1, parseInt(request.query.limit || '100', 10) || 100));

    const SCOPE_CLAUSES: Record<string, string> = {
      catalog: 'run_id IS NULL',
      run: 'run_id IS NOT NULL',
      actor: 'actor_id IS NOT NULL AND run_id IS NULL',
      task: 'actor_task_id IS NOT NULL',
      global: 'actor_id IS NULL AND actor_task_id IS NULL AND run_id IS NULL',
      all: 'TRUE',
    };
    // Auto-relax default scope when a context filter is present, so callers
    // don't have to pair runId/runActorId with `scope=all` to get a result.
    const hasContextFilter = !!(request.query.runId || request.query.runActorId);
    const scope = request.query.scope ?? (hasContextFilter ? 'all' : 'catalog');
    const scopeClause = SCOPE_CLAUSES[scope];
    if (!scopeClause) {
      reply.status(400);
      return {
        error: {
          type: 'invalid-scope',
          message: `Unknown scope "${scope}". Valid: ${Object.keys(SCOPE_CLAUSES).join(', ')}`,
        },
      };
    }

    // Webhooks have no `name` column — search instead matches against id,
    // description, and request_url so operators can find a hook by what
    // they typed in the description field or by domain.
    const params: unknown[] = [request.user!.id];
    let where = `user_id = $1 AND ${scopeClause}`;

    if (request.query.runId) {
      params.push(request.query.runId);
      where += ` AND run_id = $${params.length}`;
    }
    if (request.query.runActorId) {
      // Subquery (not JOIN) keeps the row shape clean — no risk of
      // duplicating webhook rows if multiple runs of the same actor
      // somehow shared a webhook (they can't today, but the constraint
      // is a UNIQUE on runs.id, not on the subquery result). Postgres
      // turns this into a semi-join either way. user_id scope on the
      // subquery prevents leaking webhooks for runs of other users'
      // actors via a guessed runActorId.
      params.push(request.query.runActorId);
      where += ` AND run_id IN (SELECT id FROM runs WHERE user_id = $1 AND actor_id = $${params.length})`;
    }

    where = appendSearchCondition(where, params, request.query.q || '', [
      'id',
      'description',
      'request_url',
    ]);

    const [countResult, pageResult] = await Promise.all([
      query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM webhooks WHERE ${where}`,
        params
      ),
      query<WebhookRow>(
        `SELECT * FROM webhooks WHERE ${where}
         ORDER BY created_at DESC, id DESC
         LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
    ]);

    const total = parseInt(countResult.rows[0]?.total ?? '0', 10);

    return {
      data: {
        total,
        count: pageResult.rows.length,
        offset,
        limit,
        // Newest first, always (see ORDER BY above).
        desc: true,
        items: pageResult.rows.map(formatWebhook),
      },
    };
  });

  /**
   * GET /v2/webhooks/:webhookId - Get single webhook (user-scoped)
   */
  fastify.get<{ Params: { webhookId: string } }>('/webhooks/:webhookId', async (request, reply) => {
    const { webhookId } = request.params;

    const result = await query<WebhookRow>(
      'SELECT * FROM webhooks WHERE id = $1 AND user_id = $2',
      [webhookId, request.user!.id]
    );

    if (!result.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Webhook not found' } };
    }

    return { data: formatWebhook(result.rows[0]) };
  });

  /**
   * PUT /v2/webhooks/:webhookId - Update webhook (user-scoped)
   */
  fastify.put<{
    Params: { webhookId: string };
    Body: WebhookBody;
  }>('/webhooks/:webhookId', async (request, reply) => {
    const { webhookId } = request.params;
    const updates = UpdateWebhookSchema.parse(request.body);

    // Per-run webhooks are readable (GET) but immutable: say so instead of
    // the 404 the guarded UPDATE below would produce.
    const existing = await query<{ run_id: string | null }>(
      'SELECT run_id FROM webhooks WHERE id = $1 AND user_id = $2',
      [webhookId, request.user!.id]
    );
    if (!existing.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Webhook not found' } };
    }
    if (existing.rows[0].run_id !== null) {
      reply.status(400);
      return {
        error: {
          type: 'invalid-request',
          message: 'Per-run webhooks cannot be updated; delete it and create a new one',
        },
      };
    }

    const scope = await resolveWebhookScope(updates, request.user!.id, reply, false);
    if (!scope) return reply;
    const headers = resolveHeaders(updates, reply);
    if (headers === false) return reply;

    const setClauses: string[] = ['modified_at = NOW()'];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (updates.eventTypes !== undefined) {
      setClauses.push(`event_types = $${paramIndex++}`);
      values.push(updates.eventTypes);
    }
    if (updates.requestUrl !== undefined) {
      setClauses.push(`request_url = $${paramIndex++}`);
      values.push(updates.requestUrl);
    }
    if (updates.payloadTemplate !== undefined) {
      setClauses.push(`payload_template = $${paramIndex++}`);
      values.push(updates.payloadTemplate);
    }
    if (scope.actorId !== undefined) {
      setClauses.push(`actor_id = $${paramIndex++}`);
      values.push(scope.actorId);
    }
    if (scope.actorTaskId !== undefined) {
      setClauses.push(`actor_task_id = $${paramIndex++}`);
      values.push(scope.actorTaskId);
    }
    if (headers !== undefined) {
      setClauses.push(`headers = $${paramIndex++}`);
      // SQL NULL, not the JSONB literal `null`, when clearing.
      values.push(headers === null ? null : JSON.stringify(headers));
    }
    if (updates.description !== undefined) {
      setClauses.push(`description = $${paramIndex++}`);
      values.push(updates.description);
    }
    if (updates.isEnabled !== undefined) {
      setClauses.push(`is_enabled = $${paramIndex++}`);
      values.push(updates.isEnabled);
    }

    values.push(webhookId);

    // Add user_id filter for authorization
    values.push(request.user!.id);
    // `run_id IS NULL` keeps per-run webhooks immutable (they would race
    // with delivery if mutated). The pre-check above already answers 400 for
    // them; this guard only matters if the row changes in between, and then
    // falls through to the 404 below. (DELETE allows per-run rows on purpose
    // — see comment below.)
    const result = await query<WebhookRow>(
      `UPDATE webhooks SET ${setClauses.join(', ')}
       WHERE id = $${paramIndex} AND user_id = $${paramIndex + 1}
         AND run_id IS NULL
       RETURNING *`,
      values
    );

    if (!result.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Webhook not found' } };
    }

    return { data: formatWebhook(result.rows[0]) };
  });

  /**
   * DELETE /v2/webhooks/:webhookId - Delete webhook (user-scoped)
   */
  fastify.delete<{ Params: { webhookId: string } }>(
    '/webhooks/:webhookId',
    async (request, reply) => {
      const { webhookId } = request.params;
      // Per-run webhooks (run_id IS NOT NULL) ARE allowed to be deleted —
      // this is an explicit "cancel pending deliveries" affordance for
      // operators. The CASCADE on runs deletion handles the common case;
      // manual DELETE is the rare-but-useful escape hatch. Inverse decision
      // vs. PUT (which is rejected) because DELETE is unambiguous in intent
      // while PUT could accidentally race with delivery.
      const result = await query(
        'DELETE FROM webhooks WHERE id = $1 AND user_id = $2 RETURNING id',
        [webhookId, request.user!.id]
      );

      if (result.rowCount === 0) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Webhook not found' } };
      }

      reply.status(204);
    }
  );

  /**
   * GET /v2/webhooks/:webhookId/deliveries - List delivery history (user-scoped, paginated)
   */
  fastify.get<{
    Params: { webhookId: string };
    Querystring: { offset?: string; limit?: string };
  }>('/webhooks/:webhookId/deliveries', async (request, reply) => {
    const { webhookId } = request.params;
    const offset = Math.max(0, parseInt(request.query.offset || '0', 10) || 0);
    const limit = Math.min(1000, Math.max(1, parseInt(request.query.limit || '100', 10) || 100));

    // Verify webhook ownership
    const webhook = await query<WebhookRow>(
      'SELECT * FROM webhooks WHERE id = $1 AND user_id = $2',
      [webhookId, request.user!.id]
    );

    if (!webhook.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Webhook not found' } };
    }

    const result = await query<DeliveryRow>(
      'SELECT * FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at DESC LIMIT $2 OFFSET $3',
      [webhookId, limit, offset]
    );

    const countResult = await query<{ count: string }>(
      'SELECT COUNT(*)::text AS count FROM webhook_deliveries WHERE webhook_id = $1',
      [webhookId]
    );

    const total = parseInt(countResult.rows[0]?.count ?? '0', 10);

    return {
      data: {
        total,
        count: result.rows.length,
        offset,
        limit,
        items: result.rows.map(formatDelivery),
      },
    };
  });

  /**
   * POST /v2/webhooks/:webhookId/test
   *
   * Fire a synthetic event at the webhook's configured URL — one shot, no
   * retries, 10s timeout. Records a row in `webhook_deliveries` with the
   * outcome so the test shows up in the same history the dashboard already
   * displays. The synthetic payload sets `test: true` and uses sentinel run
   * IDs so receivers can opt-out of side effects.
   *
   * Body (all optional):
   *   - eventType: string — pick a specific event the webhook is subscribed
   *     to. Useful when receivers branch by event (e.g. SUCCEEDED routes to
   *     a queue, FAILED posts to Slack). When omitted, defaults to the
   *     first configured event. To exercise *every* subscribed event the
   *     dashboard makes one parallel call per event with this field set.
   *
   * Synchronous: the response includes the delivery row so the UI can show
   * the result immediately without polling.
   */
  fastify.post<{
    Params: { webhookId: string };
    Body: { eventType?: string } | undefined;
  }>('/webhooks/:webhookId/test', async (request, reply) => {
    const { webhookId } = request.params;

    const webhookResult = await query<WebhookRow>(
      'SELECT * FROM webhooks WHERE id = $1 AND user_id = $2',
      [webhookId, request.user!.id]
    );
    const webhook = webhookResult.rows[0];
    if (!webhook) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Webhook not found' } };
    }

    // Default: first configured event. Override: any event the webhook is
    // subscribed to. Reject events the webhook isn't subscribed to so test
    // results match what the receiver would actually see in production —
    // receivers shouldn't have to handle events the platform "promised" not
    // to send them.
    const requestedEvent = request.body?.eventType;
    let eventType: string;
    if (requestedEvent) {
      if (!webhook.event_types.includes(requestedEvent)) {
        reply.status(400);
        return {
          error: {
            type: 'invalid-event-type',
            message: `Webhook is not subscribed to "${requestedEvent}". Subscribed: ${webhook.event_types.join(', ')}`,
          },
        };
      }
      eventType = requestedEvent;
    } else {
      eventType = webhook.event_types[0] ?? 'ACTOR.RUN.SUCCEEDED';
    }

    const deliveryId = nanoid();
    const result = await deliverTestWebhook(deliveryId, webhook, eventType);

    const formatted = formatDelivery(result);
    reply.status(result.status === 'DELIVERED' ? 200 : 502);
    return { data: formatted };
  });
};

/**
 * Apify-compatible webhook payload shape. Receivers reading documentation at
 * https://docs.apify.com/platform/integrations/webhooks expect this exact
 * structure, especially the `resource` block — that's where serious receivers
 * pull the full run context from (ids, status, timestamps, exit code, stats).
 *
 * Kept here AND mirrored in the runner's attemptWebhookDelivery default —
 * the snapshot test in webhooks.test.ts locks the shape so the two stay
 * aligned. The fields below are the minimum viable rich payload; expand
 * here when receivers need new fields.
 */
export interface WebhookRun {
  id: string;
  actorId: string;
  userId: string;
  status: string;
  startedAt: string | null;
  finishedAt: string | null;
  defaultDatasetId: string | null;
  defaultKeyValueStoreId: string | null;
  defaultRequestQueueId: string | null;
  timeoutSecs: number;
  memoryMbytes: number;
  buildId: string | null;
  buildNumber: string | null;
  exitCode: number | null;
  stats: {
    inputBodyLen: number;
    restartCount: number;
    resurrectCount: number;
    runTimeSecs: number;
    computeUnits: number;
  };
}

export interface WebhookPayload {
  userId: string;
  createdAt: string;
  eventType: string;
  eventData: { actorId: string; actorRunId: string };
  resource: {
    id: string;
    actId: string; // Apify alias for actorId
    userId: string;
    usageTotalUsd: number;
    status: string;
    startedAt: string | null;
    finishedAt: string | null;
    defaultDatasetId: string | null;
    defaultKeyValueStoreId: string | null;
    defaultRequestQueueId: string | null;
    options: { timeoutSecs: number; memoryMbytes: number };
    buildId: string | null;
    buildNumber: string | null;
    exitCode: number | null;
    stats: WebhookRun['stats'];
  };
  /** Marker so receivers can no-op side effects on test deliveries. */
  test?: boolean;
}

export function buildWebhookPayload(
  eventType: string,
  run: WebhookRun,
  options: { test?: boolean } = {}
): WebhookPayload {
  const payload: WebhookPayload = {
    userId: run.userId,
    createdAt: new Date().toISOString(),
    eventType,
    eventData: { actorId: run.actorId, actorRunId: run.id },
    resource: {
      id: run.id,
      actId: run.actorId,
      userId: run.userId,
      usageTotalUsd: 0, // Apify-shape parity; Crawlee Cloud has no usage tracking yet
      status: run.status,
      startedAt: run.startedAt,
      finishedAt: run.finishedAt,
      defaultDatasetId: run.defaultDatasetId,
      defaultKeyValueStoreId: run.defaultKeyValueStoreId,
      defaultRequestQueueId: run.defaultRequestQueueId,
      options: { timeoutSecs: run.timeoutSecs, memoryMbytes: run.memoryMbytes },
      buildId: run.buildId,
      buildNumber: run.buildNumber,
      exitCode: run.exitCode,
      stats: run.stats,
    },
  };
  if (options.test) payload.test = true;
  return payload;
}

/**
 * One-shot synthetic delivery. Mirrors the runner's production payload
 * shape so receivers don't need a different parser, but adds `test: true`
 * and sentinel run IDs so the receiver can no-op side effects if it wants.
 */
async function deliverTestWebhook(
  deliveryId: string,
  webhook: WebhookRow,
  eventType: string
): Promise<DeliveryRow> {
  const now = new Date();
  const testRunId = `test-${deliveryId}`;

  const baseInsert = await query<DeliveryRow>(
    `INSERT INTO webhook_deliveries
       (id, webhook_id, run_id, event_type, status, attempt_count, max_attempts, next_retry_at, created_at)
     VALUES ($1, $2, NULL, $3, 'PENDING', 0, 1, NULL, NOW())
     RETURNING *`,
    [deliveryId, webhook.id, eventType]
  );
  const initial = baseInsert.rows[0]!;

  // Derive `status` from the eventType so the synthetic run mirrors what
  // production would produce for a real run reaching this state. Production
  // event format is `ACTOR.RUN.${status.replace(/-/g, '_')}` — Apify uses
  // underscore in the event type but hyphen in the status string itself
  // (e.g., status='TIMED-OUT' -> event='ACTOR.RUN.TIMED_OUT'). The forward
  // translation lives in packages/runner/src/queue.ts:382; here we apply the
  // inverse so synthetic run rows carry Apify-canonical hyphen-form status.
  // Event types here are SUCCEEDED, FAILED, TIMED_OUT, ABORTED. Falls back
  // to SUCCEEDED for non-ACTOR.RUN events (future-proofing).
  const eventSegment = eventType.split('.').pop() ?? 'SUCCEEDED';
  const statusFromEventType = eventSegment === 'TIMED_OUT' ? 'TIMED-OUT' : eventSegment;

  // Synthetic run with realistic timing/IDs so receivers can exercise their
  // full parsing path. `test-` prefixed IDs let receivers tell test runs
  // apart from production at the data layer (in addition to `payload.test`).
  const startedAt = new Date(now.getTime() - 5 * 60 * 1000); // 5 minutes ago
  const finishedAt = ['RUNNING', 'READY'].includes(statusFromEventType) ? null : now;
  const exitCode =
    statusFromEventType === 'SUCCEEDED' ? 0 : statusFromEventType === 'RUNNING' ? null : 1;
  const syntheticRun: WebhookRun = {
    id: testRunId,
    actorId: `test-${webhook.actor_id ?? 'actor'}`,
    userId: webhook.user_id,
    status: statusFromEventType,
    startedAt: startedAt.toISOString(),
    finishedAt: finishedAt ? finishedAt.toISOString() : null,
    defaultDatasetId: `test-dataset-${deliveryId}`,
    defaultKeyValueStoreId: `test-kv-${deliveryId}`,
    defaultRequestQueueId: `test-rq-${deliveryId}`,
    timeoutSecs: 3600,
    memoryMbytes: 1024,
    buildId: `test-build-${deliveryId}`,
    buildNumber: '0.0.1',
    exitCode,
    stats: {
      inputBodyLen: 0,
      restartCount: 0,
      resurrectCount: 0,
      runTimeSecs: finishedAt ? Math.round((finishedAt.getTime() - startedAt.getTime()) / 1000) : 0,
      computeUnits: 0,
    },
  };
  // Apply the user's payload_template if set, so test webhooks exercise
  // the same engine production deliveries do. Without this, an operator
  // could test a webhook successfully and find their custom template
  // mangling production payloads.
  const defaultPayload = buildWebhookPayload(eventType, syntheticRun, { test: true });
  const payload = applyWebhookTemplate(
    webhook.payload_template,
    defaultPayload as unknown as Record<string, unknown>
  );
  // `rawBody` goes to the receiver (they need their real secrets to auth).
  // `requestBodyForStorage` is the redacted/capped form that lands in
  // webhook_deliveries — mirrors the runner's production-delivery path so
  // a test delivery and a real delivery store identically-shaped bytes.
  const rawBody = JSON.stringify(payload);
  const requestBodyForStorage = redactSecretsForStorage(rawBody);
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    ...(webhook.headers ?? {}),
  };

  let responseStatus: number | null = null;
  let responseBody = '';
  let ok = false;

  // SSRF-safe dispatch — the same client (byte-identical copy) the runner
  // uses for production deliveries: resolves + pins the receiver address,
  // re-checks every redirect hop, caps the body at
  // RESPONSE_BODY_STORAGE_CAP. On failure only a fixed, detail-free message
  // is stored: raw socket/DNS errors can name internal hosts and ports, and
  // response_body is shown in the dashboard.
  try {
    const response = await safeRequest(webhook.request_url, {
      method: 'POST',
      headers,
      body: rawBody,
      timeoutMs: 10_000,
      allowPrivate: parsePrivateAllowlist(config.webhookAllowPrivateCidrs),
    });
    responseStatus = response.status;
    // Internal receivers (private allowlist): don't echo their body back.
    responseBody = response.privateTarget ? '' : response.body;
    ok = response.ok;
  } catch (err) {
    responseBody = publicErrorMessage(err);
  }

  const finalStatus = ok ? 'DELIVERED' : 'FAILED';
  const updated = await query<DeliveryRow>(
    `UPDATE webhook_deliveries
     SET status = $1, attempt_count = 1,
         request_body = $2,
         response_status = $3, response_body = $4,
         finished_at = NOW()
     WHERE id = $5
     RETURNING *`,
    [finalStatus, requestBodyForStorage, responseStatus, responseBody, deliveryId]
  );
  return updated.rows[0] ?? initial;
}

export function formatWebhook(row: WebhookRow) {
  return {
    id: row.id,
    userId: row.user_id,
    eventTypes: row.event_types,
    requestUrl: row.request_url,
    payloadTemplate: row.payload_template,
    actorId: row.actor_id,
    // Surfaces the per-run scope on GET /v2/webhooks/:id so operators
    // debugging delivery can see which run a webhook belongs to without
    // hitting the database directly. Always null for admin webhooks.
    runId: row.run_id,
    // Apify shape of the same scope; `{}` (no condition) for a global
    // webhook, a Crawlee Cloud extension that fires for every run of the
    // user. The spec requires an object.
    condition: row.run_id
      ? { actorRunId: row.run_id }
      : row.actor_id
        ? { actorId: row.actor_id }
        : row.actor_task_id
          ? { actorTaskId: row.actor_task_id }
          : {},
    isAdHoc: row.run_id !== null,
    // Deliveries always verify TLS certificates (lib/safe-http.ts) ...
    ignoreSslErrors: false,
    // ... and failed ones are retried (webhook_deliveries.max_attempts).
    doNotRetry: false,
    headers: row.headers,
    headersTemplate: row.headers ? JSON.stringify(row.headers) : null,
    description: row.description,
    isEnabled: row.is_enabled,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
  };
}

function formatDelivery(row: DeliveryRow) {
  return {
    id: row.id,
    webhookId: row.webhook_id,
    runId: row.run_id,
    eventType: row.event_type,
    status: row.status,
    attemptCount: row.attempt_count,
    maxAttempts: row.max_attempts,
    nextRetryAt: row.next_retry_at,
    // The actual JSON body sent to the receiver on the latest attempt.
    // NULL for legacy rows (pre-migration) and for deliveries that failed
    // before the body was rendered (e.g., template rendering threw).
    // Surfaced verbatim — receivers
    // and operators need to see the exact bytes for debugging.
    requestBody: row.request_body,
    responseStatus: row.response_status,
    responseBody: row.response_body,
    createdAt: row.created_at,
    finishedAt: row.finished_at,
  };
}
