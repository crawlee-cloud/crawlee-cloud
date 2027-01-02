/**
 * "The last run" of Apify's `.../runs/last` endpoints: the newest run in a
 * scope (an actor today; an actor task once tasks exist, #148), optionally
 * only one with a given status and/or origin.
 *
 * Newest means latest created, with the run ID as a stable tiebreak: the
 * same order as GET /v2/acts/:actorId/runs?desc=1 (listRuns), so `lastRun()`
 * is always the first item of the newest-first run list with the same
 * filters. Apify orders by `startedAt`, which it stamps when the run is
 * created; created_at is that moment here. started_at is the runner's claim
 * time instead, which would reorder runs that waited in the queue and move
 * a resurrected run (started_at cleared, re-stamped at its next claim).
 * The (user_id, actor_id, created_at DESC) index serves the lookup.
 */
import type { LastRunQuery } from '@crawlee-cloud/contract';
import { query } from '../db/index.js';

/** Whose runs "the last run" is picked from. Always within the caller's own runs. */
export interface LastRunScope {
  userId: string;
  /** A resolved `actors.id` (never a name). */
  actorId: string;
}

/** ID of the newest run in `scope` matching `filter`, or null if there is none. */
export async function findLastRunId(
  scope: LastRunScope,
  filter: LastRunQuery = {}
): Promise<string | null> {
  const where = ['user_id = $1', 'actor_id = $2'];
  const params: unknown[] = [scope.userId, scope.actorId];
  if (filter.status !== undefined) {
    params.push(filter.status);
    where.push(`status = $${params.length}`);
  }
  if (filter.origin !== undefined) {
    // Runs from before the origin column, and the runner's automatic
    // retries, have none and report API (formatRun); filter them the same.
    params.push(filter.origin);
    where.push(`COALESCE(origin, 'API') = $${params.length}`);
  }
  const result = await query<{ id: string }>(
    `SELECT id FROM runs
      WHERE ${where.join(' AND ')}
      ORDER BY created_at DESC, id DESC
      LIMIT 1`,
    params
  );
  return result.rows[0]?.id ?? null;
}
