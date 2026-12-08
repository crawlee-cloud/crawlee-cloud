/**
 * Actor image ownership — the database side of the rule in image-policy.ts.
 *
 * `image_repository_owners` records which users own which normalised image
 * repository. The API checks it on every write that sets an actor's image
 * and records first claims; the runner re-checks it at claim time.
 */

import type pg from 'pg';
import { getClient, query } from '../db/index.js';
import { config } from '../config.js';
import {
  parseImageRef,
  parseImagePrefixList,
  isPublicImage,
  decideImageAccess,
  describeImageDenial,
  fallbackActorName,
  CLAIMING_REASONS,
  type ImageAccessDecision,
} from './image-policy.js';

/**
 * Implicit owner of a runner fallback image: the user with the oldest actor
 * of that name that has no explicit image. KEEP-IN-SYNC with the runner's
 * copy in packages/runner/src/image-guard.ts.
 */
export const IMPLICIT_FALLBACK_OWNER_SQL = `SELECT user_id FROM actors
  WHERE lower(name) = $1 AND user_id IS NOT NULL
    AND COALESCE(default_run_options->>'image', '') = ''
  ORDER BY created_at, id LIMIT 1`;

export type ImageAuthorization =
  | { ok: true; reason: Extract<ImageAccessDecision, { allowed: true }>['reason'] }
  | { ok: false; statusCode: 400 | 403; body: { error: { type: string; message: string } } };

/**
 * Check that `userId` may use image `ref`, recording a first claim when the
 * repository is unclaimed (or in the caller's namespace). Runs before any
 * actor write so a rejected request changes nothing.
 *
 * The check and the claim run under a per-repository advisory lock, so two
 * users racing to claim the same unclaimed repository can't both win.
 */
export async function authorizeImageForUser(
  userId: string,
  ref: string,
  /** Name the actor will have after the write (fallback images are per name). */
  actorName: string | null
): Promise<ImageAuthorization> {
  const image = parseImageRef(ref);
  if (!image) {
    return {
      ok: false,
      statusCode: 400,
      body: { error: { type: 'validation_error', message: describeImageDenial(ref, 'invalid') } },
    };
  }

  const allowedPrefixes = parseImagePrefixList(config.allowedImagePrefixes);
  // Public images are never claimed: no DB work.
  if (isPublicImage(image, allowedPrefixes)) return { ok: true, reason: 'public' };

  let username: string | null = null;
  if (config.imageOwnerPrefix.includes('{username}')) {
    const u = await query<{ username: string }>('SELECT username FROM users WHERE id = $1', [
      userId,
    ]);
    username = u.rows[0]?.username ?? null;
  }

  const client = await getClient();
  let releaseError: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `image-repo:${image.repository}`,
    ]);
    const owners = await client.query<{ user_id: string }>(
      'SELECT user_id FROM image_repository_owners WHERE repository = $1',
      [image.repository]
    );
    let implicitOwner: string | null = null;
    const fallbackName = fallbackActorName(image.repository, config.imageRegistry);
    if (owners.rows.length === 0 && fallbackName) {
      const implicit = await client.query<{ user_id: string }>(IMPLICIT_FALLBACK_OWNER_SQL, [
        fallbackName,
      ]);
      implicitOwner = implicit.rows[0]?.user_id ?? null;
    }
    const decision = decideImageAccess({
      image,
      userId,
      username,
      owners: owners.rows.map((r) => r.user_id),
      allowedPrefixes,
      ownerPrefixTemplate: config.imageOwnerPrefix,
      fallbackName,
      implicitOwner,
      actorName,
    });
    if (!decision.allowed) {
      await client.query('ROLLBACK');
      return {
        ok: false,
        statusCode: 403,
        body: {
          error: {
            type: 'insufficient-permissions',
            message: describeImageDenial(ref, decision.reason),
          },
        },
      };
    }
    if (CLAIMING_REASONS.has(decision.reason)) {
      await client.query(
        `INSERT INTO image_repository_owners (repository, user_id, source)
         VALUES ($1, $2, 'claim')
         ON CONFLICT (repository, user_id) DO NOTHING`,
        [image.repository, userId]
      );
    }
    await client.query('COMMIT');
    return { ok: true, reason: decision.reason };
  } catch (err) {
    await client.query('ROLLBACK').catch((e: unknown) => {
      releaseError = e as Error;
    });
    throw err;
  } finally {
    client.release(releaseError);
  }
}

