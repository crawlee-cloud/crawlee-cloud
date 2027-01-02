/**
 * Configuration with security-first defaults.
 *
 * SECURITY: In production, all sensitive values MUST be provided via environment variables.
 * Development defaults are only used when NODE_ENV !== 'production'.
 */
import cron from 'node-cron';

export interface Config {
  port: number;
  logLevel: string;
  nodeEnv: string;
  databaseUrl: string;
  redisUrl: string;
  s3Endpoint: string;
  s3AccessKey: string;
  s3SecretKey: string;
  s3Bucket: string;
  s3Region: string;
  s3ForcePathStyle: boolean;
  apiSecret: string;
  corsOrigins: string;
  adminEmail?: string;
  adminPassword?: string;

  // SECURITY: opt-in escape hatch for self-hosted operators on private
  // networks. Defaults to false (admin-only). When true, GET /metrics is
  // unauthenticated — only safe behind a private network / VPN. There is
  // intentionally no equivalent flag for /v2/scaler/status (runner IPs).
  metricsPublic: boolean;

  // PG pool ceiling. Default 8 fits DO Managed PG 1GB plan (22-conn ceiling)
  // with headroom for migrations and admin sessions. Bump on larger plans;
  // set high (50+) if a PgBouncer/pooler endpoint is in front of PG.
  dbPoolMax: number;

  // Items per S3 object on dataset push. Default 500. Lower if memory
  // pressure during downloads is a concern; raise (1000–2000) on Spaces/AWS
  // to further reduce PUT cost.
  datasetBatchSize: number;

  // Retention slice #3:
  retentionEnabled: boolean;
  retentionDays: number;
  retentionTombstoneDays: number;
  retentionBatchSize: number;
  retentionCron: string;

  // Scheduler tick interval. Drives the poll-based scheduler that
  // replaces the per-schedule cron.schedule() registrations. See
  // docs/superpowers/specs/2026-06-03-api-multi-replica-design.md §2.
  schedulerTickSecs: number;

  /** $/compute-unit for the "same run on Apify" estimate (1 CU = 1 GB × 1 h). */
  apifyCuPrice: number;

  // Actor image ownership (see src/lib/image-policy.ts). Both optional; the
  // runner reads the same two variables and must be configured identically.
  /** ALLOWED_IMAGE_PREFIXES: public base-image prefixes anyone may run. */
  allowedImagePrefixes: string;
  /** IMAGE_OWNER_PREFIX: per-user namespace template; must contain {username}. */
  imageOwnerPrefix: string;
  /** WEBHOOK_ALLOW_PRIVATE_CIDRS: opt-in private ranges webhooks may reach. */
  webhookAllowPrivateCidrs: string;
  /**
   * IMAGE_REGISTRY, as given to runners: identifies the runner's fallback
   * image `<IMAGE_REGISTRY>/actor-<name>` for actors without an image.
   */
  imageRegistry: string;

  /**
   * PUBLIC_API_URL: the API's public base URL (without `/v2`), used to build
   * the URLs the Apify API puts in responses (`recordPublicUrl`, and
   * `consoleUrl` when DASHBOARD_URL is unset). Unset: taken from each
   * request (its Host header and protocol), which is wrong behind a
   * TLS-terminating proxy, so set it in production.
   */
  publicApiUrl: string | undefined;
  /**
   * DASHBOARD_URL: the dashboard's public base URL, used for `consoleUrl`
   * (`<DASHBOARD_URL>/datasets/<id>` and so on). Unset: `consoleUrl` is the
   * resource's API URL instead.
   */
  dashboardUrl: string | undefined;

