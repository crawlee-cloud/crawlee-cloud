/**
 * Actor image ownership against real Postgres: one user can't point an
 * actor at another user's image repository, first claims are atomic, and
 * the migration grandfathers existing images.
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

describe('image ownership (integration)', () => {
  let app: FastifyInstance;
  let alice: { userId: string; token: string };
  let bob: { userId: string; token: string };

  const push = (token: string, name: string, image: string) =>
    app.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: { authorization: `Bearer ${token}` },
      payload: { name, defaultRunOptions: { image } },
    });

  let previousAllowed: string;

  beforeAll(async () => {
    // config is a module singleton, already loaded by setup.js's imports.
    const { config } = await import('../../src/config.js');
    previousAllowed = config.allowedImagePrefixes;
    config.allowedImagePrefixes = 'apify,docker.io/library';
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
  });

  afterEach(async () => {
    await cleanDatabase();
  });

  afterAll(async () => {
    await app.close();
    const { config } = await import('../../src/config.js');
    config.allowedImagePrefixes = previousAllowed;
  });

  async function users() {
    alice = await createTestUser('alice@image.test');
    bob = await createTestUser('bob@image.test');
  }

  it("rejects setting another user's image on create, upsert and update", async () => {
    await users();
    expect(
      (await push(alice.token, 'scraper', 'ghcr.io/alice-org/actor-scraper:latest')).statusCode
    ).toBe(201);

    // Bob creates an actor pointing at Alice's image (any tag): rejected.
    const steal = await push(bob.token, 'mine', 'ghcr.io/alice-org/actor-scraper:v2');
    expect(steal.statusCode).toBe(403);
    expect(steal.json().error.type).toBe('insufficient-permissions');

    // Bob's own actor, then a PUT to Alice's image: rejected, unchanged.
    const own = await push(bob.token, 'mine', 'ghcr.io/bob-org/actor-mine:latest');
    expect(own.statusCode).toBe(201);
    const bobActorId = own.json().data.id as string;
    const put = await app.inject({
      method: 'PUT',
      url: `/v2/acts/${bobActorId}`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: {
        defaultRunOptions: { image: 'ghcr.io/alice-org/actor-scraper@sha256:' + 'a'.repeat(64) },
      },
    });
    expect(put.statusCode).toBe(403);
    const get = await app.inject({
      method: 'GET',
      url: `/v2/acts/${bobActorId}`,
      headers: { authorization: `Bearer ${bob.token}` },
    });
    expect(get.json().data.defaultRunOptions.image).toBe('ghcr.io/bob-org/actor-mine:latest');

    // Alice keeps using her repository with a new tag.
    expect(
      (await push(alice.token, 'scraper', 'ghcr.io/alice-org/actor-scraper:v2')).statusCode
    ).toBe(200);
  });

  it("a fallback image is first-claim, and renaming an actor can't take it over", async () => {
    await users();
    const create = (token: string, name: string) =>
      app.inject({
        method: 'POST',
        url: '/v2/acts',
        headers: { authorization: `Bearer ${token}` },
        payload: { name },
      });
    // Bob's older image-less actor is renamed to Alice's name after the
    // fact: with no name-based inference, it gains nothing.
    const old = await create(bob.token, 'unrelated');
    expect(old.statusCode).toBe(201);

    // Alice's `crc push` registers before uploading: it claims the image.
    expect(
      (await push(alice.token, 'scraper', 'crawlee-cloud/actor-scraper:latest')).statusCode
    ).toBe(201);

    const rename = await app.inject({
      method: 'PUT',
      url: `/v2/acts/${old.json().data.id as string}`,
      headers: { authorization: `Bearer ${bob.token}` },
      payload: { name: 'scraper' },
    });
    expect(rename.statusCode).toBe(200);
    // Bob can't point an actor at it; his image-less `scraper` is refused by
    // the runner (owned-by-other, covered in the runner's image-guard tests).
    expect(
      (await push(bob.token, 'scraper', 'crawlee-cloud/actor-scraper:latest')).statusCode
    ).toBe(403);
    expect((await push(bob.token, 'other', 'crawlee-cloud/actor-scraper:2')).statusCode).toBe(403);
  });

  it('an unclaimed actor-<name> image can be used by an actor with a different name', async () => {
    await users();
    // e.g. a CI-built image shared by a staging copy of the actor.
    expect(
      (await push(alice.token, 'scraper-prod', 'crawlee-cloud/actor-scraper:1')).statusCode
    ).toBe(201);
    expect(
      (await push(alice.token, 'scraper-staging', 'crawlee-cloud/actor-scraper:1')).statusCode
    ).toBe(201);
    expect((await push(bob.token, 'scraper', 'crawlee-cloud/actor-scraper:1')).statusCode).toBe(
      403
    );
  });

  it("a new admin (ADMIN_EMAIL changed) can re-push the old admin's images", async () => {
    await users();
    const { pool } = await import('../../src/db/index.js');
    await pool.query(`UPDATE users SET role = 'admin' WHERE id = ANY($1)`, [
      [alice.userId, bob.userId],
    ]);
    expect((await push(alice.token, 'scraper', 'ghcr.io/team/actor-scraper:1')).statusCode).toBe(
      201
    );
    // Bob is the new admin: allowed, and alice stays the recorded owner.
    expect((await push(bob.token, 'scraper', 'ghcr.io/team/actor-scraper:2')).statusCode).toBe(201);
    const owners = await pool.query(
      `SELECT user_id FROM image_repository_owners WHERE repository = 'ghcr.io/team/actor-scraper'`
    );
    expect(owners.rows.map((r) => r.user_id)).toEqual([alice.userId]);
  });

  it('lets anyone use allowlisted public images, without claiming them', async () => {
    await users();
    expect((await push(alice.token, 'a', 'apify/actor-node:20')).statusCode).toBe(201);
    expect((await push(bob.token, 'b', 'apify/actor-node:20')).statusCode).toBe(201);
    expect((await push(bob.token, 'c', 'node:20')).statusCode).toBe(201);
    const { pool } = await import('../../src/db/index.js');
    const claims = await pool.query(
      `SELECT 1 FROM image_repository_owners WHERE repository LIKE 'docker.io/%'`
    );
    expect(claims.rowCount).toBe(0);
  });

  it('RUNNER_ALLOWED_IMAGES refuses images outside it for everyone, admins included, before claiming', async () => {
    await users();
    const { config } = await import('../../src/config.js');
    const { pool } = await import('../../src/db/index.js');
    await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [bob.userId]);
    const previous = config.runnerAllowedImages;
    config.runnerAllowedImages = 'ghcr.io/acme/*,crawlee-cloud/actor-*';
    try {
      // Outside the list: refused for a user and for an admin, and a public
      // (ALLOWED_IMAGE_PREFIXES) image is no exception.
      for (const [token, image] of [
        [alice.token, 'evil.example/miner:latest'],
        [bob.token, 'evil.example/miner:latest'],
        [alice.token, 'apify/actor-node:20'],
      ] as const) {
        const res = await push(token, 'x', image);
        expect(res.statusCode).toBe(403);
        expect(res.json().error).toEqual({
          type: 'insufficient-permissions',
          message: `Image not allowed by RUNNER_ALLOWED_IMAGES: ${image}`,
        });
      }
      const refusedClaims = await pool.query(
        `SELECT 1 FROM image_repository_owners WHERE repository LIKE 'evil.example/%'`
      );
      expect(refusedClaims.rowCount).toBe(0);

      // A PUT onto a refused image leaves the actor unchanged.
      const ok = await push(alice.token, 'scraper', 'ghcr.io/acme/scraper:1');
      expect(ok.statusCode).toBe(201);
      const put = await app.inject({
        method: 'PUT',
        url: `/v2/acts/${ok.json().data.id as string}`,
        headers: { authorization: `Bearer ${alice.token}` },
        payload: { defaultRunOptions: { image: 'ghcr.io/other/scraper:1' } },
      });
      expect(put.statusCode).toBe(403);
      expect(put.json().error.message).toMatch(/RUNNER_ALLOWED_IMAGES/);

      // Inside the list: the ownership rule still applies (claimed by alice).
      expect((await push(bob.token, 'mine', 'crawlee-cloud/actor-mine:latest')).statusCode).toBe(
        201
      );
      const owners = await pool.query(
        `SELECT user_id FROM image_repository_owners WHERE repository = 'ghcr.io/acme/scraper'`
      );
      expect(owners.rows.map((r) => r.user_id)).toEqual([alice.userId]);
    } finally {
      config.runnerAllowedImages = previous;
    }
  });

  it('a concurrent first claim of one repository has exactly one winner', async () => {
    await users();
    const [a, b] = await Promise.all([
      push(alice.token, 'x', 'registry.example.com/shared/actor-x:1'),
      push(bob.token, 'x', 'registry.example.com/shared/actor-x:1'),
    ]);
    expect([a.statusCode, b.statusCode].sort()).toEqual([201, 403]);
    const { pool } = await import('../../src/db/index.js');
    const owners = await pool.query(
      `SELECT user_id FROM image_repository_owners WHERE repository = 'registry.example.com/shared/actor-x'`
    );
    expect(owners.rowCount).toBe(1);
  });

  it('migration grandfathers existing images for their owners, shared ones for each user', async () => {
    const { pool } = await import('../../src/db/index.js');
    const { migrateImageOwnership } = await import('../../src/lib/image-ownership.js');
    const schemaName = `imgmig_${Date.now().toString(36)}`;
    const client = await pool.connect();
    const warnings: string[] = [];
    try {
      // An isolated schema with just the tables the migration reads, so the
      // real image_repository_owners table is left alone.
      await client.query(`CREATE SCHEMA ${schemaName}`);
      await client.query(`SET search_path TO ${schemaName}`);
      await client.query(`
        CREATE TABLE users (id VARCHAR(21) PRIMARY KEY);
        CREATE TABLE actors (id VARCHAR(21) PRIMARY KEY, user_id VARCHAR(21), default_run_options JSONB,
          name TEXT NOT NULL DEFAULT '', created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE actor_builds (id VARCHAR(21) PRIMARY KEY, actor_id VARCHAR(21), status TEXT, image_name TEXT);
        INSERT INTO users VALUES ('u1'), ('u2');
        INSERT INTO actors VALUES
          ('a1', 'u1', '{"image": "ghcr.io/org/actor-one:latest"}'),
          ('a2', 'u2', '{"image": "crawlee-cloud/actor-same:latest"}'),
          ('a3', 'u1', '{"image": "crawlee-cloud/actor-same:latest"}'),
          ('a4', NULL, '{"image": "ghcr.io/org/orphan:latest"}'),
          ('a5', 'u2', '{"image": "Not Valid"}');
        -- Image-less actors run crawlee-cloud/actor-<name>: the oldest
        -- per name (case-insensitive) owns it; an explicit claim wins.
        INSERT INTO actors (id, user_id, default_run_options, name, created_at) VALUES
          ('f1', 'u2', NULL, 'Scraper', '2024-02-01'),
          ('f2', 'u1', '{}', 'scraper', '2024-01-01'),
          ('f3', 'u2', '{"image": ""}', 'same', '2023-01-01'),
          ('f4', NULL, NULL, 'orphaned', '2023-01-01');
        INSERT INTO actor_builds VALUES
          ('b1', 'a1', 'SUCCEEDED', 'ghcr.io/org/actor-old:0.1'),
          ('b2', 'a1', 'RUNNING', 'crawlee-cloud/generated:abc');
      `);

      await migrateImageOwnership(client, (m) => warnings.push(m));
      const rows = await client.query<{ repository: string; user_id: string; source: string }>(
        `SELECT repository, user_id, source FROM image_repository_owners ORDER BY repository, user_id`
      );
      expect(rows.rows).toEqual([
        {
          repository: 'docker.io/crawlee-cloud/actor-same',
          user_id: 'u1',
          source: 'grandfathered',
        },
        {
          repository: 'docker.io/crawlee-cloud/actor-same',
          user_id: 'u2',
          source: 'grandfathered',
        },
        {
          repository: 'docker.io/crawlee-cloud/actor-scraper',
          user_id: 'u1',
          source: 'grandfathered',
        },
        { repository: 'ghcr.io/org/actor-old', user_id: 'u1', source: 'grandfathered' },
        { repository: 'ghcr.io/org/actor-one', user_id: 'u1', source: 'grandfathered' },
      ]);
      expect(warnings.some((w) => w.includes('actor-same') && w.includes('2 users'))).toBe(true);
      expect(warnings.some((w) => w.includes('Not Valid'))).toBe(true);

      // Runs once: a second call neither fails nor re-grandfathers.
      await client.query(
        `INSERT INTO actors VALUES ('a6', 'u2', '{"image": "ghcr.io/org/later:1"}')`
      );
      await migrateImageOwnership(client, () => undefined);
      const later = await client.query(
        `SELECT 1 FROM image_repository_owners WHERE repository = 'ghcr.io/org/later'`
      );
      expect(later.rowCount).toBe(0);
    } finally {
      await client.query(`SET search_path TO public`).catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
  it('migration records registry fallback owners when the API has IMAGE_REGISTRY', async () => {
    const { pool } = await import('../../src/db/index.js');
    const { config } = await import('../../src/config.js');
    const { migrateImageOwnership } = await import('../../src/lib/image-ownership.js');
    const schemaName = `imgmigreg_${Date.now().toString(36)}`;
    const previousRegistry = config.imageRegistry;
    config.imageRegistry = 'GHCR.io/Org/';
    const client = await pool.connect();
    try {
      await client.query(`CREATE SCHEMA ${schemaName}`);
      await client.query(`SET search_path TO ${schemaName}`);
      await client.query(`
        CREATE TABLE users (id VARCHAR(21) PRIMARY KEY);
        CREATE TABLE actors (id VARCHAR(21) PRIMARY KEY, user_id VARCHAR(21), default_run_options JSONB,
          name TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT NOW());
        CREATE TABLE actor_builds (id VARCHAR(21) PRIMARY KEY, actor_id VARCHAR(21), status TEXT, image_name TEXT);
        INSERT INTO users VALUES ('u1');
        INSERT INTO actors VALUES ('a1', 'u1', NULL, 'scraper');
      `);
      await migrateImageOwnership(client, () => undefined);
      const rows = await client.query<{ repository: string }>(
        `SELECT repository FROM image_repository_owners WHERE user_id = 'u1' ORDER BY repository`
      );
      expect(rows.rows.map((r) => r.repository)).toEqual([
        'docker.io/crawlee-cloud/actor-scraper',
        'ghcr.io/org/actor-scraper',
      ]);
    } finally {
      config.imageRegistry = previousRegistry;
      await client.query(`SET search_path TO public`).catch(() => undefined);
      await client.query(`DROP SCHEMA IF EXISTS ${schemaName} CASCADE`).catch(() => undefined);
      client.release();
    }
  });
});
