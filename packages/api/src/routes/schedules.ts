/**
 * Schedule routes - CRUD endpoints for managing cron-based Actor schedules.
 */

import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import {
  CreateScheduleSchema,
  UpdateScheduleSchema,
  scheduleTarget,
  type ScheduleTarget,
} from '@crawlee-cloud/contract';
import { query } from '../db/index.js';
import { appendSearchCondition } from '../db/search.js';
import { authenticate } from '../auth/middleware.js';
import { computeNextRun } from '../scheduler.js';
import { resolveActor, ACTOR_NOT_FOUND } from '../lib/resolve-actor.js';
import { resolveTask, TASK_NOT_FOUND } from '../lib/resolve-task.js';

interface ScheduleRow {
  id: string;
  user_id: string | null;
  actor_id: string;
  /** Set for a RUN_ACTOR_TASK schedule; actor_id is then the task's actor. */
  actor_task_id: string | null;
  name: string;
  cron_expression: string;
  timezone: string;
  is_enabled: boolean;
  input: unknown;
  last_run_at: Date | null;
  next_run_at: Date | null;
  created_at: Date;
  modified_at: Date;
}

/**
 * Resolve what a create or update body targets, for this user: the
 * schedule's actor_id and actor_task_id, or the error answer.
 */
async function resolveScheduleTarget(
  target: Exclude<ScheduleTarget, { kind: 'none' }>,
  userId: string
): Promise<
  | { ok: true; actorId: string; actorTaskId: string | null }
  | { ok: false; status: number; body: unknown }
> {
  if (target.kind === 'invalid') {
    return {
      ok: false,
      status: 400,
      body: { error: { type: 'invalid-input', message: target.message } },
    };
  }
  if (target.kind === 'task') {
    const task = await resolveTask(target.ref, userId);
    if (!task) return { ok: false, status: 404, body: TASK_NOT_FOUND };
    return { ok: true, actorId: task.actor_id, actorTaskId: task.id };
  }
  const actor = await resolveActor(target.ref, userId);
  if (!actor) return { ok: false, status: 404, body: ACTOR_NOT_FOUND };
  return { ok: true, actorId: actor.id, actorTaskId: null };
}