  /**
   * RUNNER_PROTOCOL_V2: host runner protocol v2 in this API (src/runner-v2/):
   * enrollment, the runners' WebSocket and dispatch of READY runs to v2
   * runners. Off by default; off, nothing of it is registered or started.
   */
  runnerProtocolV2: boolean;
  /**
   * RUNNER_V2_JOBSPEC_SIGNING_KEY: base64 of the 32-byte Ed25519 seed the
   * host signs job specs with (runners pin its public half at enrollment).
   * Required in production when v2 is on; elsewhere, generated at the first
   * start and kept in the database.
   */
  runnerV2JobSpecSigningKey: string | undefined;
  /**
   * RUNNER_V2_ACTOR_API_URL: the API base URL Actor containers on v2 runners
   * are given (APIFY_API_BASE_URL); falls back to PUBLIC_API_URL.
   */
  runnerV2ActorApiUrl: string | undefined;
  /** RUNNER_V2_WORKSPACE_ID: the workspace id runners enroll into (default `default`). */
  runnerV2WorkspaceId: string;
  /**
   * Registry hosts the API may reach over plain http when it resolves an
   * actor's image tag to a digest for a v2 runner (RUNNER_V2_INSECURE_REGISTRIES,
   * comma-separated `host[:port]`). Also the only hosts besides the one of
   * IMAGE_REGISTRY that may be on a private network.
   */
  runnerV2InsecureRegistries: string[];
  /** IMAGE_REGISTRY_USER / IMAGE_REGISTRY_TOKEN: sent only to the registry of IMAGE_REGISTRY. */
  imageRegistryUser: string;
  imageRegistryToken: string;
  /**
   * The platform tier of proxy resolution for v2 runs (APIFY_PROXY_PASSWORD,
   * APIFY_PROXY_HOSTNAME, APIFY_PROXY_PORT: the names the v1 runner reads).
   */
  apifyProxyPassword: string;
  apifyProxyHostname: string;
  apifyProxyPort: number;
}

const isDevelopment = process.env.NODE_ENV !== 'production';

/**
 * Get required environment variable with optional development default.
 * In production, throws if the variable is not set.
 */
function env(key: string, devDefault?: string): string {
  const value = process.env[key];
  if (value !== undefined) return value;

  // Only use defaults in development
  if (isDevelopment && devDefault !== undefined) return devDefault;

  throw new Error(`Missing required environment variable: ${key}`);
}

function envOptional(key: string): string | undefined {
  return process.env[key];
}

function envInt(key: string, defaultValue: number): number {
  const value = process.env[key];
  return value ? parseInt(value, 10) : defaultValue;
}

function envFloat(key: string, defaultValue: number): number {
  const value = process.env[key];
  if (value === undefined || value === '') return defaultValue;
  const n = parseFloat(value);
  if (!Number.isFinite(n) || n < 0) {
    throw new Error(`Invalid ${key}=${value} — must be a non-negative number`);
  }
  return n;
}

/**
 * Like envInt, but rejects values < min at startup with a clear message.
 * Use for config that would put the app into an unrecoverable state if
 * misconfigured — e.g. a negative DATASET_BATCH_SIZE makes the dataset
 * push loop step backward and never terminate (hangs the handler), and
 * a non-positive DB_POOL_MAX leaves pg-pool unable to allocate a single
 * connection (every query rejects).
 */
function envIntPositive(key: string, defaultValue: number, min = 1): number {
  const v = envInt(key, defaultValue);
  if (!Number.isFinite(v) || v < min) {
    throw new Error(
      `Invalid ${key}=${process.env[key] ?? '(unset)'} — must be an integer >= ${min}`
    );
  }
  return v;
}

function envBool(key: string, defaultValue: boolean): boolean {
  const value = process.env[key];
  if (value === undefined) return defaultValue;
  return value === 'true' || value === '1';
}

/**
 * An optional absolute http(s) URL, normalised without a trailing slash (and,
 * for PUBLIC_API_URL, without a trailing `/v2`, which users often include).
 * A malformed value stops startup rather than producing broken URLs in every
 * response.
 */
function envBaseUrl(key: string, opts: { stripV2?: boolean } = {}): string | undefined {
  const raw = process.env[key]?.trim();
  if (!raw) return undefined;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error(`Invalid ${key}=${raw} — must be an absolute http(s) URL`);
  }
  if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.search || url.hash) {
    throw new Error(`Invalid ${key}=${raw} — must be an http(s) URL without a query or fragment`);
  }
  // An empty `?` or `#` leaves search and hash empty but still serializes
  // (`https://host/?`), which would put the delimiter in front of every
  // path appended to the base. Clearing them drops the delimiter.
  url.search = '';
  url.hash = '';
  let base = url.toString().replace(/\/+$/, '');
  if (opts.stripV2) base = base.replace(/\/v2$/, '');
  return base;
}

function envCron(key: string, defaultValue: string): string {
  const v = process.env[key] ?? defaultValue;
  if (!cron.validate(v)) {
    throw new Error(`Invalid ${key}=${v} — must be a valid cron expression`);
  }
  return v;
}

