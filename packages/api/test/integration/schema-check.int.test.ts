import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import pg from 'pg';
import { assertSchemaMigrated } from '../../src/db/schema-check.js';
import { createTestApp, runMigrations } from './setup.js';

// Real Postgres: the check must agree with what migrate.ts creates.
describe('assertSchemaMigrated (integration)', () => {
  let app: Awaited<ReturnType<typeof createTestApp>>;
  let pool: pg.Pool;
  let client: pg.PoolClient;

  beforeAll(async () => {
    app = await createTestApp();
    await runMigrations();
    pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
    client = await pool.connect();
  });
  afterAll(async () => {
    client.release();
    await pool.end();
    await app.close();
  });

  it('accepts the schema migrate.ts creates', async () => {
    await expect(assertSchemaMigrated(client)).resolves.toBeUndefined();
  });

  // The transaction is rolled back, so the shared test database is untouched.
  it('refuses a v1.7.0 schema', async () => {
    await client.query('BEGIN');
    try {
      await client.query('ALTER TABLE runs DROP COLUMN origin');
      await client.query('DROP TABLE run_tokens, image_repository_owners');
      await expect(assertSchemaMigrated(client)).rejects.toThrow(
        /image_repository_owners, run_tokens, runs\.origin/
      );
    } finally {
      await client.query('ROLLBACK');
    }
  });
});
