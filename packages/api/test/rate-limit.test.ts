/**
 * Rate limiter unit tests (src/rate-limit.ts): request classification and
 * the fail-open behaviour when Redis is down or slow. The Redis client is
 * mocked; the real-Redis paths are in test/integration/rate-limit.int.test.ts.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import type { RateLimitConfig } from '../src/config.js';

interface FakeRedis {
  status: string;
  eval: ReturnType<typeof vi.fn>;
}
const redisMock: { redis?: FakeRedis } = vi.hoisted(() => ({}));
vi.mock('../src/storage/redis.js', () => redisMock);

import {
  classifyRequest,
  classLimit,
  registerRateLimit,
  REDIS_TIMEOUT_MS,
} from '../src/rate-limit.js';
import { configureHttp } from '../src/http-setup.js';

const LIMITS: RateLimitConfig = {
  enabled: true,
  windowSecs: 60,
  loginMax: 1,
  anonymousMax: 2,
  userMax: 3,
  storageMax: 4,
  runMax: 5,
};

const req = (url: string | undefined, user?: Record<string, unknown>, ip = '203.0.113.9') =>
  ({ ip, user, routeOptions: { url } }) as unknown as Parameters<typeof classifyRequest>[0];

describe('classifyRequest', () => {
  it('keys login and credential-less requests by client IP', () => {
    expect(classifyRequest(req('/v2/auth/login'))).toEqual({
      cls: 'login',
      subject: '203.0.113.9',
    });
    expect(classifyRequest(req('/v2/users/me'))).toEqual({
      cls: 'anonymous',
      subject: '203.0.113.9',
    });
  });

  it('puts the SSO callback and code exchange in the login class, not the redirect', () => {
    expect(classifyRequest(req('/v2/auth/oidc/callback'))?.cls).toBe('login');
    expect(classifyRequest(req('/v2/auth/oidc/exchange'))?.cls).toBe('login');
    expect(classifyRequest(req('/v2/auth/oidc/login'))?.cls).toBe('anonymous');
    expect(classifyRequest(req('/v2/auth/config'))?.cls).toBe('anonymous');
  });

  it('counts runner enrollment per IP and leaves other non-/v2 routes exempt', () => {
    expect(classifyRequest(req('/runners/enroll'))).toEqual({
      cls: 'anonymous',
      subject: '203.0.113.9',
    });
    expect(classifyRequest(req('/runners/connect'))).toBeNull();
    expect(classifyRequest(req('/health/ready'))).toBeNull();
  });

  it('keys IPv6 clients by /64 and IPv4-mapped clients as IPv4', () => {
    expect(classifyRequest(req('/v2/users/me', undefined, '2001:db8:1:2:aaaa::1'))?.subject).toBe(
      '2001:db8:1:2::'
    );
    expect(classifyRequest(req('/v2/users/me', undefined, '::ffff:192.0.2.5'))?.subject).toBe(
      '192.0.2.5'
    );
  });

  it('keys users by id, with storage routes in their own class', () => {
    const user = { id: 'u1', role: 'user' };
    expect(classifyRequest(req('/v2/acts', user))).toEqual({ cls: 'user', subject: 'u1' });
    expect(classifyRequest(req('/v2/actor-runs/:runId', user))?.cls).toBe('user');
    for (const url of [
      '/v2/datasets',
      '/v2/datasets/:datasetId/items',
      '/v2/key-value-stores/:storeId/records/:key',
      '/v2/request-queues/:queueId/head/lock',
      '/v2/actor-runs/:runId/dataset/items',
      '/v2/actor-runs/:runId/key-value-store/records/:key',
    ]) {
      expect(classifyRequest(req(url, user)), url).toEqual({ cls: 'storage', subject: 'u1' });
    }
  });

  it('keys run tokens by run, whatever the route', () => {
    const user = { id: 'owner', role: 'user', runId: 'run-1' };
    expect(classifyRequest(req('/v2/datasets/:datasetId/items', user))).toEqual({
      cls: 'run',
      subject: 'run-1',
    });
    expect(classifyRequest(req('/v2/acts/:actorId/runs', user))?.cls).toBe('run');
  });

  it("exempts the runner's service key and everything outside /v2", () => {
    expect(classifyRequest(req('/v2/acts', { id: 'admin', serviceKey: true }))).toBeNull();
    expect(classifyRequest(req('/health/ready'))).toBeNull();
    expect(classifyRequest(req('/metrics', { id: 'admin' }))).toBeNull();
    expect(classifyRequest(req(undefined))).toBeNull();
  });
});

describe('classLimit', () => {
  it('maps each class to its configured limit', () => {
    expect(
      (['login', 'anonymous', 'user', 'storage', 'run'] as const).map((c) => classLimit(LIMITS, c))
    ).toEqual([1, 2, 3, 4, 5]);
  });
});

describe('limiter against a failing Redis (fail open)', () => {
  let app: FastifyInstance;
  let warn: ReturnType<typeof vi.fn>;

  async function build(limits: RateLimitConfig = LIMITS): Promise<FastifyInstance> {
    app = Fastify({ logger: false });
    warn = vi.fn();
    vi.spyOn(app.log, 'warn').mockImplementation(warn);
    await configureHttp(app, { rateLimit: limits });
    app.post('/v2/auth/login', () => ({ ok: true }));
    app.get('/health', () => ({ ok: true }));
    await app.ready();
    return app;
  }

  beforeEach(() => {
    redisMock.redis = undefined;
  });

  afterEach(async () => {
    await app.close();
    vi.useRealTimers();
  });

  it('lets requests through and warns once while Redis is not connected', async () => {
    redisMock.redis = { status: 'reconnecting', eval: vi.fn() };
    const a = await build();
    for (let i = 0; i < 3; i++) {
      expect((await a.inject({ method: 'POST', url: '/v2/auth/login' })).statusCode).toBe(200);
    }
    expect(redisMock.redis.eval).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls[0]?.[1]).toMatch(/cannot reach Redis/);
  });

  it('lets a request through when Redis does not answer in time', async () => {
    redisMock.redis = { status: 'ready', eval: vi.fn(() => new Promise(() => {})) };
    const a = await build();
    const started = Date.now();
    const res = await a.inject({ method: 'POST', url: '/v2/auth/login' });
    expect(res.statusCode).toBe(200);
    expect(Date.now() - started).toBeGreaterThanOrEqual(REDIS_TIMEOUT_MS - 50);
    expect(Date.now() - started).toBeLessThan(REDIS_TIMEOUT_MS + 1000);
  });

  it('lets a request through when the counter update errors', async () => {
    redisMock.redis = {
      status: 'ready',
      eval: vi.fn(() => Promise.reject(new Error('READONLY You cannot write'))),
    };
    const a = await build();
    expect((await a.inject({ method: 'POST', url: '/v2/auth/login' })).statusCode).toBe(200);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it('answers over-limit requests with the 429 envelope (counter from the store)', async () => {
    redisMock.redis = { status: 'ready', eval: vi.fn(() => Promise.resolve([2, 42_000])) };
    const a = await build();
    const res = await a.inject({ method: 'POST', url: '/v2/auth/login' });
    expect(res.statusCode).toBe(429);
    expect(res.headers['retry-after']).toBe('42');
    expect(res.json()).toEqual({
      error: {
        type: 'rate-limit-exceeded',
        message:
          'You have exceeded the rate limit of 1 login attempts from this IP address per 60 seconds. Retry in 42 seconds.',
      },
    });
    const [, numKeys, key, windowMs] = redisMock.redis.eval.mock.calls[0] as unknown[];
    expect([numKeys, key, windowMs]).toEqual([1, 'rate-limit:login:127.0.0.1', 60_000]);
  });

  it('does not touch Redis for exempt routes or when disabled', async () => {
    redisMock.redis = { status: 'ready', eval: vi.fn(() => Promise.resolve([99, 1000])) };
    const a = await build();
    expect((await a.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);
    expect(redisMock.redis.eval).not.toHaveBeenCalled();
    await a.close();

    const off = await build({ ...LIMITS, enabled: false });
    const res = await off.inject({ method: 'POST', url: '/v2/auth/login' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['x-ratelimit-limit']).toBeUndefined();
    expect(redisMock.redis.eval).not.toHaveBeenCalled();
  });

  it('does not limit a class whose limit is 0', async () => {
    redisMock.redis = { status: 'ready', eval: vi.fn(() => Promise.resolve([99, 1000])) };
    const a = await build({ ...LIMITS, loginMax: 0 });
    expect((await a.inject({ method: 'POST', url: '/v2/auth/login' })).statusCode).toBe(200);
    expect(redisMock.redis.eval).not.toHaveBeenCalled();
  });

  it('warns at startup when disabled in production', async () => {
    const previous = process.env.NODE_ENV;
    process.env.NODE_ENV = 'production';
    try {
      const a = Fastify({ logger: false });
      const spy = vi.spyOn(a.log, 'warn').mockImplementation(() => {});
      await registerRateLimit(a, { ...LIMITS, enabled: false });
      expect(spy).toHaveBeenCalledWith(expect.stringMatching(/RATE_LIMIT_ENABLED=false/));
      app = a;
    } finally {
      process.env.NODE_ENV = previous;
    }
  });
});
