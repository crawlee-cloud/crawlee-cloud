/**
 * Get-or-create for the three storage tables (datasets, key_value_stores,
 * request_queues), scoped to one owner.
 *
 * Storage names are unique per owner, as on Apify: the tables carry
 * UNIQUE(user_id, name) (src/db/migrate.ts). Two users can each have a
 * dataset called `results`; neither can see, or learn of, the other's.
 * Every lookup here filters on user_id, and every INSERT absorbs a
 * conflict with ON CONFLICT DO NOTHING and re-reads, so a unique violation
 * never reaches the client as a 500 naming a constraint.
 */

import { nanoid } from 'nanoid';
import type pg from 'pg';
import { query } from '../db/index.js';

export type StorageTable = 'datasets' | 'key_value_stores' | 'request_queues';

/**
 * Bounded: each round either finds the row or inserts it, unless the row
 * is deleted between a conflicting INSERT and the re-read. That needs a
 * DELETE racing every round, so give up then instead of looping.
 */
const MAX_ATTEMPTS = 3;

/**
 * POST /v2/<storages>?name=: return the owner's storage with this name,
 * creating it if missing. `created` tells the route whether to answer 201
 * (new) or 200 (existing), as Apify does. Race-free: two concurrent calls
 * for the same owner and name get the same row, one of them `created`.
 * Returns null only if the row kept disappearing (see MAX_ATTEMPTS).
 */
export async function getOrCreateNamedStorage<T extends pg.QueryResultRow>(
  table: StorageTable,
  name: string,
  userId: string
): Promise<{ row: T; created: boolean } | null> {
  for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
    const existing = await query<T>(`SELECT * FROM ${table} WHERE name = $1 AND user_id = $2`, [
      name,
      userId,
    ]);
    if (existing.rows[0]) return { row: existing.rows[0], created: false };

    // The conflict target is the per-owner constraint, so a conflict can
    // only be this owner's own row (created concurrently): re-read it.
    const inserted = await query<T>(
      `INSERT INTO ${table} (id, name, user_id) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, name) DO NOTHING
       RETURNING *`,
      [nanoid(), name, userId]
    );
    if (inserted.rows[0]) return { row: inserted.rows[0], created: true };
  }
  return null;
}

/**
 * The write routes (push items, set record, add request(s)) take a storage
 * reference that is an id, a name, or `default`, and create the storage on
 * first use: `default` gets a fresh id and no name, anything else becomes
 * both the id and the name of the new storage.
 *
 * Returns null when the reference can't be the caller's: an id taken by
 * another owner's storage (ids are global). The route answers 404, the same
 * as for a storage that doesn't exist, so the answer reveals nothing about
 * other owners. A name another owner uses is no obstacle: names are per
 * owner, so the caller gets a storage of their own.
 */
export async function findOrAutoCreateStorage<T extends pg.QueryResultRow>(
  table: StorageTable,
  ref: string,
  userId: string
): Promise<T | null> {
  const lookup = () =>
    query<T>(`SELECT * FROM ${table} WHERE (id = $1 OR name = $1) AND user_id = $2`, [ref, userId]);

  const found = await lookup();
  if (found.rows[0]) return found.rows[0];

  const id = ref === 'default' ? nanoid() : ref;
  const inserted = await query<T>(
    `INSERT INTO ${table} (id, name, user_id) VALUES ($1, $2, $3)
     ON CONFLICT DO NOTHING
     RETURNING *`,
    [id, ref === 'default' ? null : ref, userId]
  );
  if (inserted.rows[0]) return inserted.rows[0];

  // Conflict: either this owner created the storage concurrently (by id
  // or by name; found now), or the id belongs to another owner (not found,
  // null).
  const raced = await lookup();
  return raced.rows[0] ?? null;
}