export const schedulesRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);

  /**
   * POST /v2/schedules - Create schedule
   */
  fastify.post<{
    Body: unknown;
  }>('/schedules', async (request, reply) => {
    const data = CreateScheduleSchema.parse(request.body);

    // What it runs: an actor or a task of this user (ID, name or
    // username~name), named by actorId, actorTaskId or Apify's actions.
    const target = scheduleTarget(data);
    if (target.kind === 'none') {
      reply.status(400);
      return {
        error: {
          type: 'invalid-input',
          message: 'A schedule needs actorId, actorTaskId or one action',
        },
      };
    }
    const resolved = await resolveScheduleTarget(target, request.user!.id);
    if (!resolved.ok) {
      reply.status(resolved.status);
      return resolved.body;
    }
    const input = target.kind === 'invalid' ? undefined : target.input;

    // Compute next_run_at so the next scheduler tick can pick it up without
    // a warm-up cycle. Invalid cron expressions are rejected at the route
    // boundary rather than silently delaying the first fire.
    let nextRunAt: Date;
    try {
      nextRunAt = computeNextRun(data.cronExpression, data.timezone ?? 'UTC');
    } catch (err) {
      reply.status(400);
      return { error: { message: `Invalid cron expression: ${(err as Error).message}` } };
    }

    const id = nanoid();
    const result = await query<ScheduleRow>(
      `INSERT INTO schedules (id, user_id, actor_id, actor_task_id, name, cron_expression, timezone, is_enabled, input, next_run_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       RETURNING *`,
      [
        id,
        request.user!.id,
        resolved.actorId,
        resolved.actorTaskId,
        data.name,
        data.cronExpression,
        data.timezone ?? 'UTC',
        data.isEnabled ?? true,
        input ? JSON.stringify(input) : null,
        nextRunAt,
      ]
    );

    reply.status(201);
    return { data: formatSchedule(result.rows[0]!) };
  });

  /**
   * GET /v2/schedules - List user's schedules
   */
  fastify.get<{
    Querystring: { offset?: string; limit?: string; q?: string };
  }>('/schedules', async (request) => {
    const offset = Math.max(0, parseInt(request.query.offset || '0', 10) || 0);
    const limit = Math.min(1000, Math.max(1, parseInt(request.query.limit || '100', 10) || 100));

    const params: unknown[] = [request.user!.id];
    const where = appendSearchCondition('user_id = $1', params, request.query.q || '', [
      'id',
      'name',
    ]);

    const [countResult, pageResult] = await Promise.all([
      query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM schedules WHERE ${where}`,
        params
      ),
      query<ScheduleRow>(
        `SELECT * FROM schedules WHERE ${where}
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
        items: pageResult.rows.map(formatSchedule),
      },
    };
  });

  /**
   * GET /v2/schedules/:scheduleId - Get single schedule (user-scoped)
   */
  fastify.get<{ Params: { scheduleId: string } }>(
    '/schedules/:scheduleId',
    async (request, reply) => {
      const { scheduleId } = request.params;

      const result = await query<ScheduleRow>(
        'SELECT * FROM schedules WHERE id = $1 AND user_id = $2',
        [scheduleId, request.user!.id]
      );

      if (!result.rows[0]) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Schedule not found' } };
      }

      return { data: formatSchedule(result.rows[0]) };
    }
  );

  /**
   * PUT /v2/schedules/:scheduleId - Update schedule (user-scoped)
   */
  fastify.put<{
    Params: { scheduleId: string };
    Body: unknown;
  }>('/schedules/:scheduleId', async (request, reply) => {
    const { scheduleId } = request.params;
    const updates = UpdateScheduleSchema.parse(request.body);

    // A new target (actorId, actorTaskId or actions) replaces the old one
    // whole: retargeting to an actor clears the task, and the other way
    // round. It must belong to the user.
    const target = scheduleTarget(updates);
    let retarget: { actorId: string; actorTaskId: string | null } | null = null;
    if (target.kind !== 'none') {
      const resolved = await resolveScheduleTarget(target, request.user!.id);
      if (!resolved.ok) {
        reply.status(resolved.status);
        return resolved.body;
      }
      retarget = resolved;
    }
    const newInput = target.kind === 'invalid' ? undefined : target.input;

    // Pre-validation: when cron_expression or timezone is changing, OR
    // when isEnabled is being flipped to true, we need a freshly-computed
    // next_run_at folded into the SAME UPDATE — so a bad cron value never
    // persists to the DB, and a re-enabled schedule doesn't inherit a
    // stale (past) next_run_at that would cause it to fire immediately.
    //
    // Gemini bot review on PR #47:
    //   - Critical: validate cron BEFORE the UPDATE, not after.
    //   - High: recompute next_run_at when isEnabled flips false → true.
    const needsRecompute =
      updates.cronExpression !== undefined ||
      updates.timezone !== undefined ||
      updates.isEnabled === true;

    let recomputedNextRunAt: Date | null = null;
    if (needsRecompute) {
      const existing = await query<{ cron_expression: string; timezone: string }>(
        'SELECT cron_expression, timezone FROM schedules WHERE id = $1 AND user_id = $2',
        [scheduleId, request.user!.id]
      );
      if (!existing.rows[0]) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Schedule not found' } };
      }
      const effectiveCron = updates.cronExpression ?? existing.rows[0].cron_expression;
      const effectiveTz = updates.timezone ?? existing.rows[0].timezone;
      try {
        recomputedNextRunAt = computeNextRun(effectiveCron, effectiveTz);
      } catch (err) {
        reply.status(400);
        return { error: { message: `Invalid cron expression: ${(err as Error).message}` } };
      }
    }

    const setClauses: string[] = ['modified_at = NOW()'];
    const values: unknown[] = [];
    let paramIndex = 1;

    if (retarget !== null) {
      setClauses.push(`actor_id = $${paramIndex++}`);
      values.push(retarget.actorId);
      setClauses.push(`actor_task_id = $${paramIndex++}`);
      values.push(retarget.actorTaskId);
    }
    if (updates.name !== undefined) {
      setClauses.push(`name = $${paramIndex++}`);
      values.push(updates.name);
    }
    if (updates.cronExpression !== undefined) {
      setClauses.push(`cron_expression = $${paramIndex++}`);
      values.push(updates.cronExpression);
    }
    if (updates.timezone !== undefined) {
      setClauses.push(`timezone = $${paramIndex++}`);
      values.push(updates.timezone);
    }
    if (updates.isEnabled !== undefined) {
      setClauses.push(`is_enabled = $${paramIndex++}`);
      values.push(updates.isEnabled);
    }
    if (newInput !== undefined) {
      setClauses.push(`input = $${paramIndex++}`);
      values.push(JSON.stringify(newInput));
    }
    if (recomputedNextRunAt !== null) {
      setClauses.push(`next_run_at = $${paramIndex++}`);
      values.push(recomputedNextRunAt);
    }

    values.push(scheduleId);

    // Add user_id filter for authorization
    values.push(request.user!.id);
    const result = await query<ScheduleRow>(
      `UPDATE schedules SET ${setClauses.join(', ')}
       WHERE id = $${paramIndex} AND user_id = $${paramIndex + 1}
       RETURNING *`,
      values
    );

    if (!result.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Schedule not found' } };
    }

    return { data: formatSchedule(result.rows[0]) };
  });

  /**
   * DELETE /v2/schedules/:scheduleId - Delete schedule (user-scoped)
   */
  fastify.delete<{ Params: { scheduleId: string } }>(
    '/schedules/:scheduleId',
    async (request, reply) => {
      const { scheduleId } = request.params;
      const result = await query(
        'DELETE FROM schedules WHERE id = $1 AND user_id = $2 RETURNING id',
        [scheduleId, request.user!.id]
      );

      if (result.rowCount === 0) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Schedule not found' } };
      }

      // No need to unregister an in-process cron job — the next scheduler
      // tick reads `is_enabled = true` from the DB and naturally ignores
      // deleted rows.

      reply.status(204);
    }
  );
};

