/**
 * Rate limiting of the /v2 API (issue #102), on @fastify/rate-limit with a
 * Redis counter store so every API replica shares the same counters.
 *
 * Registered by configureHttp() (src/http-setup.ts), so production and the
 * integration test app run the same limiter. It runs as the LAST preHandler
 * of each route, after the route's authenticate/optionalAuth hook, so it
 * sees `request.user` and keys authenticated traffic by who made it rather
 * than by IP. A request authentication rejects (401/403) is answered before
 * it reaches the limiter and is not counted: that costs at most one indexed
 * lookup, and API keys and run tokens are not guessable.
 *
 * Classes (limits per fixed window of RATE_LIMIT_WINDOW_SECS, see
 * RateLimitConfig in src/config.ts; a limit of 0 turns that class off):
 *
 *   login      POST /v2/auth/login, per client IP. Strict: it is the one
 *              route that takes a password, so this bounds credential
 *              stuffing and password guessing. The SSO sign-in steps that
 *              turn a one-time value into a session (GET
 *              /v2/auth/oidc/callback, POST /v2/auth/oidc/exchange) share
 *              this class, so their codes can't be guessed at line rate.
 *   anonymous  any other /v2 request that reaches its handler without
 *              credentials (optionalAuth routes such as GET /v2/users/me),
 *              per client IP.
 *   user       authenticated (JWT or API key) requests outside the storage
 *              routes, per user: a user's API keys and dashboard sessions
 *              share one budget, so minting keys does not multiply it.
 *   storage    authenticated requests to datasets, key-value stores and
 *              request queues (and a run's default dataset/KV aliases), per
 *              user. High ceiling: Actor.pushData, queue polling and
 *              locking and KV record writes are high-frequency by design.
 *   run        any request made with a run's own token (cpr_, what the
 *              runner gives each actor container as APIFY_TOKEN), per run.
 *              Very high ceiling so a normal crawler is never throttled,
 *              while a runaway loop in user code is still bounded; per run,
 *              so parallel runs of one user do not share it.
 *
 * Exempt: the runner's own service key (`request.user.serviceKey`,
 * platform traffic), routes outside /v2 (health probes, /metrics), and
 * every request when RATE_LIMIT_ENABLED=false.
 *
 * Client IPs are `request.ip`, which only reads X-Forwarded-For when
 * TRUST_PROXY says so (Fastify's `trustProxy`; off by default so the header
 * cannot be spoofed). IPv6 clients are keyed by /64.
 *
 * Over the limit: 429 with `Retry-After` (seconds) and the platform error
 * envelope `{ error: { type: 'rate-limit-exceeded', message } }`, the type
 * Apify uses; apify-client retries 429 with backoff. Every limited response
 * carries X-RateLimit-Limit / -Remaining / -Reset.
 *
 * Redis outage: the limiter fails OPEN. A counter update that fails, or
 * that Redis does not answer within REDIS_TIMEOUT_MS (ioredis queues
 * commands while it reconnects, which would otherwise stall every request),
 * lets the request through and logs a warning at most once a minute.
 */
import type { FastifyInstance, FastifyRequest } from 'fastify';
import rateLimit, {
  normalizeIP,
  type FastifyRateLimitStore,
  type errorResponseBuilderContext,
} from '@fastify/rate-limit';
import type { RateLimitConfig } from './config.js';
import * as redisStorage from './storage/redis.js';

export type RateLimitClass = 'login' | 'anonymous' | 'user' | 'storage' | 'run';

/** Key of requests the limiter lets through without counting them. */
const EXEMPT = 'exempt';

/** Redis key prefix of the counters: `rate-limit:<class>:<subject>`. */
export const RATE_LIMIT_KEY_PREFIX = 'rate-limit:';

/** How long a counter update may take before the request is let through. */
export const REDIS_TIMEOUT_MS = 500;

/** At most one "Redis unavailable" warning per this many ms. */
const FAIL_OPEN_LOG_INTERVAL_MS = 60_000;

/**
 * Storage hot paths (the `storage` class), by Fastify route pattern: the
 * three storage resources, and a run's default dataset items and KV
 * records addressed through the run.
 */
const STORAGE_ROUTE =
  /^\/v2\/(?:datasets|key-value-stores|request-queues)(?:\/|$)|^\/v2\/actor-runs\/:runId\/(?:dataset|key-value-store)\//;

export const LOGIN_ROUTE = '/v2/auth/login';

/** Runner protocol v2 enrollment, outside /v2 (see classifyRequest). */
export const RUNNER_ENROLL_ROUTE = '/runners/enroll';

/** Routes in the login class (see the class table above). */
export const LOGIN_ROUTES: ReadonlySet<string> = new Set([
  LOGIN_ROUTE,
  '/v2/auth/oidc/callback',
  '/v2/auth/oidc/exchange',
]);

/**
 * Class and subject of a request, or null when it is exempt. Pure: reads
 * only the matched route pattern, `request.user` (set by the auth hooks,
 * which run first) and the client IP.
 */
export function classifyRequest(
  request: Pick<FastifyRequest, 'ip' | 'user'> & { routeOptions?: { url?: string } }
): { cls: RateLimitClass; subject: string } | null {
  const url = request.routeOptions?.url;
  // Runner protocol v2 enrollment (#162) lives outside /v2 and takes a
  // one-time token with no other credentials: count it per IP like any
  // other credential-less request. The runner WebSocket stays exempt.
  if (url === RUNNER_ENROLL_ROUTE) return { cls: 'anonymous', subject: normalizeIP(request.ip) };
  if (!url?.startsWith('/v2/')) return null;

  const user = request.user;
  if (user?.serviceKey) return null;
  if (user?.runId) return { cls: 'run', subject: user.runId };
  if (user) return { cls: STORAGE_ROUTE.test(url) ? 'storage' : 'user', subject: user.id };

  const ip = normalizeIP(request.ip);
  return { cls: LOGIN_ROUTES.has(url) ? 'login' : 'anonymous', subject: ip };
}

