/**
 * The environment of an Actor container: the platform variables a run gets
 * (identity, per-run token, API URL, storage IDs, limits) and the merge rule
 * that keeps actor and runtime env from replacing them.
 *
 * KEEP-IN-SYNC: BYTE-IDENTICAL copy in packages/api/src/lib/actor-env.ts
 * (the API builds the same environment for runner protocol v2 job specs).
 * A test in each package fails when the copies differ. Pure: no config, no
 * clock except the `now` a caller may pass, no I/O.
 */

/**
 * APIFY_* variables that actor env (actor.json / default run options) and
 * runtime env (`crc call -e`, run-start `envVars`) may set. They only tune
 * the SDK's own behaviour; every other APIFY_* variable is identity,
 * credentials, URLs or limits and stays the platform's.
 * - APIFY_HEADLESS: documented as a user knob (docs/runner.md).
 * - APIFY_PROXY_*: per-actor proxy credentials predate the three-tier
 *   proxy resolution and are still set this way.
 * - The rest are the SDK's standard settings (@apify/consts APIFY_ENV_VARS)
 *   that Apify lets actor authors set: browser path, logging, state
 *   persistence, Xvfb, purge, input-secret decryption, warnings.
 */
export const USER_OVERRIDABLE_PLATFORM_ENV: ReadonlySet<string> = new Set([
  'APIFY_HEADLESS',
  'APIFY_LOG_LEVEL',
  'APIFY_LOG_FORMAT',
  'APIFY_PROXY_PASSWORD',
  'APIFY_PROXY_HOSTNAME',
  'APIFY_PROXY_PORT',
  'APIFY_CHROME_EXECUTABLE_PATH',
  'APIFY_XVFB',
  'APIFY_PERSIST_STATE_INTERVAL_MILLIS',
  'APIFY_SYSTEM_INFO_INTERVAL_MILLIS',
  'APIFY_PURGE_ON_START',
  'APIFY_LOCAL_STORAGE_DIR',
  'APIFY_DISABLE_OUTDATED_WARNING',
  'APIFY_SDK_LATEST_VERSION',
  'APIFY_INPUT_SECRETS_PRIVATE_KEY_FILE',
  'APIFY_INPUT_SECRETS_PRIVATE_KEY_PASSPHRASE',
  'APIFY_METAMORPH_AFTER_SLEEP_MILLIS',
]);

/**
 * Aliases of values the platform controls that it doesn't set itself.
 * Newer SDKs read ACTOR_* before the APIFY_* names (@apify/consts
 * ACTOR_ENV_VARS), so these would silently replace the run ID, storages,
 * limits or URLs. ACTOR_* isn't denied by prefix: it's a common prefix for
 * actors' own settings. Other CRAWLEE_* variables are crawler tuning.
 */
const RESERVED_ALIAS_ENV: ReadonlySet<string> = new Set([
  'CRAWLEE_STORAGE_DIR',
  'CRAWLEE_DEFAULT_DATASET_ID',
  'CRAWLEE_DEFAULT_KEY_VALUE_STORE_ID',
  'CRAWLEE_DEFAULT_REQUEST_QUEUE_ID',
  'CRAWLEE_MEMORY_MBYTES',
  'ACTOR_ID',
  'ACTOR_RUN_ID',
  'ACTOR_TASK_ID',
  'ACTOR_BUILD_ID',
  'ACTOR_BUILD_NUMBER',
  'ACTOR_BUILD_TAGS',
  'ACTOR_FULL_NAME',
  'ACTOR_DEFAULT_DATASET_ID',
  'ACTOR_DEFAULT_KEY_VALUE_STORE_ID',
  'ACTOR_DEFAULT_REQUEST_QUEUE_ID',
  'ACTOR_STORAGES_JSON',
  'ACTOR_INPUT_KEY',
  'ACTOR_MEMORY_MBYTES',
  'ACTOR_TIMEOUT_AT',
  'ACTOR_STARTED_AT',
  'ACTOR_EVENTS_WEBSOCKET_URL',
  'ACTOR_WEB_SERVER_PORT',
  'ACTOR_WEB_SERVER_URL',
  'ACTOR_STANDBY_PORT',
  'ACTOR_STANDBY_URL',
  'ACTOR_MAX_PAID_DATASET_ITEMS',
  'ACTOR_MAX_TOTAL_CHARGE_USD',
  'ACTOR_PERMISSION_LEVEL',
  'ACTOR_MCP_CONNECTOR_BASE_URL',
]);

/**
 * The ACTOR_* twin of a platform APIFY_* variable: APIFY_ACTOR_RUN_ID →
 * ACTOR_RUN_ID, APIFY_DEFAULT_DATASET_ID → ACTOR_DEFAULT_DATASET_ID.
 */
function actorTwin(key: string): string | null {
  if (key.startsWith('APIFY_ACTOR_')) return key.slice('APIFY_'.length);
  if (key.startsWith('APIFY_')) return `ACTOR_${key.slice('APIFY_'.length)}`;
  return null;
}

/**
 * Whether a variable is reserved for the platform: every APIFY_* variable
 * except USER_OVERRIDABLE_PLATFORM_ENV (deny-by-prefix, so new platform
 * variables are protected by default), the aliases above, and — given the
 * platform env of a run — every variable the platform sets plus its
 * ACTOR_* twin.
 */
