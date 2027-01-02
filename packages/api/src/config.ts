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
   * AUTH_PASSWORD_LOGIN: whether `POST /v2/auth/login` (email + password)
   * is accepted. Default true; `false` leaves sign-in to OIDC (it then
   * answers 403) and requires OIDC to be configured.
   */
  passwordLogin: boolean;
  /** OIDC single sign-on (docs/auth.md); undefined when OIDC_ISSUER_URL is unset. */
  oidc: OidcConfig | undefined;
}

/** Client authentication at the OIDC token endpoint. */
export type OidcTokenAuthMethod = 'client_secret_basic' | 'client_secret_post' | 'none';

export interface OidcConfig {
  /** OIDC_ISSUER_URL, as the provider publishes it (discovery is `<issuer>/.well-known/openid-configuration`). */
  issuerUrl: string;
  /** OIDC_CLIENT_ID */
  clientId: string;
  /** OIDC_CLIENT_SECRET; unset for a public client (PKCE only). */
  clientSecret: string | undefined;
  /** OIDC_TOKEN_AUTH_METHOD; default client_secret_basic with a secret, none without. */
  tokenAuthMethod: OidcTokenAuthMethod;
  /** OIDC_REDIRECT_URL: the browser-facing URL of `GET /v2/auth/oidc/callback` on this API. */
  redirectUrl: string;
  /** OIDC_SCOPES, space-separated; always contains `openid`. */
  scopes: string;
  /** OIDC_GROUPS_CLAIM: claim holding the user's groups or roles (default `groups`; dotted path allowed). */
  groupsClaim: string;
  /** OIDC_ADMIN_GROUP: members are admins, everyone else a user (synced on every SSO login). */
  adminGroup: string | undefined;
  /** OIDC_USER_GROUP: when set, only members of it (or of OIDC_ADMIN_GROUP) may sign in. */
  userGroup: string | undefined;
  /** OIDC_ID_TOKEN_ALGS: accepted ID token signature algorithms (default RS256,ES256). */
  idTokenAlgs: string[];
  /** OIDC_DISPLAY_NAME: label of the dashboard button ("Sign in with <name>"), default `SSO`. */
  displayName: string;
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

/** Asymmetric JWS algorithms an ID token may be signed with (never `none` or HS*). */
export const OIDC_SUPPORTED_ID_TOKEN_ALGS: readonly string[] = [
  'RS256',
  'RS384',
  'RS512',
  'PS256',
  'PS384',
  'PS512',
  'ES256',
  'ES384',
  'ES512',
  'EdDSA',
  'Ed25519',
];

/** The path OIDC_REDIRECT_URL must end with: the API's callback route. */
export const OIDC_CALLBACK_PATH = '/v2/auth/oidc/callback';

/**
 * OIDC settings from the environment, or undefined when OIDC_ISSUER_URL is
 * unset. A value that cannot work (a missing client id, a redirect URL that
 * is not this API's callback, scopes without `openid`, an unsupported
 * algorithm) stops startup. Whether http URLs are acceptable is a security
 * question, checked in config-validator.ts.
 */
export function parseOidcEnv(e: NodeJS.ProcessEnv): OidcConfig | undefined {
  const get = (key: string): string | undefined => {
    const v = e[key]?.trim();
    return v ? v : undefined;
  };
  const issuerUrl = get('OIDC_ISSUER_URL');
  if (!issuerUrl) {
    const stray = ['OIDC_CLIENT_ID', 'OIDC_REDIRECT_URL'].filter((k) => get(k));
    if (stray.length > 0) {
      throw new Error(`${stray.join(' and ')} set without OIDC_ISSUER_URL`);
    }
    return undefined;
  }
  const absoluteUrl = (key: string, value: string): URL => {
    let url: URL;
    try {
      url = new URL(value);
    } catch {
      throw new Error(`Invalid ${key}=${value} — must be an absolute http(s) URL`);
    }
    if ((url.protocol !== 'http:' && url.protocol !== 'https:') || url.search || url.hash) {
      throw new Error(
        `Invalid ${key}=${value} — must be an http(s) URL without a query or fragment`
      );
    }
    return url;
  };
  absoluteUrl('OIDC_ISSUER_URL', issuerUrl);

  const clientId = get('OIDC_CLIENT_ID');
  if (!clientId) throw new Error('OIDC_CLIENT_ID is required when OIDC_ISSUER_URL is set');

  const redirectRaw = get('OIDC_REDIRECT_URL');
  if (!redirectRaw) throw new Error('OIDC_REDIRECT_URL is required when OIDC_ISSUER_URL is set');
  const redirectUrl = absoluteUrl('OIDC_REDIRECT_URL', redirectRaw);
  if (!redirectUrl.pathname.endsWith(OIDC_CALLBACK_PATH)) {
    throw new Error(
      `Invalid OIDC_REDIRECT_URL=${redirectRaw} — must be this API's callback URL, ending in ${OIDC_CALLBACK_PATH}`
    );
  }

  const clientSecret = get('OIDC_CLIENT_SECRET');
  const method = get('OIDC_TOKEN_AUTH_METHOD');
  let tokenAuthMethod: OidcTokenAuthMethod;
  if (method === undefined) {
    tokenAuthMethod = clientSecret ? 'client_secret_basic' : 'none';
  } else if (
    method === 'client_secret_basic' ||
    method === 'client_secret_post' ||
    method === 'none'
  ) {
    tokenAuthMethod = method;
  } else {
    throw new Error(
      `Invalid OIDC_TOKEN_AUTH_METHOD=${method} — must be client_secret_basic, client_secret_post or none`
    );
  }
  if (tokenAuthMethod !== 'none' && !clientSecret) {
    throw new Error(`OIDC_TOKEN_AUTH_METHOD=${tokenAuthMethod} needs OIDC_CLIENT_SECRET`);
  }
  if (tokenAuthMethod === 'none' && clientSecret) {
    throw new Error('OIDC_CLIENT_SECRET is set but OIDC_TOKEN_AUTH_METHOD=none would not send it');
  }

  const scopeList = (get('OIDC_SCOPES') ?? 'openid email profile').split(/\s+/);
  if (!scopeList.includes('openid')) {
    throw new Error(`Invalid OIDC_SCOPES=${get('OIDC_SCOPES')} — must include openid`);
  }

  const idTokenAlgs = (get('OIDC_ID_TOKEN_ALGS') ?? 'RS256,ES256')
    .split(',')
    .map((a) => a.trim())
    .filter(Boolean);
  const unsupported = idTokenAlgs.filter((a) => !OIDC_SUPPORTED_ID_TOKEN_ALGS.includes(a));
  if (idTokenAlgs.length === 0 || unsupported.length > 0) {
    throw new Error(
      `Invalid OIDC_ID_TOKEN_ALGS=${get('OIDC_ID_TOKEN_ALGS')} — must list one or more of ${OIDC_SUPPORTED_ID_TOKEN_ALGS.join(', ')}`
    );
  }

  return {
    issuerUrl,
    clientId,
    clientSecret,
    tokenAuthMethod,
    redirectUrl: redirectUrl.toString(),
    scopes: scopeList.join(' '),
    groupsClaim: get('OIDC_GROUPS_CLAIM') ?? 'groups',
    adminGroup: get('OIDC_ADMIN_GROUP'),
    userGroup: get('OIDC_USER_GROUP'),
    idTokenAlgs,
    displayName: get('OIDC_DISPLAY_NAME') ?? 'SSO',
  };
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

  passwordLogin: envBool('AUTH_PASSWORD_LOGIN', true),
  oidc: parseOidcEnv(process.env),
};
