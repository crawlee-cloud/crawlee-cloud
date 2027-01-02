/**
 * PostgreSQL database initialization and connection.
 */

import pg from 'pg';
import { config } from '../config.js';

const { Pool } = pg;

/**
 * Internal mutable state. `withAdvisoryLock` (and other helpers that need a
 * live pool reference at call-time) read from `_dbState.pool` rather than
 * closing over the module-level `pool` variable.  This makes the reference
 * replaceable by tests without spawning a real Postgres connection:
 *
 * ```ts
 * vi.mock('../src/db/index.js', async (importOriginal) => {
 *   const orig = await importOriginal<...>();
 *   orig._dbState.pool = fakePool;
 *   return orig;
 * });
 * ```
 */
export const _dbState: { pool: pg.Pool } = {} as { pool: pg.Pool };

/**
 * Legacy named export. Kept for production-time consumers (health.ts,
 * setup.ts, auth/middleware.ts, routes/auth.ts, routes/users.ts) that
 * import { pool } directly. After initDatabase() runs, `pool` and
 * `_dbState.pool` point at the same Pool instance.
 *
 * NOTE FOR TESTS: replacing `_dbState.pool` via vi.mock does NOT reroute
 * legacy `pool`-importing modules. If a test needs to substitute the
 * pool for those callers as well, mock the consuming module's `pool`
 * import directly. Future work: migrate the legacy consumers off the
 * `pool` export so `_dbState.pool` is the only public reference.
 */
export let pool: pg.Pool;

export async function initDatabase(): Promise<void> {
  const useSSL = config.databaseUrl.includes('sslmode=') || config.nodeEnv === 'production';

  const p = new Pool({
    connectionString: config.databaseUrl,
    ssl: useSSL ? { rejectUnauthorized: false } : undefined,
    max: config.dbPoolMax,
  });

  // When Postgres drops a connection (pg_terminate_backend, failover,
  // restart), pg emits 'error'. With no listener, Node throws it and the
  // whole process goes down.
  //  - Idle client: pg-pool discards it and re-emits the error on the pool.
  //  - Checked-out client between queries (getClient / withAdvisoryLock):
  //    the error is emitted on the client itself. The client is marked
  //    unqueryable, so its next query rejects and release() discards it.
  // Either way the next pool query opens a fresh connection, so logging is
  // all that's needed here.
  p.on('error', (err: Error) => {
    console.error(`[db] idle client error, client discarded: ${err.message}`);
  });
  p.on('connect', (client: pg.PoolClient) => {
    client.on('error', (err: Error) => {
      console.error(`[db] client connection error: ${err.message}`);
    });
  });

  pool = p;
  _dbState.pool = p;

  // Test connection
  const client = await _dbState.pool.connect();
  try {
    await client.query('SELECT 1');
    console.log('Database connected successfully');
  } finally {
    client.release();
  }
}

export async function query<T extends pg.QueryResultRow = pg.QueryResultRow>(
  text: string,
  params?: unknown[]
): Promise<pg.QueryResult<T>> {
  return _dbState.pool.query<T>(text, params);
}

export async function getClient(): Promise<pg.PoolClient> {
  return _dbState.pool.connect();
}

/**
 * Postgres advisory lock IDs registry. All advisory locks used in this
 * codebase MUST register their constant here so future additions can
 * pick non-colliding IDs.
 *
 * Convention: 32-bit unsigned hex, namespaced under 0xC0DE____ ("CODE
 * prefix") for crawlee-cloud subsystems. Values may exceed INT4_MAX;
 * PG accepts them via pg_try_advisory_lock's bigint overload.
 *
 *   0xC0DEBEEF  - retention reaper       (packages/api/src/retention.ts)
 *   0xC0DE0001  - admin/runner-key setup (packages/api/src/setup-gated.ts)
 *   0xC0DE0002  - scaler loop            (packages/api/src/scaler/index.ts)
 *   0xC0DE0003  - scheduler tick         (packages/api/src/scheduler.ts)
 *   0xC0DE0004  - runner protocol v2 host (packages/api/src/runner-v2/index.ts;
 *                 session lock held for as long as the instance hosts)
 *
 *   0xC0DE9000-0xC0DE9FFF — reserved for tests; never use in production code.
 *
 * Dynamic locks (transaction-scoped, hashed keyspace — not registered as
 * constants because the key derives from a row id):
 *   hashtextextended('rerun:' || chainRootId, 0)
 *     — serializes clone creation for one run chain. Two KEEP-IN-SYNC
 *       call sites take it: routes/runs.ts POST /actor-runs/:runId/rerun
 *       and the runner's auto-retry (packages/runner/src/queue.ts
 *       maybeRetryRun) — a manual rerun racing an infra retry must not
 *       yield two active clones. xact-scoped via pg_advisory_xact_lock,
 *       so it auto-releases at COMMIT/ROLLBACK and cannot leak.
 */
