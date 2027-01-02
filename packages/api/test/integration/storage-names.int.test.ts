/**
 * Storage names are unique per owner (as on Apify), not globally: two
 * users can each have a dataset / KV store / request queue with the same
 * name, neither sees the other's, and neither learns the other's exists.
 * Before the fix the tables declared `name TEXT UNIQUE` and the second
 * user's create answered 500 with the constraint name in the message.
 */
import { describe, it, expect, beforeAll, afterEach, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
} from './setup.js';

const TABLES = ['datasets', 'key_value_stores', 'request_queues'] as const;

const KINDS = [
  { path: 'datasets', table: 'datasets' },
  { path: 'key-value-stores', table: 'key_value_stores' },
  { path: 'request-queues', table: 'request_queues' },
] as const;

describe('storage names are per owner (integration)', () => {
  let app: FastifyInstance;
  let alice: { userId: string; token: string };
  let bob: { userId: string; token: string };

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
  });

  afterEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await app.close();
  });

  async function users() {
    alice = await createTestUser('alice@storage-names.test');
    bob = await createTestUser('bob@storage-names.test');
  }

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  const create = (path: string, token: string, name: string) =>
    app.inject({
      method: 'POST',
      url: `/v2/${path}?name=${encodeURIComponent(name)}`,
      headers: auth(token),
    });

  describe.each(KINDS)('$path', ({ path }) => {
    it('lets two users create the same name, each getting their own', async () => {
      await users();
      const a = await create(path, alice.token, 'shared-name');
      expect(a.statusCode).toBe(201);
      const b = await create(path, bob.token, 'shared-name');
      // Pre-fix: 500 "duplicate key value violates unique constraint ..."
      expect(b.statusCode).toBe(201);
      const aId = a.json().data.id as string;
      const bId = b.json().data.id as string;
      expect(aId).not.toBe(bId);
      expect(a.json().data.userId).toBe(alice.userId);
      expect(b.json().data.userId).toBe(bob.userId);

      // Get-or-create by name returns the caller's own, with 200.
      const again = await create(path, bob.token, 'shared-name');
      expect(again.statusCode).toBe(200);
      expect(again.json().data.id).toBe(bId);

      // Lookup by name resolves per owner.
      for (const [user, id] of [
        [alice, aId],
        [bob, bId],
      ] as const) {
        const get = await app.inject({
          method: 'GET',
          url: `/v2/${path}/shared-name`,
          headers: auth(user.token),
        });
        expect(get.statusCode).toBe(200);
        expect(get.json().data.id).toBe(id);

        const list = await app.inject({
          method: 'GET',
          url: `/v2/${path}`,
          headers: auth(user.token),
        });
        expect(list.json().data.items.map((s: { id: string }) => s.id)).toEqual([id]);
      }

      // Deleting one user's storage by name leaves the other's alone.
      const del = await app.inject({
        method: 'DELETE',
        url: `/v2/${path}/shared-name`,
        headers: auth(bob.token),
      });
      expect(del.statusCode).toBe(204);
      const stillThere = await app.inject({
        method: 'GET',
        url: `/v2/${path}/${aId}`,
        headers: auth(alice.token),
      });
      expect(stillThere.statusCode).toBe(200);
    });

    it('get-or-create by name is race-free for one owner', async () => {
      await users();
      const results = await Promise.all(
        Array.from({ length: 10 }, () => create(path, alice.token, 'raced'))
      );
      expect(results.map((r) => r.statusCode).sort()).toEqual([
        200, 200, 200, 200, 200, 200, 200, 200, 200, 201,
      ]);
      expect(new Set(results.map((r) => r.json().data.id)).size).toBe(1);
    });
  });

  it('auto-creates a storage of your own on write when another user has the name', async () => {
    await users();
    const aDs = (await create('datasets', alice.token, 'results')).json().data.id as string;
    const aKv = (await create('key-value-stores', alice.token, 'results')).json().data.id as string;
    const aRq = (await create('request-queues', alice.token, 'results')).json().data.id as string;

    // Pre-fix: datasets and queues 500 (the INSERT no-oped on the global
    // name constraint, then a non-null assertion threw); KV answered 404.
    const push = await app.inject({
      method: 'POST',
      url: '/v2/datasets/results/items',
      headers: auth(bob.token),
      payload: [{ n: 1 }],
    });
    expect(push.statusCode).toBe(201);
    const setRecord = await app.inject({
      method: 'PUT',
      url: '/v2/key-value-stores/results/records/OUTPUT',
      headers: auth(bob.token),
      payload: { ok: true },
    });
    expect(setRecord.statusCode).toBe(201);
    const addOne = await app.inject({
      method: 'POST',
      url: '/v2/request-queues/results/requests',
      headers: auth(bob.token),
      payload: { url: 'https://example.com/1' },
    });
    expect(addOne.statusCode).toBe(201);
    const addBatch = await app.inject({
      method: 'POST',
      url: '/v2/request-queues/results/requests/batch',
      headers: auth(bob.token),
      payload: [{ url: 'https://example.com/2' }],
    });
    expect(addBatch.statusCode).toBe(200);

    // Bob's writes went to storages of his own, not Alice's.
    const { pool } = await import('../../src/db/index.js');
    for (const [table, aliceId] of [
      ['datasets', aDs],
      ['key_value_stores', aKv],
      ['request_queues', aRq],
    ] as const) {
      const rows = await pool.query<{ id: string; user_id: string }>(
        `SELECT id, user_id FROM ${table} WHERE name = 'results' ORDER BY user_id = $1 DESC`,
        [alice.userId]
      );
      expect(rows.rows).toHaveLength(2);
      expect(rows.rows[0]).toEqual({ id: aliceId, user_id: alice.userId });
      expect(rows.rows[1]!.user_id).toBe(bob.userId);
    }
    const aliceDs = await app.inject({
      method: 'GET',
      url: `/v2/datasets/${aDs}`,
      headers: auth(alice.token),
    });
    expect(aliceDs.json().data.itemCount).toBe(0);
    const aliceRq = await pool.query(`SELECT 1 FROM requests WHERE queue_id = $1`, [aRq]);
    expect(aliceRq.rowCount).toBe(0);
  });

  it("answers 404, not 500, when a write names another user's storage id", async () => {
    await users();
    const aDs = (await create('datasets', alice.token, 'a-ds')).json().data.id as string;
    const aKv = (await create('key-value-stores', alice.token, 'a-kv')).json().data.id as string;
    const aRq = (await create('request-queues', alice.token, 'a-rq')).json().data.id as string;

    const writes = [
      { method: 'POST', url: `/v2/datasets/${aDs}/items`, payload: [{ n: 1 }] },
      { method: 'PUT', url: `/v2/key-value-stores/${aKv}/records/K`, payload: { n: 1 } },
      {
        method: 'POST',
        url: `/v2/request-queues/${aRq}/requests`,
        payload: { url: 'https://e.x' },
      },
      {
        method: 'POST',
        url: `/v2/request-queues/${aRq}/requests/batch`,
        payload: [{ url: 'https://e.x' }],
      },
    ] as const;
    for (const w of writes) {
      const res = await app.inject({ ...w, headers: auth(bob.token) });
      expect(res.statusCode, w.url).toBe(404);
      expect(res.json().error.type).toBe('record-not-found');
    }
  });

  describe('migration', () => {
    async function constraints(table: string) {
      const { pool } = await import('../../src/db/index.js');
      const r = await pool.query<{ conname: string; cols: string[] }>(
        `SELECT con.conname,
                array_agg(att.attname::text ORDER BY k.ord) AS cols
           FROM pg_constraint con
           CROSS JOIN LATERAL unnest(con.conkey) WITH ORDINALITY AS k(attnum, ord)
           JOIN pg_attribute att ON att.attrelid = con.conrelid AND att.attnum = k.attnum
          WHERE con.conrelid = $1::regclass AND con.contype = 'u'
          GROUP BY con.conname
          ORDER BY con.conname`,
        [table]
      );
      return r.rows;
    }

    it('has UNIQUE(user_id, name) and no global name constraint', async () => {
      for (const table of TABLES) {
        expect(await constraints(table)).toEqual([
          { conname: `${table}_user_id_name_key`, cols: ['user_id', 'name'] },
        ]);
      }
    });

    it('upgrades a database created by the old schema, twice, keeping its data', async () => {
      const { pool } = await import('../../src/db/index.js');
      await users();
      // Recreate the pre-fix shape: the column-level `name TEXT UNIQUE`
      // (default name <table>_name_key), except on key_value_stores where
      // it carries a non-default name, to prove the migration finds the
      // constraint in the catalog rather than by its default spelling.
      for (const table of TABLES) {
        const oldName = table === 'key_value_stores' ? 'legacy_kvs_name_uniq' : `${table}_name_key`;
        await pool.query(`ALTER TABLE ${table} DROP CONSTRAINT ${table}_user_id_name_key`);
        await pool.query(`ALTER TABLE ${table} ADD CONSTRAINT ${oldName} UNIQUE (name)`);
        await pool.query(
          `INSERT INTO ${table} (id, name, user_id) VALUES
             ('old-named-${table.length}', 'legacy', $1),
             ('old-anon-${table.length}', NULL, $1),
             ('old-orphan-${table.length}', 'orphan', NULL)`,
          [alice.userId]
        );
      }
      // Old schema: a second user can't take the name (what the fix removes).
      await expect(
        pool.query(`INSERT INTO datasets (id, name, user_id) VALUES ('x', 'legacy', $1)`, [
          bob.userId,
        ])
      ).rejects.toMatchObject({ code: '23505' });

      await runMigrations();
      await runMigrations();

      for (const table of TABLES) {
        expect(await constraints(table)).toEqual([
          { conname: `${table}_user_id_name_key`, cols: ['user_id', 'name'] },
        ]);
        const rows = await pool.query(
          `SELECT id, name, user_id FROM ${table} WHERE id LIKE 'old-%' ORDER BY id`
        );
        expect(rows.rows).toEqual([
          { id: `old-anon-${table.length}`, name: null, user_id: alice.userId },
          { id: `old-named-${table.length}`, name: 'legacy', user_id: alice.userId },
          { id: `old-orphan-${table.length}`, name: 'orphan', user_id: null },
        ]);
      }

      // Alice still finds her storage by name; Bob can now have his own.
      for (const { path } of KINDS) {
        const mine = await create(path, alice.token, 'legacy');
        expect(mine.statusCode).toBe(200);
        expect(mine.json().data.id).toMatch(/^old-named-/);
        const his = await create(path, bob.token, 'legacy');
        expect(his.statusCode).toBe(201);
        expect(his.json().data.id).not.toMatch(/^old-/);
      }
    });
  });
});
