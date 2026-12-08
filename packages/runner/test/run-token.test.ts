/**
 * Per-run API tokens (run-token.ts). The SQL itself is exercised against
 * real Postgres by packages/api/test/integration/run-tokens.int.test.ts;
 * these pin the token shape, what is stored, and the fail-closed paths.
 */
import { describe, it, expect, vi } from 'vitest';
import { createHash } from 'node:crypto';
import type pg from 'pg';
import {
  waitForPlatformSchema,
  mintRunToken,
  revokeRunTokens,
  RUN_TOKEN_PREFIX,
  RUN_TOKEN_EXPIRY_GRACE_SECS,
} from '../src/run-token.js';

function fakeDb(rowCount = 1) {
  const query = vi.fn().mockResolvedValue({ rows: [], rowCount });
  return { db: { query } as unknown as pg.Pool, query };
}

describe('mintRunToken', () => {
  it('returns a high-entropy prefixed token and stores only its SHA-256', async () => {
    const { db, query } = fakeDb();
    const token = await mintRunToken(db, { id: 'run-1', user_id: 'user-1', timeout_secs: 600 });

    expect(token).toMatch(new RegExp(`^${RUN_TOKEN_PREFIX}[0-9a-f]{64}$`));
    // Must not collide with the API-key branch of the auth middleware.
    expect(token.startsWith('cp_')).toBe(false);

    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/INSERT INTO run_tokens/);
    // Replaces any earlier token of the run in the same statement, so a
    // token left behind by a crashed runner can't revive on resurrect.
    expect(sql).toMatch(/DELETE FROM run_tokens WHERE run_id = \$2/);
    expect(params).toContain('run-1');
    expect(params).toContain('user-1');
    expect(params).toContain(createHash('sha256').update(token).digest('hex'));
    expect(params).not.toContain(token);
    // Hard expiry covers the run timeout plus the image-pull/teardown grace.
    expect(params).toContain(600 + RUN_TOKEN_EXPIRY_GRACE_SECS);
  });

  it('mints a different token every time', async () => {
    const { db } = fakeDb();
    const run = { id: 'run-1', user_id: 'user-1', timeout_secs: 60 };
    expect(await mintRunToken(db, run)).not.toBe(await mintRunToken(db, run));
  });

  it('falls back to a default timeout when the run has none', async () => {
    const { db, query } = fakeDb();
    await mintRunToken(db, { id: 'run-1', user_id: 'user-1', timeout_secs: null });
    const params = query.mock.calls[0][1] as unknown[];
    const expirySecs = params.find((p) => typeof p === 'number');
    expect(expirySecs).toBeGreaterThan(RUN_TOKEN_EXPIRY_GRACE_SECS);
  });

  it('refuses to mint for a run with no owner', async () => {
    const { db, query } = fakeDb();
    await expect(
      mintRunToken(db, { id: 'run-1', user_id: null, timeout_secs: 60 })
    ).rejects.toThrow(/no owner/);
    expect(query).not.toHaveBeenCalled();
  });
});

describe('revokeRunTokens', () => {
  it('deletes every token of the run and reports how many', async () => {
    const { db, query } = fakeDb(2);
    expect(await revokeRunTokens(db, 'run-1')).toBe(2);
    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toMatch(/DELETE FROM run_tokens WHERE run_id = \$1/);
    expect(params).toEqual(['run-1']);
  });
});

describe('waitForPlatformSchema', () => {
  it('returns at once when the tables exist', async () => {
    const query = vi.fn().mockResolvedValue({ rows: [{ exists: true }] });
    await waitForPlatformSchema({ query } as unknown as pg.Pool, { intervalMs: 1 });
    expect(query).toHaveBeenCalledTimes(1);
    expect(query.mock.calls[0][0]).toMatch(/to_regclass\('run_tokens'\)/);
    expect(query.mock.calls[0][0]).toMatch(/to_regclass\('image_repository_owners'\)/);
  });

  it('waits (instead of failing runs) until the API has migrated', async () => {
    const query = vi
      .fn()
      .mockResolvedValueOnce({ rows: [{ exists: false }] })
      .mockRejectedValueOnce(new Error('connection refused'))
      .mockResolvedValueOnce({ rows: [{ exists: true }] });
    const log = vi.fn();
    await waitForPlatformSchema({ query } as unknown as pg.Pool, { intervalMs: 1, log });
    expect(query).toHaveBeenCalledTimes(3);
    expect(log).toHaveBeenCalled();
  });
});