export function classLimit(limits: RateLimitConfig, cls: RateLimitClass): number {
  switch (cls) {
    case 'login':
      return limits.loginMax;
    case 'anonymous':
      return limits.anonymousMax;
    case 'user':
      return limits.userMax;
    case 'storage':
      return limits.storageMax;
    case 'run':
      return limits.runMax;
  }
}

function classOfKey(key: string): RateLimitClass {
  return key.slice(0, key.indexOf(':')) as RateLimitClass;
}

/** The 429 the limiter throws; configureHttp's error handler renders it. */
export class RateLimitExceededError extends Error {
  readonly statusCode = 429;
  constructor(message: string) {
    super(message);
    this.name = 'RateLimitExceededError';
  }
}

const CLASS_SUBJECT: Record<RateLimitClass, string> = {
  login: 'login attempts from this IP address',
  anonymous: 'unauthenticated requests from this IP address',
  user: 'requests for this user',
  storage: 'storage requests for this user',
  run: "requests with this run's token",
};

// Fixed window: the first hit in a window sets its expiry. A counter found
// without one (e.g. its PEXPIRE was lost) gets the window again instead of
// counting forever.
const INCR_SCRIPT = `
local current = redis.call('INCR', KEYS[1])
if current == 1 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
end
local ttl = redis.call('PTTL', KEYS[1])
if ttl < 0 then
  redis.call('PEXPIRE', KEYS[1], ARGV[1])
  ttl = tonumber(ARGV[1])
end
return {current, ttl}
`;

/**
 * Increment `key`'s counter for a window of `windowMs`. Reads the shared
 * client at call time (it is created by initRedis(), after the plugin is
 * registered) and refuses at once when it is not connected.
 */
async function incrCounter(
  key: string,
  windowMs: number
): Promise<{ current: number; ttl: number }> {
  const client = redisStorage.redis as typeof redisStorage.redis | undefined;
  if (!client || client.status !== 'ready') {
    throw new Error(`Redis is not connected (status: ${client?.status ?? 'not initialised'})`);
  }
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`Redis did not answer within ${String(REDIS_TIMEOUT_MS)} ms`));
    }, REDIS_TIMEOUT_MS);
  });
  try {
    const result = (await Promise.race([
      client.eval(INCR_SCRIPT, 1, RATE_LIMIT_KEY_PREFIX + key, windowMs),
      timeout,
    ])) as [number, number];
    return { current: result[0], ttl: result[1] };
  } finally {
    clearTimeout(timer);
  }
}

type WarnLogger = Pick<FastifyInstance['log'], 'warn'>;

/** A store class (what @fastify/rate-limit instantiates) that logs its failures. */
function redisStoreClass(log: WarnLogger) {
  let lastWarnAt = -Infinity;
  return class RedisRateLimitStore implements FastifyRateLimitStore {
    incr(
      key: string,
      callback: (error: Error | null, result?: { current: number; ttl: number }) => void,
      timeWindow: number
    ): void {
      incrCounter(key, timeWindow).then(
        (result) => {
          callback(null, result);
        },
        (err: unknown) => {
          const now = Date.now();
          if (now - lastWarnAt >= FAIL_OPEN_LOG_INTERVAL_MS) {
            lastWarnAt = now;
            log.warn({ err }, 'Rate limiter cannot reach Redis; letting requests through');
          }
          callback(err instanceof Error ? err : new Error(String(err)));
        }
      );
    }

    // No route sets its own `config.rateLimit`, so there are no children;
    // the class is part of every key instead.
    child(): FastifyRateLimitStore {
      return this;
    }
  };
}

/**
 * Register the limiter on `app`. Always registered, so every route is set
 * up behind it; `limits.enabled === false` makes it let everything through
 * without touching Redis.
 */
export async function registerRateLimit(
  app: FastifyInstance,
  limits: RateLimitConfig
): Promise<void> {
  if (!limits.enabled && process.env.NODE_ENV === 'production') {
    app.log.warn('RATE_LIMIT_ENABLED=false: the /v2 API is not rate limited');
  }

  await app.register(rateLimit, {
    global: true,
    hook: 'preHandler',
    store: redisStoreClass(app.log),
    // Fail open: a store error lets the request through (see the store).
    skipOnError: true,
    timeWindow: limits.windowSecs * 1000,
    keyGenerator: (request) => {
      if (!limits.enabled) return EXEMPT;
      const c = classifyRequest(request);
      return c ? `${c.cls}:${c.subject}` : EXEMPT;
    },
    allowList: (_request, key) => key === EXEMPT || classLimit(limits, classOfKey(key)) === 0,
    max: (_request, key) => classLimit(limits, classOfKey(key)),
    errorResponseBuilder: (request: FastifyRequest, context: errorResponseBuilderContext) => {
      const c = classifyRequest(request);
      const what = c ? CLASS_SUBJECT[c.cls] : 'requests';
      return new RateLimitExceededError(
        `You have exceeded the rate limit of ${String(context.max)} ${what} per ` +
          `${String(limits.windowSecs)} seconds. Retry in ${context.after}.`
      );
    },
  });
}