/** DDL for the ownership table. Created by migrateImageOwnership(). */
export const IMAGE_OWNERS_TABLE_SQL = `
CREATE TABLE image_repository_owners (
  -- Normalised repository (registry host + path, no tag/digest), as
  -- produced by parseImageRef() in src/lib/image-policy.ts.
  repository TEXT NOT NULL,
  user_id VARCHAR(21) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  -- 'claim' (first use through the API) or 'grandfathered' (backfilled
  -- from actors/builds that existed when the table was created).
  source TEXT NOT NULL DEFAULT 'claim',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (repository, user_id)
);
CREATE INDEX idx_image_repository_owners_user ON image_repository_owners(user_id);
`;

/**
 * Create image_repository_owners and grandfather existing images, once.
 *
 * Every image currently set on an actor, and every image recorded on one of
 * its SUCCEEDED deploy builds, becomes owned by that actor's owner — so
 * existing actors (and rollbacks to earlier images) keep running. A
 * repository already used by several users is grandfathered for each of
 * them and reported, since that may be a prior use of another user's image.
 *
 * Runs in one transaction under a fixed advisory lock (concurrent API
 * replicas migrate one at a time) and only when the table doesn't exist
 * yet, so images written later by an older API version are not silently
 * grandfathered on a re-run: those are checked by the runner instead.
 * Normalisation is the TypeScript parser, not a SQL re-implementation.
 */
export async function migrateImageOwnership(
  client: pg.PoolClient,
  log: (msg: string) => void = console.warn
): Promise<void> {
  await client.query('BEGIN');
  try {
    await client.query(
      `SELECT pg_advisory_xact_lock(hashtextextended('image-owners-migration', 0))`
    );
    const exists = await client.query<{ t: string | null }>(
      `SELECT to_regclass('image_repository_owners')::text AS t`
    );
    if (exists.rows[0]?.t) {
      await client.query('COMMIT');
      return;
    }
    await client.query(IMAGE_OWNERS_TABLE_SQL);

    const rows = await client.query<{ user_id: string; image: string }>(
      `SELECT a.user_id, a.default_run_options->>'image' AS image
         FROM actors a JOIN users u ON u.id = a.user_id
        WHERE a.default_run_options->>'image' IS NOT NULL
       UNION
       SELECT a.user_id, b.image_name AS image
         FROM actor_builds b
         JOIN actors a ON a.id = b.actor_id
         JOIN users u ON u.id = a.user_id
        WHERE b.status = 'SUCCEEDED' AND b.image_name IS NOT NULL`
    );

    const owners = new Map<string, Set<string>>();
    for (const row of rows.rows) {
      const parsed = parseImageRef(row.image);
      if (!parsed) {
        log(`[image-ownership] skipping unparseable image reference: ${row.image}`);
        continue;
      }
      const set = owners.get(parsed.repository) ?? new Set<string>();
      set.add(row.user_id);
      owners.set(parsed.repository, set);
    }

    const repositories: string[] = [];
    const userIds: string[] = [];
    for (const [repository, users] of owners) {
      if (users.size > 1) {
        log(
          `[image-ownership] repository ${repository} is used by ${String(users.size)} users; grandfathered for all of them. Review: it may be one user running another's image.`
        );
      }
      for (const userId of users) {
        repositories.push(repository);
        userIds.push(userId);
      }
    }
    if (repositories.length > 0) {
      await client.query(
        `INSERT INTO image_repository_owners (repository, user_id, source)
         SELECT r, u, 'grandfathered' FROM unnest($1::text[], $2::text[]) AS t(r, u)
         ON CONFLICT DO NOTHING`,
        [repositories, userIds]
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    await client.query('ROLLBACK').catch(() => undefined);
    throw err;
  }
}