/**
 * The schedule object: the dashboard's fields (one actor and its input per
 * schedule; `actorTaskId` when it runs a task, `actorId` then being the
 * task's actor) plus Apify's, which apify-client 3 requires: `isExclusive`
 * and `actions`.
 */
function formatSchedule(row: ScheduleRow) {
  return {
    id: row.id,
    userId: row.user_id,
    actorId: row.actor_id,
    actorTaskId: row.actor_task_id ?? null,
    name: row.name,
    cronExpression: row.cron_expression,
    timezone: row.timezone,
    isEnabled: row.is_enabled,
    // The scheduler starts a run on every tick, whether or not the previous
    // one is still running.
    isExclusive: false,
    // A schedule here is exactly one action, RUN_ACTOR or RUN_ACTOR_TASK.
    // It has no ID of its own, so it carries the schedule's.
    actions: [
      row.actor_task_id
        ? {
            id: row.id,
            type: 'RUN_ACTOR_TASK',
            actorTaskId: row.actor_task_id,
            input: isPlainObject(row.input) ? row.input : null,
          }
        : {
            id: row.id,
            type: 'RUN_ACTOR',
            actorId: row.actor_id,
            runInput:
              row.input == null
                ? null
                : {
                    body: JSON.stringify(row.input),
                    contentType: 'application/json; charset=utf-8',
                  },
          },
    ],
    input: row.input,
    lastRunAt: row.last_run_at,
    nextRunAt: row.next_run_at,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
  };
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
