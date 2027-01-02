/**
 * Shared, user-scoped actor task lookup for every route that takes
 * `:actorTaskId` (routes/actor-tasks.ts) and for `condition.actorTaskId` on
 * webhooks.
 *
 * Tasks are addressed like actors (lib/resolve-actor.ts): `id`, `name`,
 * `username~name` (apify-client replaces the first `/` of `username/name`
 * with `~`) or `username/name`. Usernames and names match
 * case-insensitively, lookups never cross users, and task names follow the
 * actor-name rule (schemas/actor-tasks.ts), so splitting on the first
 * separator is unambiguous.
 */
import type { TaskOptions } from '@crawlee-cloud/contract';
import { query } from '../db/index.js';
import { splitActorFullName, type Queryable } from './resolve-actor.js';

export interface TaskRow {
  id: string;
  user_id: string;
  actor_id: string;
  name: string;
  title: string | null;
  description: string | null;
  options: TaskOptions;
  input: Record<string, unknown>;
  created_at: Date;
  modified_at: Date;
}

/** A task with its owner's username and its actor's name and owner's username. */
export interface ResolvedTask extends TaskRow {
  username: string | null;
  actor_name: string;
  actor_username: string | null;
}

const defaultDb: Queryable = { query };

/**
 * SELECT list and joins for a ResolvedTask (`t` is the task). Shared by
 * resolveTask and the routes that list tasks.
 */
export const RESOLVED_TASK_SELECT = `
  SELECT t.*, u.username, a.name AS actor_name, au.username AS actor_username
    FROM actor_tasks t
    JOIN actors a ON a.id = t.actor_id
    LEFT JOIN users u ON u.id = t.user_id
    LEFT JOIN users au ON au.id = a.user_id`;

/**
 * Resolve `idOrName` to one of `userId`'s tasks, or null. Same match order
 * as resolveActor: exact id, then exact-case name, then case-insensitive
 * name, id as the tiebreak.
 */
export async function resolveTask(
  idOrName: string,
  userId: string,
  db: Queryable = defaultDb
): Promise<ResolvedTask | null> {
  const full = splitActorFullName(idOrName);
  const result = await db.query<ResolvedTask>(
    `${RESOLVED_TASK_SELECT}
      WHERE t.user_id = $2
        AND (t.id = $1
             OR lower(t.name) = lower($1)
             OR (u.username = lower($3) AND lower(t.name) = lower($4)))
      ORDER BY (t.id = $1) DESC, (t.name = $1 OR t.name = $4) IS TRUE DESC, t.id
      LIMIT 1`,
    [idOrName, userId, full?.username ?? null, full?.name ?? null]
  );
  return result.rows[0] ?? null;
}

/** The 404 body every task-scoped route returns for an unresolved task. */
export const TASK_NOT_FOUND = {
  error: { type: 'record-not-found', message: 'Actor task not found' },
} as const;