export const LOCK_IDS = {
  retention: 0xc0debeef,
  setup: 0xc0de0001,
  scaler: 0xc0de0002,
  scheduler: 0xc0de0003,
  runnerV2Host: 0xc0de0004,
} as const;

export type LockResult<T> = { acquired: true; result: T } | { acquired: false };

/**
 * Acquire a PG session-level advisory lock for the duration of `work`.
 *
 * Behaviour:
 *   - Acquires a fresh pool connection (so each invocation is a distinct
 *     PG session — required for the lock to gate concurrent invocations
 *     from the same replica as well as cross-replica).
 *   - If pg_try_advisory_lock returns false → returns { acquired: false };
 *     does NOT invoke `work`.
 *   - If acquired → invokes work(client), then unlocks in `finally`.
 *   - If work throws → unlock still attempted, then the original error
 *     propagates.
 *   - If pg_advisory_unlock returns false (lock not held by this
 *     session) → logged as an error; connection released normally.
 *   - If pg_advisory_unlock itself throws → connection destroyed via
 *     `release(err)` so the never-released lock can't leak back into
 *     the pool. Mirrors the existing retention reaper's behavior.
 *
 * The pinned client is passed to `work` so callers that need
 * transactional consistency (e.g. CTE-based DELETE + tombstone INSERT in
 * retention) can keep their queries on the same session as the lock.
 * Read-only or independent queries can use the shared `query` helper
 * instead — no requirement either way.
 */
export async function withAdvisoryLock<T>(
  lockId: number,
  work: (client: pg.PoolClient) => Promise<T>
): Promise<LockResult<T>> {
  const client = await _dbState.pool.connect();
  let acquired = false;
  let unlockError: Error | null = null;
  try {
    // Explicit ::bigint cast: lock IDs in our 0xC0DE____ namespace exceed
    // INT4_MAX (e.g. 0xC0DEBEEF = 3,235,823,343). Without the cast,
    // Postgres can pick the int4 overload of pg_try_advisory_lock and
    // throw "integer out of range" at runtime. Defensive — flagged by
    // bot review on PR #47.
    const r = await client.query<{ pg_try_advisory_lock: boolean }>(
      'SELECT pg_try_advisory_lock($1::bigint)',
      [lockId]
    );
    acquired = r.rows[0]?.pg_try_advisory_lock === true;
    if (!acquired) {
      return { acquired: false };
    }
    try {
      const result = await work(client);
      return { acquired: true, result };
    } finally {
      try {
        const u = await client.query<{ pg_advisory_unlock: boolean }>(
          'SELECT pg_advisory_unlock($1::bigint)',
          [lockId]
        );
        if (u.rows[0]?.pg_advisory_unlock !== true) {
          console.error(
            `[db-locks] pg_advisory_unlock returned false for lock 0x${lockId.toString(16)} — lock was not held by this session`
          );
        }
      } catch (err) {
        unlockError = err as Error;
        console.error(
          `[db-locks] pg_advisory_unlock failed for lock 0x${lockId.toString(16)}; destroying connection: ${(err as Error).message}`
        );
      }
    }
  } finally {
    if (unlockError) {
      client.release(unlockError);
    } else {
      client.release();
    }
  }
}
