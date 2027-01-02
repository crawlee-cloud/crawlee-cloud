/**
 * Automatic retry of a failed run, for runs on runner protocol v2 runners.
 * A port of the v1 runner's maybeRetryRun (packages/runner/src/queue.ts),
 * KEEP-IN-SYNC with it: the same actor policy (`max_retries`,
 * `retry_delay_secs`), the same infrastructure floor, the same one-clone-per-
 * chain lock as the rerun route. The retry is an ordinary READY run, so it
 * goes to whichever runner kind takes it.
 *
 * The machine's own retry (`maxRetriesOnLost`, `create_retry_run`) stays
 * off: a lost run ends FAILED in the machine and is retried here, as an
 * infrastructure failure, like a v1 run whose image pull failed.
 */
import type pg from 'pg';
import { nanoid } from 'nanoid';

const INFRA_MAX_RETRIES = 2;
const INFRA_MIN_DELAY_SECS = 60;

interface FailedRun {
  id: string;
  actor_id: string;
  status: string;
  retry_count: number;
  origin_run_id: string | null;
  default_dataset_id: string;
  default_key_value_store_id: string;
  default_request_queue_id: string;
  timeout_secs: number | null;
  memory_mbytes: number | null;
}

/** Schedules a retry of `runId` if its row is FAILED and the policy allows one; returns the new run id. */
export async function maybeRetryRun(
  db: Pick<pg.Pool, 'query' | 'connect'>,
  runId: string,
  opts: { infraFailure?: boolean } = {}
): Promise<string | null> {
  const r = await db.query<FailedRun>(
    `SELECT id, actor_id, status, retry_count, origin_run_id, default_dataset_id,
            default_key_value_store_id, default_request_queue_id, timeout_secs, memory_mbytes
       FROM runs WHERE id = $1`,
    [runId]
  );
  const run = r.rows[0];
  if (!run || run.status !== 'FAILED') return null;
  const a = await db.query<{ max_retries: number; retry_delay_secs: number }>(
    'SELECT max_retries, retry_delay_secs FROM actors WHERE id = $1',
    [run.actor_id]
  );
  const actor = a.rows[0];
  if (!actor) return null;
  const maxRetries = opts.infraFailure
    ? Math.max(actor.max_retries, INFRA_MAX_RETRIES)
    : actor.max_retries;
  if (maxRetries <= 0 || run.retry_count >= maxRetries) return null;
  const delaySecs = opts.infraFailure
    ? Math.max(actor.retry_delay_secs, INFRA_MIN_DELAY_SECS)
    : actor.retry_delay_secs;

  const newRunId = nanoid();
  const originRunId = run.origin_run_id ?? run.id;
  const client = await db.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended('rerun:' || $1, 0))`, [
      originRunId,
    ]);
    const active = await client.query(
      `SELECT 1 FROM runs
        WHERE (origin_run_id = $1 OR id = $1)
          AND status IN ('READY', 'RUNNING', 'ABORTING')
        LIMIT 1`,
      [originRunId]
    );
    if (active.rows[0]) {
      await client.query('ROLLBACK');
      return null;
    }
    await client.query(
      `INSERT INTO runs (id, actor_id, user_id, status, default_dataset_id, default_key_value_store_id,
        default_request_queue_id, timeout_secs, memory_mbytes, retry_count, origin_run_id, run_after)
       VALUES ($1, $2, (SELECT user_id FROM runs WHERE id = $3), 'READY',
        $4, $5, $6, $7, $8, $9, $10, NOW() + INTERVAL '1 second' * $11)`,
      [
        newRunId,
        run.actor_id,
        run.id,
        run.default_dataset_id,
        run.default_key_value_store_id,
        run.default_request_queue_id,
        run.timeout_secs,
        run.memory_mbytes,
        run.retry_count + 1,
        originRunId,
        delaySecs,
      ]
    );
    await client.query('COMMIT');
    return newRunId;
  } catch (err) {
    await client.query('ROLLBACK').catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}