export const config: Config = {
  port: envInt('PORT', 3000),
  logLevel: process.env.LOG_LEVEL ?? 'info',
  nodeEnv: env('NODE_ENV', 'development'),

  // Database - no default password in production
  databaseUrl: env('DATABASE_URL', 'postgresql://crawlee:devpassword@localhost:5432/crawlee_cloud'),

  // Redis
  redisUrl: env('REDIS_URL', 'redis://localhost:6379'),

  // S3/MinIO - no default credentials in production
  s3Endpoint: env('S3_ENDPOINT', 'http://localhost:9000'),
  s3AccessKey: env('S3_ACCESS_KEY', 'minioadmin'),
  s3SecretKey: env('S3_SECRET_KEY', 'minioadmin'),
  s3Bucket: env('S3_BUCKET', 'crawlee-cloud'),
  s3Region: env('S3_REGION', 'us-east-1'),
  s3ForcePathStyle: envBool('S3_FORCE_PATH_STYLE', true),

  // API Secret - MUST be set in production, min 32 chars recommended
  apiSecret: env('API_SECRET', 'dev-secret-do-not-use-in-production-32chars'),

  // CORS - MUST be configured in production (comma-separated origins)
  corsOrigins: env('CORS_ORIGINS', 'http://localhost:3000,http://localhost:3001'),

  // Admin user (optional)
  adminEmail: envOptional('ADMIN_EMAIL'),
  adminPassword: envOptional('ADMIN_PASSWORD'),

  metricsPublic: envBool('METRICS_PUBLIC', false),

  // Both must be >= 1: a non-positive DB_POOL_MAX leaves pg-pool unable
  // to allocate connections; a non-positive DATASET_BATCH_SIZE makes the
  // push loop step backward and never terminate.
  dbPoolMax: envIntPositive('DB_POOL_MAX', 8),
  datasetBatchSize: envIntPositive('DATASET_BATCH_SIZE', 500),

  retentionEnabled: envBool('RETENTION_ENABLED', true),
  retentionDays: envIntPositive('RETENTION_DAYS', 30),
  retentionTombstoneDays: envIntPositive('RETENTION_TOMBSTONE_DAYS', 365),
  retentionBatchSize: envIntPositive('RETENTION_BATCH_SIZE', 500),
  retentionCron: envCron('RETENTION_CRON', '0 3 * * *'),

  schedulerTickSecs: envIntPositive('SCHEDULER_TICK_SECS', 30),

  // Run cost analysis — Apify Starter-plan CU rate by default.
  apifyCuPrice: envFloat('APIFY_CU_PRICE', 0.2),

  allowedImagePrefixes: envOptional('ALLOWED_IMAGE_PREFIXES') ?? '',
  imageOwnerPrefix: envOptional('IMAGE_OWNER_PREFIX') ?? '',
  webhookAllowPrivateCidrs: envOptional('WEBHOOK_ALLOW_PRIVATE_CIDRS') ?? '',
  imageRegistry: envOptional('IMAGE_REGISTRY') ?? '',

  publicApiUrl: envBaseUrl('PUBLIC_API_URL', { stripV2: true }),
  dashboardUrl: envBaseUrl('DASHBOARD_URL'),

  runnerProtocolV2: envBool('RUNNER_PROTOCOL_V2', false),
  runnerV2JobSpecSigningKey: envOptional('RUNNER_V2_JOBSPEC_SIGNING_KEY') || undefined,
  runnerV2ActorApiUrl:
    envBaseUrl('RUNNER_V2_ACTOR_API_URL', { stripV2: true }) ??
    envBaseUrl('PUBLIC_API_URL', { stripV2: true }),
  runnerV2WorkspaceId: envOptional('RUNNER_V2_WORKSPACE_ID') || 'default',
  runnerV2InsecureRegistries: (envOptional('RUNNER_V2_INSECURE_REGISTRIES') ?? '')
    .split(',')
    .map((h) => h.trim().toLowerCase())
    .filter(Boolean),
  apifyProxyPassword: envOptional('APIFY_PROXY_PASSWORD') ?? '',
  apifyProxyHostname: envOptional('APIFY_PROXY_HOSTNAME') ?? '',
  apifyProxyPort: Number(envOptional('APIFY_PROXY_PORT') ?? 0) || 0,
  imageRegistryUser: envOptional('IMAGE_REGISTRY_USER') ?? '',
  imageRegistryToken: envOptional('IMAGE_REGISTRY_TOKEN') ?? '',
};
