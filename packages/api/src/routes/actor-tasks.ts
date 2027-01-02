/**
 * Apify actor tasks (#148): a saved input and run options for one of the
 * caller's actors.
 *
 *   GET    /v2/actor-tasks                          list (offset, limit, desc)
 *   POST   /v2/actor-tasks                          create
 *   GET    /v2/actor-tasks/:actorTaskId             get
 *   PUT    /v2/actor-tasks/:actorTaskId             update
 *   DELETE /v2/actor-tasks/:actorTaskId             delete (its runs stay)
 *   GET    /v2/actor-tasks/:actorTaskId/input       the saved input
 *   PUT    /v2/actor-tasks/:actorTaskId/input       merge keys into it
 *   GET    /v2/actor-tasks/:actorTaskId/runs        the task's runs
 *   POST   /v2/actor-tasks/:actorTaskId/runs        start a run
 *   POST   /v2/actor-tasks/:actorTaskId/run-sync    start a run (like the actor's run-sync)
 *   *      /v2/actor-tasks/:actorTaskId/run-sync-get-dataset-items  run, wait, the items
 *   GET    /v2/actor-tasks/:actorTaskId/webhooks    webhooks with condition.actorTaskId
 *   *      /v2/actor-tasks/:actorTaskId/runs/last/** the last run (actorTaskLastRunRoutes)
 *
 * `:actorTaskId` is an id, a name or `username~name` (lib/resolve-task.ts),
 * always within the caller's own tasks. A run started from a task is a run
 * of the task's actor, created by the same code as a direct run
 * (lib/start-run.ts), with `actorTaskId` set: the task's input with the
 * request body's keys on top, and the query options, then the task's
 * options, then the actor's defaults.
 */
import type { FastifyPluginAsync } from 'fastify';
import { nanoid } from 'nanoid';
import {
  CreateTaskSchema,
  UpdateTaskSchema,
  UpdateTaskInputSchema,
  ListTasksQuerySchema,
  ListRunsQuerySchema,
  ActorRunQuerySchema,
  type TaskOptions,
} from '@crawlee-cloud/contract';
import { query } from '../db/index.js';
import { authenticate } from '../auth/middleware.js';
import { resolveActor, ACTOR_NOT_FOUND } from '../lib/resolve-actor.js';
import {
  resolveTask,
  TASK_NOT_FOUND,
  RESOLVED_TASK_SELECT,
  type ResolvedTask,
} from '../lib/resolve-task.js';
import { unsupportedRunBodyMessage } from '../lib/run-body.js';
import { createWaitAbortFactory, parseWaitForFinish } from '../lib/wait-for-terminal.js';
import { createRun, replyWithNewRun } from '../lib/start-run.js';
import { forwardRunSync, runSyncGetDatasetItems } from '../lib/run-sync.js';
import { publicUrls } from '../lib/public-urls.js';
import { registerLastRunRoutes } from './last-run.js';
import { listRuns } from './runs.js';
import { formatWebhook, type WebhookRow } from './webhooks.js';

type TaskParams = { Params: { actorTaskId: string } };

const NAME_NOT_UNIQUE = {
  error: {
    type: 'actor-task-name-not-unique',
    message: 'You already have an actor task with this name',
  },
};

/** A unique violation on (user_id, name). */
function isDuplicateName(err: unknown): boolean {
  const e = err as { code?: string; constraint?: string } | null;
  return e?.code === '23505' && e.constraint === 'actor_tasks_user_id_name_key';
}

