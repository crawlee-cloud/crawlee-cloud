/**
 * Integration test setup — builds a real Fastify app connected to
 * PostgreSQL, Redis, and MinIO from environment variables.
 *
 * Usage in test files:
 *   import { createTestApp, runMigrations, createTestUser } from './setup.js';
 */
import Fastify, { type FastifyInstance } from 'fastify';
import { MAX_PARAM_LENGTH } from '../../src/lib/resolve-actor.js';
import type { RateLimitConfig } from '../../src/config.js';
import { S3Client, CreateBucketCommand, HeadBucketCommand } from '@aws-sdk/client-s3';

export const TEST_CONFIG = {
  databaseUrl: process.env.DATABASE_URL || 'postgresql://test:test@localhost:5432/crawlee_test',
  redisUrl: process.env.REDIS_URL || 'redis://localhost:6379',
  s3Endpoint: process.env.S3_ENDPOINT || 'http://localhost:9000',
  s3AccessKey: process.env.S3_ACCESS_KEY || 'minioadmin',
  s3SecretKey: process.env.S3_SECRET_KEY || 'minioadmin',
  s3Bucket: process.env.S3_BUCKET || 'crawlee-test',
  s3Region: process.env.S3_REGION || 'us-east-1',
  apiSecret: process.env.API_SECRET || 'integration-test-secret-at-least-32-characters',
};

export interface TestAppOptions {
  /**
   * Rate-limit overrides on top of the environment's config.rateLimit,
   * which is off under NODE_ENV=test so suites that send many requests as
   * one user or log in repeatedly are not throttled. Rate-limit tests pass
   * `{ enabled: true, ... }`.
   */
  rateLimit?: Partial<RateLimitConfig>;
  /** Fastify `trustProxy`; defaults to config.trustProxy, like production. */
  trustProxy?: boolean | string;
  /**
   * Connect the database, S3 and Redis clients (default true). Pass false
   * for a further app in a file that already built one, so each app does
   * not open its own pool and Redis connection.
   */
  init?: boolean;
}

/**
 * Build a Fastify instance with all routes registered,
 * backed by real database/redis/s3.
 */
export async function createTestApp(options: TestAppOptions = {}): Promise<FastifyInstance> {
  // Set env vars that the app's config.ts reads
  process.env.DATABASE_URL = TEST_CONFIG.databaseUrl;
  process.env.REDIS_URL = TEST_CONFIG.redisUrl;
  process.env.S3_ENDPOINT = TEST_CONFIG.s3Endpoint;
  process.env.S3_ACCESS_KEY = TEST_CONFIG.s3AccessKey;
  process.env.S3_SECRET_KEY = TEST_CONFIG.s3SecretKey;
  process.env.S3_BUCKET = TEST_CONFIG.s3Bucket;
  process.env.S3_REGION = TEST_CONFIG.s3Region;
  process.env.S3_FORCE_PATH_STYLE = 'true';
  process.env.API_SECRET = TEST_CONFIG.apiSecret;
  process.env.CORS_ORIGINS = 'http://localhost:3000';
  process.env.NODE_ENV = 'test';

  // Dynamic imports so env vars are read fresh
  const { initDatabase } = await import('../../src/db/index.js');
  const { initS3 } = await import('../../src/storage/s3.js');
  const { initRedis } = await import('../../src/storage/redis.js');
  const { authRoutes } = await import('../../src/routes/auth.js');
  const { registerV2Routes } = await import('../../src/routes/index.js');
  const { API_BODY_LIMIT, configureHttp } = await import('../../src/http-setup.js');
  const { config } = await import('../../src/config.js');

  if (options.init !== false) {
    await initDatabase();
    await initS3();
    await initRedis();
  }

  // Mirror production's maxParamLength and trustProxy (src/index.ts) so
  // long `username~name` actor IDs route, and client IPs resolve, the same
  // way in tests.
  const app = Fastify({
    logger: false,
    bodyLimit: API_BODY_LIMIT,
    maxParamLength: MAX_PARAM_LENGTH,
    trustProxy: options.trustProxy ?? config.trustProxy,
  });

  // Same plugins, parsers, rate limiter and error handler as production
  // (src/index.ts).
  await configureHttp(app, { rateLimit: { ...config.rateLimit, ...options.rateLimit } });

  await authRoutes(app);
  await registerV2Routes(app);

  await app.ready();
  return app;
}

/**
 * Run database migrations.
 */
export async function runMigrations(): Promise<void> {
  const { migrate } = await import('../../src/db/migrate.js');
  await migrate();
}

/**
 * Unique, slug-shaped username for a test user: `test-<user id>`, with
 * the nanoid lowercased and its `_`/`-` mapped to `0` so it matches the
 * users.username pattern.
 */
export function testUsername(userId: string): string {
  return `test-${userId.toLowerCase().replace(/[^a-z0-9]/g, '0')}`;
}

/**
 * Create a test user and return a valid JWT token.
 */
export async function createTestUser(
  email = 'test@integration.local',
  password = 'testpassword123',
  username?: string
): Promise<{ userId: string; token: string }> {
  const { hashPassword, createToken } = await import('../../src/auth/index.js');
  const { pool } = await import('../../src/db/index.js');
  const { nanoid } = await import('nanoid');

  const userId = nanoid();
  const passwordHash = await hashPassword(password);

  await pool.query(
    `INSERT INTO users (id, email, username, password_hash, role) VALUES ($1, $2, $3, $4, 'user')
     ON CONFLICT (email) DO UPDATE SET password_hash = $4 RETURNING id`,
    [userId, email, username ?? testUsername(userId), passwordHash]
  );

  const token = createToken({ userId, email, role: 'user' });
  return { userId, token };
}

/**
 * Delete all rows from test tables (order matters for foreign keys).
 */
export async function cleanDatabase(): Promise<void> {
  const { pool } = await import('../../src/db/index.js');
  // Order matters: child rows before parents.
  // actors.current_version_id references actor_versions without a cascade,
  // so it's cleared before actor_versions is emptied.
  // runs references actors/datasets/key_value_stores/request_queues with default RESTRICT,
  // so those parents must be deleted AFTER runs, not before.
  await pool.query(`
    DELETE FROM webhook_deliveries;
    DELETE FROM schedules;
    DELETE FROM webhooks;
    DELETE FROM runs;
    DELETE FROM actor_builds;
    UPDATE actors SET current_version_id = NULL WHERE current_version_id IS NOT NULL;
    DELETE FROM actor_versions;
    DELETE FROM requests;
    DELETE FROM request_queues;
    DELETE FROM key_value_stores;
    DELETE FROM datasets;
    DELETE FROM actors;
    DELETE FROM api_keys;
    DELETE FROM users;
  `);
}

/**
 * Ensure the S3 test bucket exists.
 */
export async function ensureS3Bucket(): Promise<void> {
  const s3 = new S3Client({
    endpoint: TEST_CONFIG.s3Endpoint,
    region: TEST_CONFIG.s3Region,
    credentials: {
      accessKeyId: TEST_CONFIG.s3AccessKey,
      secretAccessKey: TEST_CONFIG.s3SecretKey,
    },
    forcePathStyle: true,
  });

  try {
    await s3.send(new HeadBucketCommand({ Bucket: TEST_CONFIG.s3Bucket }));
  } catch {
    await s3.send(new CreateBucketCommand({ Bucket: TEST_CONFIG.s3Bucket }));
  }
}
