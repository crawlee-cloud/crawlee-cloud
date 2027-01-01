/**
 * Startup check that the database has been migrated for this API version.
 *
 * Without it the API starts on an old schema, answers /health with 200, and
 * then fails every run start with a 500. Some deploy paths don't run
 * migrations themselves, so an upgrade could break that way unnoticed.
 */
import type pg from 'pg';

/**
 * Schema objects this version can't work without. When migrate.ts adds one
 * that a request path depends on, add it here.
 */
const MISSING_OBJECTS_SQL = `
SELECT name
  FROM (VALUES
    ('image_repository_owners', to_regclass('image_repository_owners') IS NOT NULL),
    ('run_tokens', to_regclass('run_tokens') IS NOT NULL),
    ('runs.origin', EXISTS (
      SELECT 1 FROM pg_attribute
       WHERE attrelid = to_regclass('runs') AND attname = 'origin' AND NOT attisdropped))
  ) AS required(name, present)
 WHERE NOT present
 ORDER BY name`;

export async function assertSchemaMigrated(db: {
  query: (sql: string) => Promise<Pick<pg.QueryResult<{ name: string }>, 'rows'>>;
}): Promise<void> {
  const { rows } = await db.query(MISSING_OBJECTS_SQL);
  if (rows.length === 0) return;
  throw new Error(
    `The database schema is out of date (missing: ${rows.map((r) => r.name).join(', ')}). ` +
      'Run the migrations before starting the API: `npm run db:migrate`, or ' +
      '`node packages/api/dist/db/migrate.js` in the Docker image.'
  );
}
