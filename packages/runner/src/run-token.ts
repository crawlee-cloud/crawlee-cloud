/**
 * Per-run API tokens.
 *
 * Each actor container gets its own token as APIFY_TOKEN instead of a
 * shared platform key. The API authenticates it as the run's owner,
 * limited to the routes an actor needs, and only while the run is RUNNING
 * (packages/api/src/auth/run-tokens.ts). The runner mints it right before
 * the container starts and deletes it as soon as the container is gone.
 *
 * KEEP-IN-SYNC with packages/api/src/auth/run-tokens.ts: prefix and hashing
 * (SHA-256 hex of the raw token). The run_tokens table is defined in
 * packages/api/src/db/migrate.ts. Cross-package drift is caught by
 * packages/api/test/integration/run-tokens.int.test.ts.
 */
import { createHash, randomBytes } from 'node:crypto';
import { nanoid } from 'nanoid';
import type pg from 'pg';

/** Distinct from API keys (`cp_`) so the auth middleware can branch on it. */
export const RUN_TOKEN_PREFIX = 'cpr_';

/**
 * Added to the run timeout for the hard expiry. The run timeout starts when
 * the container starts, but the token is minted before the image pull,
 * which can take minutes for multi-GB images. The token normally dies far
 * earlier: on revoke, or when the run leaves RUNNING.
 */
export const RUN_TOKEN_EXPIRY_GRACE_SECS = 3600;

/** Used when a run row has no timeout_secs (legacy rows). */
const FALLBACK_TIMEOUT_SECS = 3600;

export function hashRunToken(token: string): string {
  return createHash('sha256').update(token).digest('hex');
}

/**
 * Create a token for `run` and return the raw value. Throws when the run
 * has no owner or the insert fails; the caller must fail the run rather
 * than fall back to any shared key.
 */
export async function mintRunToken(
  db: Pick<pg.Pool, 'query'>,
  run: { id: string; user_id: string | null; timeout_secs: number | null }
): Promise<string> {
  if (!run.user_id) {
    throw new Error(`Run ${run.id} has no owner; cannot issue a run token`);
  }
  const token = RUN_TOKEN_PREFIX + randomBytes(32).toString('hex');
  const expirySecs = (run.timeout_secs || FALLBACK_TIMEOUT_SECS) + RUN_TOKEN_EXPIRY_GRACE_SECS;
  // Expiry from the DB clock, the same clock the API compares against.
  // One statement also drops any earlier token of this run: a runner that
  // died before revoking leaves its row behind, and the RUNNING check alone
  // would let it work again if the run is resurrected.
  await db.query(
    `WITH replaced AS (DELETE FROM run_tokens WHERE run_id = $2)
     INSERT INTO run_tokens (id, run_id, user_id, token_sha256, expires_at)
     VALUES ($1, $2, $3, $4, NOW() + make_interval(secs => $5))`,
    [nanoid(), run.id, run.user_id, hashRunToken(token), expirySecs]
  );
  return token;
}

/** Delete every token of a run. Returns how many were removed. */
export async function revokeRunTokens(db: Pick<pg.Pool, 'query'>, runId: string): Promise<number> {
  const result = await db.query('DELETE FROM run_tokens WHERE run_id = $1', [runId]);
  return result.rowCount ?? 0;
}

/**
 * Block until the tables the runner needs before claiming a run exist:
 * run_tokens (minting fails closed without it) and image_repository_owners
 * (the image check fails closed without it — created by a separate step,
 * migrateImageOwnership, which can fail on its own). A runner deployed
 * ahead of the API's migration would otherwise fail every run it claims,
 * draining the READY queue into FAILED. Waiting before the first claim
 * leaves those runs READY for when the schema is in place.
 */
export async function waitForPlatformSchema(
  db: Pick<pg.Pool, 'query'>,
  options: { intervalMs?: number; log?: (message: string) => void } = {}
): Promise<void> {
  const intervalMs = options.intervalMs ?? 5000;
  const log = options.log ?? ((message: string) => console.warn(message));
  for (let attempt = 1; ; attempt++) {
    try {
      const result = await db.query<{ exists: boolean }>(
        `SELECT to_regclass('run_tokens') IS NOT NULL
            AND to_regclass('image_repository_owners') IS NOT NULL AS exists`
      );
      if (result.rows[0]?.exists) return;
      if (attempt === 1 || attempt % 12 === 0) {
        log(
          '[Runner] Waiting for the run_tokens and image_repository_owners tables — run the API migrations (npm run db:migrate). No runs are claimed until they exist.'
        );
      }
    } catch (err) {
      log(`[Runner] Could not check the database schema: ${(err as Error).message}`);
    }
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
}
