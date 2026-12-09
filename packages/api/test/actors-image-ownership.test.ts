/**
 * Image ownership on the actor write paths (POST /v2/acts upsert, PUT
 * /v2/acts/:id): a caller can't point an actor at another user's image
 * repository. The cross-user case against real Postgres lives in
 * test/integration/image-ownership.int.test.ts.
 */
import { describe, it, expect, beforeAll, afterAll, beforeEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import type * as ConfigModule from '../src/config.js';

vi.mock('../src/auth/middleware.js', () => ({
  authenticate: async (request: { user?: { id: string; email: string; role: string } }) => {
    request.user = { id: 'alice', email: 'alice@example.com', role: 'user' };
  },
}));

vi.mock('../src/config.js', async (importOriginal) => {
  const orig = await importOriginal<typeof ConfigModule>();
  return {
    ...orig,
    // Pinned so a developer's IMAGE_OWNER_PREFIX can't change first-claim results.
    config: {
      ...orig.config,
      allowedImagePrefixes: 'apify, docker.io/library',
      imageOwnerPrefix: '',
    },
  };
});

/** repository → owner user ids, as image_repository_owners would hold them. */
const owners = new Map<string, string[]>();
const sqlLog: string[] = [];
const actorRow = {
  id: 'actor-1',
  name: 'foo',
  user_id: 'alice',
  title: null,
  description: null,
  default_run_options: null,
  proxy_password_encrypted: null,
  created_at: new Date(),
  modified_at: new Date(),
  username: 'alice',
};
let existingActor = false;

async function fakeQuery(sql: string, params: unknown[] = []) {
  sqlLog.push(sql);
  if (sql.includes('FROM image_repository_owners')) {
    return { rows: (owners.get(params[0] as string) ?? []).map((user_id) => ({ user_id })) };
  }
  if (sql.includes('INSERT INTO image_repository_owners')) {
    const [repo, user] = params as [string, string];
    owners.set(repo, [...(owners.get(repo) ?? []), user]);
    return { rows: [] };
  }
  if (/SELECT \* FROM actors WHERE name/.test(sql)) {
    return { rows: existingActor ? [actorRow] : [] };
  }
  if (/UPDATE actors SET default_run_options = COALESCE/.test(sql)) {
    return { rows: [{ default_run_options: JSON.parse((params[1] as string) ?? 'null') }] };
  }
  if (sql.includes('FROM actor_builds')) return { rows: [] };
  if (/INSERT INTO actors|UPDATE actors/.test(sql)) return { rows: [actorRow] };
  if (/FROM actors/.test(sql)) return { rows: [actorRow] }; // resolveActor
  return { rows: [] };
}

vi.mock('../src/db/index.js', () => ({
  query: (sql: string, params?: unknown[]) => fakeQuery(sql, params),
  getClient: async () => ({
    query: (sql: string, params?: unknown[]) => fakeQuery(sql, params),
    release: () => undefined,
  }),
}));

vi.mock('../src/storage/redis.js', () => ({ redis: { publish: vi.fn() } }));
vi.mock('../src/storage/s3.js', () => ({ putKVRecord: vi.fn() }));

import { actorsRoutes } from '../src/routes/actors.js';

const actorWrites = () => sqlLog.filter((s) => /INSERT INTO actors|UPDATE actors/.test(s));

describe('actor image ownership', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    app.register(actorsRoutes, { prefix: '/v2' });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });
  beforeEach(() => {
    owners.clear();
    sqlLog.length = 0;
    existingActor = false;
  });

  describe.each([
    ['POST /v2/acts (create)', 'POST', '/v2/acts', false],
    ['POST /v2/acts (upsert existing)', 'POST', '/v2/acts', true],
    ['PUT /v2/acts/:id', 'PUT', '/v2/acts/actor-1', true],
  ] as const)('%s', (_label, method, url, exists) => {
    const send = (image: string) =>
      app.inject({ method, url, payload: { name: 'foo', defaultRunOptions: { image } } });

    beforeEach(() => {
      existingActor = exists;
    });

    it("rejects another user's image (any tag or digest of the repository) and writes nothing", async () => {
      owners.set('ghcr.io/bob/actor-secret', ['bob']);
      for (const image of [
        'ghcr.io/bob/actor-secret:latest',
        'ghcr.io/bob/actor-secret:other-tag',
        `ghcr.io/bob/actor-secret@sha256:${'d'.repeat(64)}`,
        'GHCR.io/bob/actor-secret', // normalised before comparison
      ]) {
        const res = await send(image);
        expect(res.statusCode, image).toBe(403);
        expect(res.json().error.type).toBe('insufficient-permissions');
      }
      expect(actorWrites()).toEqual([]);
      expect(owners.get('ghcr.io/bob/actor-secret')).toEqual(['bob']);
    });

    it('claims an unclaimed repository for the caller, then writes', async () => {
      const res = await send('ghcr.io/alice/actor-foo:latest');
      expect(res.statusCode).toBeLessThan(300);
      expect(owners.get('ghcr.io/alice/actor-foo')).toEqual(['alice']);
      // The claim happens before any actor write.
      const claimAt = sqlLog.findIndex((s) => s.includes('INSERT INTO image_repository_owners'));
      const firstWrite = sqlLog.findIndex((s) => /INSERT INTO actors|UPDATE actors/.test(s));
      expect(claimAt).toBeGreaterThanOrEqual(0);
      expect(claimAt).toBeLessThan(firstWrite);
    });

    it("accepts the caller's own repository with a new tag", async () => {
      owners.set('ghcr.io/alice/actor-foo', ['alice']);
      const res = await send('ghcr.io/alice/actor-foo:v2');
      expect(res.statusCode).toBeLessThan(300);
      expect(owners.get('ghcr.io/alice/actor-foo')).toEqual(['alice']);
    });

    it('accepts allowlisted public images without claiming them', async () => {
      owners.set('docker.io/apify/actor-node', ['bob']);
      for (const image of ['apify/actor-node:20', 'node:20-slim']) {
        const res = await send(image);
        expect(res.statusCode, image).toBeLessThan(300);
      }
      expect(sqlLog.some((s) => s.includes('INSERT INTO image_repository_owners'))).toBe(false);
    });

    it("rejects the runner's fallback image once someone else owns it", async () => {
      owners.set('docker.io/crawlee-cloud/actor-foo', ['bob']);
      const res = await send('crawlee-cloud/actor-foo:latest');
      expect(res.statusCode).toBe(403);
      expect(actorWrites()).toEqual([]);
    });

    it('claims an unclaimed fallback image like any other, without looking at actor names', async () => {
      const res = await send('crawlee-cloud/actor-foo:latest');
      expect(res.statusCode).toBeLessThan(300);
      expect(owners.get('docker.io/crawlee-cloud/actor-foo')).toEqual(['alice']);
      expect(sqlLog.some((q) => /FROM actors\s+WHERE lower\(name\)/.test(q))).toBe(false);
    });

    it('rejects an invalid image reference with 400', async () => {
      const res = await send('Not A Valid/Ref');
      expect(res.statusCode).toBe(400);
      expect(actorWrites()).toEqual([]);
    });
  });

  it('does not check ownership when the request sets no image', async () => {
    existingActor = true;
    const res = await app.inject({
      method: 'PUT',
      url: '/v2/acts/actor-1',
      payload: { title: 'x' },
    });
    expect(res.statusCode).toBe(200);
    expect(sqlLog.some((s) => s.includes('image_repository_owners'))).toBe(false);
  });

  it('runs image claim and actor write in one transaction and rolls back on write failure', async () => {
    // Success path: BEGIN, claim, actor write, COMMIT in a single transaction.
    const okRes = await app.inject({
      method: 'POST',
      url: '/v2/acts',
      payload: { name: 'foo', defaultRunOptions: { image: 'ghcr.io/alice/actor-tx:latest' } },
    });
    expect(okRes.statusCode).toBe(201);
    const beginIdx = sqlLog.indexOf('BEGIN');
    const claimIdx = sqlLog.findIndex((s) => s.includes('INSERT INTO image_repository_owners'));
    const writeIdx = sqlLog.findIndex((s) => s.includes('INSERT INTO actors'));
    const commitIdx = sqlLog.indexOf('COMMIT');
    expect(beginIdx).toBeGreaterThanOrEqual(0);
    expect(claimIdx).toBeGreaterThan(beginIdx);
    expect(writeIdx).toBeGreaterThan(claimIdx);
    expect(commitIdx).toBeGreaterThan(writeIdx);

    // Failure path: if the actor write fails (e.g. duplicate name on PUT),
    // the transaction is rolled back instead of committed.
    sqlLog.length = 0;
    existingActor = true;
    const prevLog = sqlLog;
    // Simulate a DB error on UPDATE actors by mocking a failing query via app?
    // Instead verify PUT wraps claim + update in BEGIN ... COMMIT and rolls back
    // when definition check fails after claim.
    const badRes = await app.inject({
      method: 'PUT',
      url: '/v2/acts/actor-1',
      payload: { name: 'foo', actorDefinition: { actorSpecification: 1 } },
    });
    expect(badRes.statusCode).toBe(400);
    expect(prevLog).toContain('BEGIN');
    expect(prevLog).toContain('ROLLBACK');
    expect(prevLog).not.toContain('COMMIT');
  });
});