export function isReservedPlatformEnvKey(
  key: string,
  platformEnv: Record<string, string> = {}
): boolean {
  if (USER_OVERRIDABLE_PLATFORM_ENV.has(key)) return false;
  if (key.startsWith('APIFY_') || RESERVED_ALIAS_ENV.has(key)) return true;
  for (const platformKey of Object.keys(platformEnv)) {
    if (USER_OVERRIDABLE_PLATFORM_ENV.has(platformKey)) continue;
    if (platformKey === key || actorTwin(platformKey) === key) return true;
  }
  return false;
}

/**
 * Merge a run's environment: platform < actor env < runtime env, with
 * reserved platform variables dropped from the user-supplied layers so
 * they can't replace the run token, run/storage IDs, API URL or limits.
 * Returns the dropped keys so the caller can tell the user why.
 */
export function mergeActorEnv(
  platformEnv: Record<string, string>,
  actorEnv: Record<string, string>,
  runtimeEnv: Record<string, string>
): { env: Record<string, string>; blocked: string[] } {
  const blocked = new Set<string>();
  const userEnv: Record<string, string> = {};
  for (const layer of [actorEnv, runtimeEnv]) {
    for (const [key, value] of Object.entries(layer)) {
      if (isReservedPlatformEnvKey(key, platformEnv)) {
        blocked.add(key);
      } else {
        userEnv[key] = value;
      }
    }
  }
  return { env: { ...platformEnv, ...userEnv }, blocked: [...blocked] };
}

/**
 * The platform variables of a run, Apify-compatible. Pure: every value comes
 * from `options` (the v1 runner's buildActorEnv fills in its config defaults
 * and rewrites localhost on macOS first).
 */
export function buildPlatformEnv(options: {
  runId: string;
  actorId: string;
  userId?: string;
  /** The API base URL as the container must use it (no trailing slash). */
  apiBaseUrl: string;
  token: string;
  defaultDatasetId: string;
  defaultKeyValueStoreId: string;
  defaultRequestQueueId: string;
  memoryMbytes: number;
  timeoutSecs: number;
  proxyPassword?: string | null;
  proxyHostname?: string | null;
  proxyPort?: number | null;
  /** Start of the timeout (ms). Default: now. */
  now?: number;
}): Record<string, string> {
  const {
    runId,
    actorId,
    userId,
    apiBaseUrl,
    token,
    defaultDatasetId,
    defaultKeyValueStoreId,
    defaultRequestQueueId,
    memoryMbytes,
    timeoutSecs,
  } = options;

  const timeoutAt = new Date((options.now ?? Date.now()) + timeoutSecs * 1000).toISOString();

  const env: Record<string, string> = {
    // Identity
    APIFY_ACTOR_ID: actorId,
    APIFY_ACTOR_RUN_ID: runId,
    APIFY_USER_ID: userId ?? 'anonymous',

    // API connection
    APIFY_API_BASE_URL: apiBaseUrl,
    APIFY_TOKEN: token,
    APIFY_API_PUBLIC_BASE_URL: apiBaseUrl,

    // Storage IDs
    APIFY_DEFAULT_DATASET_ID: defaultDatasetId,
    APIFY_DEFAULT_KEY_VALUE_STORE_ID: defaultKeyValueStoreId,
    APIFY_DEFAULT_REQUEST_QUEUE_ID: defaultRequestQueueId,

    // Runtime flags
    APIFY_IS_AT_HOME: '1',
    APIFY_HEADLESS: '1',
    APIFY_MEMORY_MBYTES: String(memoryMbytes),
    APIFY_TIMEOUT_AT: timeoutAt,

    // Input key
    APIFY_INPUT_KEY: 'INPUT',

    // Container info
    APIFY_CONTAINER_PORT: '4321',
    APIFY_CONTAINER_URL: `http://run-${runId}:4321`,

    // Also set CRAWLEE_ variants for newer crawlers
    CRAWLEE_STORAGE_DIR: '/tmp/storage',

    // The ACTOR_* names newer SDKs and apify-client read (@apify/consts
    // ACTOR_ENV_VARS). apify-client's setStatusMessage() — and so
    // Actor.setStatusMessage() — reads only ACTOR_RUN_ID and was a no-op
    // without it.
    ACTOR_ID: actorId,
    ACTOR_RUN_ID: runId,
    ACTOR_DEFAULT_DATASET_ID: defaultDatasetId,
    ACTOR_DEFAULT_KEY_VALUE_STORE_ID: defaultKeyValueStoreId,
    ACTOR_DEFAULT_REQUEST_QUEUE_ID: defaultRequestQueueId,
    ACTOR_INPUT_KEY: 'INPUT',
    ACTOR_MEMORY_MBYTES: String(memoryMbytes),
    ACTOR_TIMEOUT_AT: timeoutAt,
    ACTOR_WEB_SERVER_PORT: '4321',
    ACTOR_WEB_SERVER_URL: `http://run-${runId}:4321`,
  };

  // Apify proxy env injection — only when non-null. An empty env var
  // routes the SDK through the present-path with a bad value (confusing
  // 401s); absent var activates the well-tested API fallback to
  // /v2/users/me. See the runner's proxy-resolver.ts for resolution semantics.
  if (options.proxyPassword) env.APIFY_PROXY_PASSWORD = options.proxyPassword;
  if (options.proxyHostname) env.APIFY_PROXY_HOSTNAME = options.proxyHostname;
  if (options.proxyPort) env.APIFY_PROXY_PORT = String(options.proxyPort);

  return env;
}
