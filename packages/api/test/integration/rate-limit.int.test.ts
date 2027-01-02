/**
 * /v2 rate limiting (src/rate-limit.ts), end to end against real Redis
 * counters, Postgres-backed authentication and the real route set.
 *
 * Each test builds its own app with small limits. Counters live in Redis
 * for the window, so every test flushes the `rate-limit:*` keys first.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { ApifyClient } from 'apify-client';
import { nanoid } from 'nanoid';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
  type TestAppOptions,
} from './setup.js';
import type { RateLimitConfig } from '../../src/config.js';

const GENEROUS: RateLimitConfig = {
  enabled: true,
  windowSecs: 60,
  loginMax: 1000,
  anonymousMax: 1000,
  userMax: 1000,
  storageMax: 1000,
  runMax: 1000,
};

describe('Rate limiting (integration)', () => {
  let app: FastifyInstance | undefined;

  const auth = (token: string) => ({ authorization: `Bearer ${token}` });

  async function flushCounters(): Promise<void> {
    const { redis } = await import('../../src/storage/redis.js');
    const keys = await redis.keys('rate-limit:*');
    if (keys.length > 0) await redis.del(...keys);
  }

  async function build(
    limits: Partial<RateLimitConfig>,
    options: Omit<TestAppOptions, 'rateLimit'> = {}
  ): Promise<FastifyInstance> {
    app = await createTestApp({ ...options, init: false, rateLimit: { ...GENEROUS, ...limits } });
    return app;
  }

  beforeAll(async () => {
    // A throwaway app connects the DB/Redis/S3 clients once for the file.
    const bootstrap = await createTestApp();
    await runMigrations();
    await ensureS3Bucket();
    await bootstrap.close();
  });

  beforeEach(async () => {
    await flushCounters();
  });

  afterEach(async () => {
    await app?.close();
    app = undefined;
    await cleanDatabase();
    await flushCounters();
  });

  const login = (a: FastifyInstance, remoteAddress: string, headers: Record<string, string> = {}) =>
    a.inject({
      method: 'POST',
      url: '/v2/auth/login',
      remoteAddress,
      headers,
      payload: { email: 'nobody@ratelimit.test.local', password: 'wrong-password' },
    });

  it('limits login per client IP with the platform 429 envelope and Retry-After', async () => {
    const a = await build({ loginMax: 3 });

    for (let i = 0; i < 3; i++) {
      const res = await login(a, '203.0.113.7');
      expect(res.statusCode).toBe(401);
      expect(res.headers['x-ratelimit-limit']).toBe('3');
      expect(res.headers['x-ratelimit-remaining']).toBe(String(2 - i));
    }

    const limited = await login(a, '203.0.113.7');
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({
      error: {
        type: 'rate-limit-exceeded',
        message: expect.stringMatching(
          /^You have exceeded the rate limit of 3 login attempts from this IP address per 60 seconds\. Retry in /
        ),
      },
    });
    const retryAfter = Number(limited.headers['retry-after']);
    expect(retryAfter).toBeGreaterThan(0);
    expect(retryAfter).toBeLessThanOrEqual(60);
    expect(limited.headers['x-ratelimit-remaining']).toBe('0');

    // Another client IP has its own budget.
    expect((await login(a, '203.0.113.8')).statusCode).toBe(401);
  });

  it('ignores a spoofed X-Forwarded-For unless TRUST_PROXY trusts the peer', async () => {
    const a = await build({ loginMax: 1 });
    expect((await login(a, '198.51.100.1', { 'x-forwarded-for': '192.0.2.1' })).statusCode).toBe(
      401
    );
    // A fresh X-Forwarded-For does not buy a fresh bucket: keyed by the socket.
    expect((await login(a, '198.51.100.1', { 'x-forwarded-for': '192.0.2.2' })).statusCode).toBe(
      429
    );
    await a.close();

    // Behind a trusted proxy (here: loopback) the forwarded client IP is the key.
    const proxied = await build({ loginMax: 1 }, { trustProxy: 'loopback' });
    expect((await login(proxied, '127.0.0.1', { 'x-forwarded-for': '192.0.2.1' })).statusCode).toBe(
      401
    );
    expect((await login(proxied, '127.0.0.1', { 'x-forwarded-for': '192.0.2.1' })).statusCode).toBe(
      429
    );
    expect((await login(proxied, '127.0.0.1', { 'x-forwarded-for': '192.0.2.9' })).statusCode).toBe(
      401
    );
  });

  it('keys authenticated traffic per user, with storage routes in their own class', async () => {
    const a = await build({ userMax: 2, storageMax: 5 });
    const alice = await createTestUser('alice@ratelimit.test.local', 'pw-alice-1');
    const bob = await createTestUser('bob@ratelimit.test.local', 'pw-bob-1');

    const acts = (token: string, remoteAddress = '10.1.1.1') =>
      a.inject({ method: 'GET', url: '/v2/acts', headers: auth(token), remoteAddress });

    expect((await acts(alice.token)).statusCode).toBe(200);
    // Same user from another address: same budget.
    expect((await acts(alice.token, '10.9.9.9')).statusCode).toBe(200);
    const limited = await acts(alice.token);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.type).toBe('rate-limit-exceeded');
    expect(limited.json().error.message).toContain('2 requests for this user');

    // Another user from the same address is unaffected.
    expect((await acts(bob.token)).statusCode).toBe(200);

    // Alice's storage calls have their own, higher ceiling.
    const ds = await a.inject({
      method: 'POST',
      url: '/v2/datasets?name=rl-ds',
      headers: auth(alice.token),
    });
    expect(ds.statusCode).toBe(201);
    expect(ds.headers['x-ratelimit-limit']).toBe('5');
  });

  it("gives each run token its own budget, apart from its owner's", async () => {
    const a = await build({ userMax: 4, runMax: 3 });
    const owner = await createTestUser('owner@ratelimit.test.local', 'pw-owner-1');
    const { pool } = await import('../../src/db/index.js');
    const { mintRunToken } = await import('../../../runner/src/run-token.js');

    const actor = await a.inject({
      method: 'POST',
      url: '/v2/acts',
      headers: auth(owner.token),
      payload: { name: 'rl-actor' },
    });
    const actorId = actor.json().data.id as string;
    const startRun = async () => {
      const run = await a.inject({
        method: 'POST',
        url: `/v2/acts/${actorId}/runs`,
        headers: auth(owner.token),
      });
      expect(run.statusCode, run.body).toBe(201);
      const data = run.json().data as { id: string; defaultDatasetId: string };
      const claimed = await pool.query<{ id: string; user_id: string; timeout_secs: number }>(
        `UPDATE runs SET status = 'RUNNING', started_at = NOW() WHERE id = $1
         RETURNING id, user_id, timeout_secs`,
        [data.id]
      );
      return { ...data, token: await mintRunToken(pool, claimed.rows[0]) };
    };
    const runA = await startRun();
    const runB = await startRun();
    // The owner has now spent 3 of 4 (create actor, start two runs).

    const push = (run: { token: string; defaultDatasetId: string }) =>
      a.inject({
        method: 'POST',
        url: `/v2/datasets/${run.defaultDatasetId}/items`,
        headers: auth(run.token),
        payload: [{ n: 1 }],
      });

    for (let i = 0; i < 3; i++) expect((await push(runA)).statusCode).toBe(201);
    const limited = await push(runA);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.message).toContain("3 requests with this run's token");

    // The other run, and the owner's own budget, are untouched by run A.
    expect((await push(runB)).statusCode).toBe(201);
    const ownerCall = await a.inject({
      method: 'GET',
      url: '/v2/acts',
      headers: auth(owner.token),
    });
    expect(ownerCall.statusCode).toBe(200);
    expect(ownerCall.headers['x-ratelimit-remaining']).toBe('0');
  });

  it("never limits the runner's service key", async () => {
    const a = await build({ userMax: 1, storageMax: 1 });
    const admin = await createTestUser('admin@ratelimit.test.local', 'pw-admin-1');
    const { pool } = await import('../../src/db/index.js');
    const { generateApiKey, hashApiKey, sha256ApiKey } = await import('../../src/auth/index.js');
    const { RUNNER_API_KEY_NAME } = await import('../../src/auth/service-key.js');
    const rawKey = generateApiKey();
    await pool.query(
      `INSERT INTO api_keys (id, user_id, name, key_hash, key_sha256, key_preview, created_at, is_active)
       VALUES ($1, $2, $3, $4, $5, $6, NOW(), true)`,
      [
        nanoid(),
        admin.userId,
        RUNNER_API_KEY_NAME,
        await hashApiKey(rawKey),
        sha256ApiKey(rawKey),
        rawKey.slice(0, 8),
      ]
    );

    for (let i = 0; i < 5; i++) {
      const res = await a.inject({ method: 'GET', url: '/v2/acts', headers: auth(rawKey) });
      expect(res.statusCode).toBe(200);
      expect(res.headers['x-ratelimit-limit']).toBeUndefined();
    }
    // The admin's own budget is separate and still enforced.
    expect(
      (await a.inject({ method: 'GET', url: '/v2/acts', headers: auth(admin.token) })).statusCode
    ).toBe(200);
    expect(
      (await a.inject({ method: 'GET', url: '/v2/acts', headers: auth(admin.token) })).statusCode
    ).toBe(429);
  });

  it('limits unauthenticated requests per IP and does not count rejected credentials', async () => {
    const a = await build({ anonymousMax: 1 });
    const me = (headers: Record<string, string> = {}) =>
      a.inject({ method: 'GET', url: '/v2/users/me', headers, remoteAddress: '10.2.2.2' });

    // A request authentication rejects is answered before the limiter.
    for (let i = 0; i < 3; i++) {
      const res = await a.inject({ method: 'GET', url: '/v2/acts', remoteAddress: '10.2.2.2' });
      expect(res.statusCode).toBe(401);
      expect(res.headers['x-ratelimit-limit']).toBeUndefined();
    }

    expect((await me()).statusCode).toBe(200);
    const limited = await me();
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.message).toContain('unauthenticated requests from this IP address');
  });

  it('lets everything through when disabled', async () => {
    const a = await build({ enabled: false, loginMax: 1 });
    for (let i = 0; i < 3; i++) {
      const res = await login(a, '203.0.113.50');
      expect(res.statusCode).toBe(401);
      expect(res.headers['x-ratelimit-limit']).toBeUndefined();
    }
    const { redis } = await import('../../src/storage/redis.js');
    expect(await redis.keys('rate-limit:*')).toEqual([]);
  });

  it('apify-client retries a real 429 and succeeds once the window resets', async () => {
    const a = await build({ windowSecs: 1, storageMax: 1 });
    const { token } = await createTestUser('client@ratelimit.test.local', 'pw-client-1');
    const address = await a.listen({ port: 0, host: '127.0.0.1' });
    const client = new ApifyClient({ token, baseUrl: address.replace(/\/$/, '') });

    const ds = await client.datasets().getOrCreate('rl-client-ds');
    // The window's one storage request is spent: the next call is refused
    // with 429 until the window resets, and the client retries through it.
    await client.dataset(ds.id).pushItems([{ n: 1 }]);

    expect(client.stats.rateLimitErrors.reduce((s, n) => s + n, 0)).toBeGreaterThan(0);
    const items = await new ApifyClient({
      token,
      baseUrl: address.replace(/\/$/, ''),
    })
      .dataset(ds.id)
      .listItems();
    expect(items.items).toEqual([{ n: 1 }]);
  });
});