/** Options as stored: only the keys that have a value. */
function storedOptions(options: TaskOptions | null | undefined): TaskOptions {
  const out: TaskOptions = {};
  for (const [key, value] of Object.entries(options ?? {})) {
    if (value !== null && value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value) as unknown;
  return proto === Object.prototype || proto === null;
}

interface TaskStats {
  totalRuns: number;
  lastRunStartedAt: Date | null;
}

/** The task's run count and newest run, from idx_runs_user_task_created. */
async function loadTaskStats(task: ResolvedTask): Promise<TaskStats> {
  const result = await query<{ total_runs: number; last_run_started_at: Date | null }>(
    `SELECT COUNT(*)::int AS total_runs, MAX(created_at) AS last_run_started_at
       FROM runs WHERE user_id = $1 AND actor_task_id = $2`,
    [task.user_id, task.id]
  );
  return {
    totalRuns: result.rows[0]?.total_runs ?? 0,
    lastRunStartedAt: result.rows[0]?.last_run_started_at ?? null,
  };
}

/** Apify's task stats: `lastRunStartedAt` omitted, not null, for a task that never ran. */
function formatStats(stats: TaskStats) {
  return {
    totalRuns: stats.totalRuns,
    ...(stats.lastRunStartedAt ? { lastRunStartedAt: stats.lastRunStartedAt } : {}),
  };
}

/** A task list item (Apify's TaskListItem). */
function formatTaskListItem(row: ResolvedTask & { total_runs: number; last_run: Date | null }) {
  return {
    id: row.id,
    userId: row.user_id,
    actId: row.actor_id,
    actName: row.actor_name,
    name: row.name,
    username: row.username,
    actUsername: row.actor_username,
    title: row.title,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
    stats: formatStats({ totalRuns: row.total_runs, lastRunStartedAt: row.last_run }),
    // Tasks are only ever visible to their owner here.
    isPublic: false,
  };
}

/** The task object (Apify's Task). */
function formatTask(row: ResolvedTask, stats: TaskStats) {
  return {
    id: row.id,
    userId: row.user_id,
    actId: row.actor_id,
    actName: row.actor_name,
    name: row.name,
    username: row.username,
    actUsername: row.actor_username,
    title: row.title,
    description: row.description,
    options: row.options,
    input: row.input,
    stats: formatStats(stats),
    isPublic: false,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
    removedAt: null,
  };
}

export const actorTasksRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);

  // apify-client's task.start()/call() without input sends
  // `Content-Type: application/json` with an empty body, which Fastify's JSON
  // parser refuses (FST_ERR_CTP_EMPTY_JSON_BODY). An empty JSON body here is
  // no body: the task's saved input. Anything else goes through the default
  // parser (same prototype-poisoning rules). Encapsulated: only these routes.
  const defaultJsonParser = fastify.getDefaultJsonParser('error', 'error');
  fastify.removeContentTypeParser('application/json');
  fastify.addContentTypeParser('application/json', { parseAs: 'string' }, (req, body, done) => {
    if (body === '') {
      done(null, undefined);
      return;
    }
    void defaultJsonParser(req, body as string, done);
  });
  const waitAbortSignal = createWaitAbortFactory(fastify);

  /** The caller's task by `:actorTaskId`, with its stats. */
  async function sendTask(task: ResolvedTask) {
    return { data: formatTask(task, await loadTaskStats(task)) };
  }

  /**
   * GET /v2/actor-tasks - the caller's tasks, oldest first unless `desc`
   * (Apify's order), with the real total.
   */
  fastify.get('/actor-tasks', async (request) => {
    const q = ListTasksQuerySchema.parse(request.query);
    const offset = q.offset ?? 0;
    const limit = Math.min(1000, Math.max(1, q.limit || 100));
    const desc = q.desc ?? false;
    const dir = desc ? 'DESC' : 'ASC';

    const [countResult, pageResult] = await Promise.all([
      query<{ total: string }>(
        'SELECT COUNT(*)::text AS total FROM actor_tasks WHERE user_id = $1',
        [request.user!.id]
      ),
      query<ResolvedTask & { total_runs: number; last_run: Date | null }>(
        `SELECT s.*, st.total_runs, st.last_run
           FROM (${RESOLVED_TASK_SELECT} WHERE t.user_id = $1) s
           LEFT JOIN LATERAL (
             SELECT COUNT(*)::int AS total_runs, MAX(r.created_at) AS last_run
               FROM runs r WHERE r.user_id = s.user_id AND r.actor_task_id = s.id
           ) st ON true
          ORDER BY s.created_at ${dir}, s.id ${dir}
          LIMIT $2 OFFSET $3`,
        [request.user!.id, limit, offset]
      ),
    ]);

    return {
      data: {
        total: parseInt(countResult.rows[0]?.total ?? '0', 10),
        count: pageResult.rows.length,
        offset,
        limit,
        desc,
        items: pageResult.rows.map(formatTaskListItem),
      },
    };
  });

  /** POST /v2/actor-tasks - create a task for one of the caller's actors. */
  fastify.post('/actor-tasks', async (request, reply) => {
    const data = CreateTaskSchema.parse(request.body);
    const actor = await resolveActor(data.actId, request.user!.id);
    if (!actor) {
      reply.status(404);
      return ACTOR_NOT_FOUND;
    }

    const id = nanoid();
    try {
      await query(
        `INSERT INTO actor_tasks (id, user_id, actor_id, name, title, description, options, input)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
        [
          id,
          request.user!.id,
          actor.id,
          data.name,
          data.title ?? null,
          data.description ?? null,
          JSON.stringify(storedOptions(data.options)),
          JSON.stringify(data.input ?? {}),
        ]
      );
    } catch (err) {
      if (isDuplicateName(err)) {
        reply.status(400);
        return NAME_NOT_UNIQUE;
      }
      throw err;
    }

    const task = await resolveTask(id, request.user!.id);
    reply.status(201);
    return { data: formatTask(task!, { totalRuns: 0, lastRunStartedAt: null }) };
  });

  /** GET /v2/actor-tasks/:actorTaskId */
  fastify.get<TaskParams>('/actor-tasks/:actorTaskId', async (request, reply) => {
    const task = await resolveTask(request.params.actorTaskId, request.user!.id);
    if (!task) {
      reply.status(404);
      return TASK_NOT_FOUND;
    }
    return sendTask(task);
  });

  /**
   * PUT /v2/actor-tasks/:actorTaskId - the fields sent replace the stored
   * ones (`options` and `input` as a whole; `null` clears them). The actor
   * can't be changed (`actId` is ignored, like the read-only fields).
   */
  fastify.put<TaskParams>('/actor-tasks/:actorTaskId', async (request, reply) => {
    const updates = UpdateTaskSchema.parse(request.body ?? {});
    const current = await resolveTask(request.params.actorTaskId, request.user!.id);
    if (!current) {
      reply.status(404);
      return TASK_NOT_FOUND;
    }

    const setClauses = ['modified_at = clock_timestamp()'];
    const values: unknown[] = [];
    const set = (column: string, value: unknown) => {
      values.push(value);
      setClauses.push(`${column} = $${values.length}`);
    };
    if (updates.name !== undefined) set('name', updates.name);
    if (updates.title !== undefined) set('title', updates.title);
    if (updates.description !== undefined) set('description', updates.description);
    if (updates.options !== undefined)
      set('options', JSON.stringify(storedOptions(updates.options)));
    if (updates.input !== undefined) set('input', JSON.stringify(updates.input ?? {}));

    values.push(current.id, request.user!.id);
    try {
      const result = await query(
        `UPDATE actor_tasks SET ${setClauses.join(', ')}
          WHERE id = $${values.length - 1} AND user_id = $${values.length}`,
        values
      );
      // Deleted between the lookup and the update.
      if (result.rowCount === 0) {
        reply.status(404);
        return TASK_NOT_FOUND;
      }
    } catch (err) {
      if (isDuplicateName(err)) {
        reply.status(400);
        return NAME_NOT_UNIQUE;
      }
      throw err;
    }

    const task = await resolveTask(current.id, request.user!.id);
    if (!task) {
      reply.status(404);
      return TASK_NOT_FOUND;
    }
    return sendTask(task);
  });

  /**
   * DELETE /v2/actor-tasks/:actorTaskId - 204. The task's webhooks go with
   * it (FK cascade); its runs stay and keep their actorTaskId.
   */
  fastify.delete<TaskParams>('/actor-tasks/:actorTaskId', async (request, reply) => {
    const task = await resolveTask(request.params.actorTaskId, request.user!.id);
    if (!task) {
      reply.status(404);
      return TASK_NOT_FOUND;
    }
    await query('DELETE FROM actor_tasks WHERE id = $1 AND user_id = $2', [
      task.id,
      request.user!.id,
    ]);
    reply.status(204);
  });

  /** GET /v2/actor-tasks/:actorTaskId/input - the saved input itself (no `data` wrapper). */
  fastify.get<TaskParams>('/actor-tasks/:actorTaskId/input', async (request, reply) => {
    const task = await resolveTask(request.params.actorTaskId, request.user!.id);
    if (!task) {
      reply.status(404);
      return TASK_NOT_FOUND;
    }
    return task.input;
  });

  /**
   * PUT /v2/actor-tasks/:actorTaskId/input - Apify's semantics: the keys
   * sent replace the stored ones of the same name, the other stored keys
   * are kept. Answers the whole new input (no `data` wrapper). The merge is
   * one statement (jsonb `||`), so concurrent updates of different keys
   * both land.
   */
  fastify.put<TaskParams>('/actor-tasks/:actorTaskId/input', async (request, reply) => {
    const patch = UpdateTaskInputSchema.parse(request.body ?? {});
    const task = await resolveTask(request.params.actorTaskId, request.user!.id);
    if (!task) {
      reply.status(404);
      return TASK_NOT_FOUND;
    }
    const result = await query<{ input: Record<string, unknown> }>(
      `UPDATE actor_tasks SET input = input || $3::jsonb, modified_at = clock_timestamp()
        WHERE id = $1 AND user_id = $2
        RETURNING input`,
      [task.id, request.user!.id, JSON.stringify(patch)]
    );
    if (!result.rows[0]) {
      reply.status(404);
      return TASK_NOT_FOUND;
    }
    return result.rows[0].input;
  });

  /**
   * GET /v2/actor-tasks/:actorTaskId/runs - the runs started from the task,
   * with the same query parameters, shape and order as GET
   * /v2/acts/:actorId/runs (listRuns).
   */
  fastify.get<TaskParams>('/actor-tasks/:actorTaskId/runs', async (request, reply) => {
    const q = ListRunsQuerySchema.parse(request.query);
    const task = await resolveTask(request.params.actorTaskId, request.user!.id);
    if (!task) {
      reply.status(404);
      return TASK_NOT_FOUND;
    }
    return {
      data: await listRuns(request.user!.id, { ...q, actorTaskId: task.id }, publicUrls(request)),
    };
  });

  /**
   * POST /v2/actor-tasks/:actorTaskId/runs - start a run of the task.
   *
   * Input: the task's input with the keys of the JSON body on top (Apify:
   * "if the object in the POST payload does not define a particular input
   * property, the run uses the value defined by the task"). No body, or an
   * empty one, runs the saved input. A body that isn't a JSON object is a
   * 400. The actor run route's legacy wrapper body (`{ input, timeout, ... }`,
   * a Crawlee Cloud CLI extension) is not read here: the body is always
   * input.
   *
   * Options: `timeout` / `memory` from the query, then the task's
   * timeoutSecs / memoryMbytes, then the actor's defaultRunOptions, then
   * 3600 s / 1024 MB. `webhooks`, `envVars` and `waitForFinish` work as on
   * the actor's run route.
   */
  fastify.post<TaskParams & { Body: unknown }>(
    '/actor-tasks/:actorTaskId/runs',
    async (request, reply) => {
      const unsupported = unsupportedRunBodyMessage(request.headers['content-type'], request.body);
      if (unsupported) {
        reply.status(415);
        return { error: { type: 'unsupported-media-type', message: unsupported } };
      }
      const body = request.body;
      if (body !== undefined && body !== null && !isPlainObject(body)) {
        reply.status(400);
        return {
          error: {
            type: 'invalid-input',
            message: 'The input override of a task run must be a JSON object',
          },
        };
      }
      const options = ActorRunQuerySchema.parse(request.query ?? {});
      const waitForFinish = parseWaitForFinish(request.query);

      const task = await resolveTask(request.params.actorTaskId, request.user!.id);
      if (!task) {
        reply.status(404);
        return TASK_NOT_FOUND;
      }
      const actor = await resolveActor(task.actor_id, request.user!.id);
      if (!actor) {
        reply.status(404);
        return ACTOR_NOT_FOUND;
      }
      const actorDefaults = (actor.default_run_options ?? null) as {
        timeoutSecs?: number;
        memoryMbytes?: number;
      } | null;

      const row = await createRun({
        userId: request.user!.id,
        actorId: actor.id,
        actorTaskId: task.id,
        input: { ...task.input, ...(body ?? {}) },
        timeoutSecs:
          options.timeout ?? task.options.timeoutSecs ?? actorDefaults?.timeoutSecs ?? 3600,
        memoryMbytes:
          options.memory ?? task.options.memoryMbytes ?? actorDefaults?.memoryMbytes ?? 1024,
        envVars: options.envVars,
        webhooks: options.webhooks,
        origin: request.user!.runId ? 'ACTOR' : 'API',
      });
      return replyWithNewRun(request, reply, row, waitForFinish, waitAbortSignal);
    }
  );

  /**
   * POST /v2/actor-tasks/:actorTaskId/run-sync - the actor run-sync's
   * behaviour: starts the run through the task's run route and answers the
   * run object (waits only with `?waitForFinish=N`).
   */
  fastify.post<TaskParams & { Body: unknown }>(
    '/actor-tasks/:actorTaskId/run-sync',
    async (request, reply) =>
      forwardRunSync(
        fastify,
        request,
        reply,
        `/v2/actor-tasks/${encodeURIComponent(request.params.actorTaskId)}/runs`
      )
  );

  /**
   * POST|GET /v2/actor-tasks/:actorTaskId/run-sync-get-dataset-items - start
   * a run of the task (POST: the body's keys on top of the saved input; GET:
   * the saved input), wait for it (at most 300 s) and answer its default
   * dataset's items (lib/run-sync.ts).
   */
  fastify.route<TaskParams & { Body: unknown }>({
    method: ['GET', 'POST'],
    url: '/actor-tasks/:actorTaskId/run-sync-get-dataset-items',
    handler: async (request, reply) =>
      runSyncGetDatasetItems(
        fastify,
        request,
        reply,
        `/v2/actor-tasks/${encodeURIComponent(request.params.actorTaskId)}/runs`,
        waitAbortSignal
      ),
  });

  /**
   * GET /v2/actor-tasks/:actorTaskId/webhooks - the webhooks whose
   * condition is this task, newest first, paginated like GET /v2/webhooks.
   */
  fastify.get<TaskParams & { Querystring: { offset?: string; limit?: string } }>(
    '/actor-tasks/:actorTaskId/webhooks',
    async (request, reply) => {
      const task = await resolveTask(request.params.actorTaskId, request.user!.id);
      if (!task) {
        reply.status(404);
        return TASK_NOT_FOUND;
      }
      const offset = Math.max(0, parseInt(request.query.offset || '0', 10) || 0);
      const limit = Math.min(1000, Math.max(1, parseInt(request.query.limit || '100', 10) || 100));
      const params = [request.user!.id, task.id];
      const [countResult, pageResult] = await Promise.all([
        query<{ total: string }>(
          'SELECT COUNT(*)::text AS total FROM webhooks WHERE user_id = $1 AND actor_task_id = $2',
          params
        ),
        query<WebhookRow>(
          `SELECT * FROM webhooks WHERE user_id = $1 AND actor_task_id = $2
            ORDER BY created_at DESC, id DESC
            LIMIT $3 OFFSET $4`,
          [...params, limit, offset]
        ),
      ]);
      return {
        data: {
          total: parseInt(countResult.rows[0]?.total ?? '0', 10),
          count: pageResult.rows.length,
          offset,
          limit,
          desc: true,
          items: pageResult.rows.map(formatWebhook),
        },
      };
    }
  );
};

/**
 * The task's runs/last group (routes/last-run.ts), in its own plugin: it
 * parses bodies as raw bytes for forwarding, which the routes above must
 * not.
 */
export const actorTaskLastRunRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);
  registerLastRunRoutes<{ actorTaskId: string }>(fastify, {
    scopePath: '/actor-tasks/:actorTaskId',
    resolveScope: async (request) => {
      const task = await resolveTask(request.params.actorTaskId, request.user!.id);
      return task
        ? { userId: request.user!.id, actorTaskId: task.id }
        : { notFound: TASK_NOT_FOUND };
    },
  });
};
