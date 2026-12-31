import { describe, expect, it } from 'vitest';
import { assertSchemaMigrated } from '../src/db/schema-check.js';

const db = (missing: string[]) => ({
  query: () => Promise.resolve({ rows: missing.map((name) => ({ name })) }),
});

describe('assertSchemaMigrated', () => {
  it('refuses a database that is missing schema objects and names the command to run', async () => {
    await expect(assertSchemaMigrated(db(['runs.origin', 'run_tokens']))).rejects.toThrow(
      /runs\.origin, run_tokens.*db:migrate/s
    );
  });

  it('accepts a migrated database', async () => {
    await expect(assertSchemaMigrated(db([]))).resolves.toBeUndefined();
  });
});
