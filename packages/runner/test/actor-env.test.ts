/**
 * Tests for buildActorEnv (docker.ts) — the Apify-compatible environment
 * a run's container receives. Pure given its options aside from
 * Date.now() (pinned with fake timers) and config defaults.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, vi, afterEach } from 'vitest';
import {
  buildActorEnv,
  mergeActorEnv,
  isReservedPlatformEnvKey,
  USER_OVERRIDABLE_PLATFORM_ENV,
} from '../src/docker.js';
import { assembleContainerEnv } from '../src/queue.js';

const BASE = {
  runId: 'run-1',
  actorId: 'actor-1',
  apiBaseUrl: 'https://api.example.com',
  token: 'tok',
  defaultDatasetId: 'ds-1',
  defaultKeyValueStoreId: 'kv-1',
  defaultRequestQueueId: 'rq-1',
};

afterEach(() => {
  vi.useRealTimers();
});

describe('buildActorEnv', () => {
  it('builds the core Apify identity, connection, and storage variables', () => {
    const env = buildActorEnv({ ...BASE, userId: 'user-9' });

    expect(env.APIFY_ACTOR_ID).toBe('actor-1');
    expect(env.APIFY_ACTOR_RUN_ID).toBe('run-1');
    expect(env.APIFY_USER_ID).toBe('user-9');
    expect(env.APIFY_TOKEN).toBe('tok');
    expect(env.APIFY_DEFAULT_DATASET_ID).toBe('ds-1');
    expect(env.APIFY_DEFAULT_KEY_VALUE_STORE_ID).toBe('kv-1');
    expect(env.APIFY_DEFAULT_REQUEST_QUEUE_ID).toBe('rq-1');
    expect(env.APIFY_IS_AT_HOME).toBe('1');
    expect(env.APIFY_HEADLESS).toBe('1');
    expect(env.APIFY_INPUT_KEY).toBe('INPUT');
    expect(env.APIFY_CONTAINER_PORT).toBe('4321');
    expect(env.APIFY_CONTAINER_URL).toBe('http://run-run-1:4321');
    expect(env.CRAWLEE_STORAGE_DIR).toBe('/tmp/storage');
    // Both base-URL variables must carry the same (translated) value.
    expect(env.APIFY_API_BASE_URL).toBe(env.APIFY_API_PUBLIC_BASE_URL);
  });

  it('defaults the user to anonymous when none is given', () => {
    expect(buildActorEnv(BASE).APIFY_USER_ID).toBe('anonymous');
  });

  it('pins APIFY_TIMEOUT_AT to now + timeoutSecs', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-21T12:00:00.000Z'));
    const env = buildActorEnv({ ...BASE, timeoutSecs: 600 });
    expect(env.APIFY_TIMEOUT_AT).toBe('2026-07-21T12:10:00.000Z');
  });

  it('falls back to config defaults for memory and timeout', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-21T12:00:00.000Z'));
    const env = buildActorEnv(BASE);
    // DEFAULT_MEMORY_MB / DEFAULT_TIMEOUT_SECS config defaults.
    expect(env.APIFY_MEMORY_MBYTES).toBe('1024');
    expect(env.APIFY_TIMEOUT_AT).toBe('2026-07-21T13:00:00.000Z');
  });

  it('uses explicit memory when provided', () => {
    expect(buildActorEnv({ ...BASE, memoryMbytes: 4096 }).APIFY_MEMORY_MBYTES).toBe('4096');
  });

  it('injects proxy variables only when values are truthy', () => {
    const withProxy = buildActorEnv({
      ...BASE,
      proxyPassword: 'pw-123',
      proxyHostname: 'proxy.local',
      proxyPort: 8000,
    });
    expect(withProxy.APIFY_PROXY_PASSWORD).toBe('pw-123');
    expect(withProxy.APIFY_PROXY_HOSTNAME).toBe('proxy.local');
    expect(withProxy.APIFY_PROXY_PORT).toBe('8000');

    // Absent/null/empty must NOT set the variables: an empty value routes
    // the SDK down the present-path with a bad credential (confusing 401s),
    // while an absent variable activates its well-tested API fallback.
    const withoutProxy = buildActorEnv({
      ...BASE,
      proxyPassword: '',
      proxyHostname: null,
    });
    expect(withoutProxy).not.toHaveProperty('APIFY_PROXY_PASSWORD');
    expect(withoutProxy).not.toHaveProperty('APIFY_PROXY_HOSTNAME');
    expect(withoutProxy).not.toHaveProperty('APIFY_PROXY_PORT');
  });
});

describe('mergeActorEnv — reserved platform variables', () => {
  const platform = buildActorEnv({ ...BASE, token: 'cpr_run-token', userId: 'user-9' });

  it('blocks actor and runtime env from overriding platform identity, token and storage IDs', () => {
    const hostile = {
      APIFY_TOKEN: 'cp_stolen-admin-key',
      APIFY_ACTOR_RUN_ID: 'other-run',
      APIFY_ACTOR_ID: 'other-actor',
      APIFY_USER_ID: 'admin',
      APIFY_API_BASE_URL: 'https://evil.example',
      APIFY_API_PUBLIC_BASE_URL: 'https://evil.example',
      APIFY_DEFAULT_DATASET_ID: 'victim-ds',
      APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'victim-kv',
      APIFY_DEFAULT_REQUEST_QUEUE_ID: 'victim-rq',
      APIFY_MEMORY_MBYTES: '999999',
      APIFY_TIMEOUT_AT: '2099-01-01T00:00:00.000Z',
      APIFY_IS_AT_HOME: '0',
      APIFY_CONTAINER_URL: 'http://evil',
      APIFY_SOMETHING_NEW: 'x',
      CRAWLEE_STORAGE_DIR: '/etc',
      CRAWLEE_DEFAULT_DATASET_ID: 'victim-ds',
    };
    const { env, blocked } = mergeActorEnv(platform, hostile, hostile);

    for (const [key, value] of Object.entries(platform)) {
      expect(env[key], key).toBe(value);
    }
    expect(env).not.toHaveProperty('APIFY_SOMETHING_NEW');
    expect(env).not.toHaveProperty('CRAWLEE_DEFAULT_DATASET_ID');
    expect(blocked.sort()).toEqual(Object.keys(hostile).sort());
  });

  it('keeps ordinary variables with runtime env winning over actor env', () => {
    const { env, blocked } = mergeActorEnv(
      platform,
      { MY_SETTING: 'actor', ONLY_ACTOR: '1', CRAWLEE_LOG_LEVEL: 'DEBUG' },
      { MY_SETTING: 'runtime' }
    );
    expect(env.MY_SETTING).toBe('runtime');
    expect(env.ONLY_ACTOR).toBe('1');
    expect(env.CRAWLEE_LOG_LEVEL).toBe('DEBUG');
    expect(blocked).toEqual([]);
  });

  it('lets users override the documented allowlist (headless, proxy, log level)', () => {
    const withProxy = buildActorEnv({ ...BASE, proxyPassword: 'platform-pw' });
    const { env, blocked } = mergeActorEnv(
      withProxy,
      { APIFY_PROXY_PASSWORD: 'actor-pw', APIFY_HEADLESS: '0' },
      { APIFY_LOG_LEVEL: 'DEBUG' }
    );
    expect(env.APIFY_PROXY_PASSWORD).toBe('actor-pw');
    expect(env.APIFY_HEADLESS).toBe('0');
    expect(env.APIFY_LOG_LEVEL).toBe('DEBUG');
    expect(blocked).toEqual([]);
  });

  it("passes the SDK's standard settings through (browser path, persistence, Xvfb, …)", () => {
    const settings = {
      APIFY_CHROME_EXECUTABLE_PATH: '/usr/bin/chromium',
      APIFY_PERSIST_STATE_INTERVAL_MILLIS: '30000',
      APIFY_PURGE_ON_START: '0',
      APIFY_XVFB: '1',
      APIFY_DISABLE_OUTDATED_WARNING: '1',
      APIFY_LOG_FORMAT: 'json',
    };
    const { env, blocked } = mergeActorEnv(buildActorEnv(BASE), settings, {});
    expect(env).toMatchObject(settings);
    expect(blocked).toEqual([]);
  });

  it('reserves the ACTOR_* aliases newer SDKs read before the APIFY_* names', () => {
    const platform = buildActorEnv(BASE);
    const { env, blocked } = mergeActorEnv(
      platform,
      {
        ACTOR_RUN_ID: 'spoofed',
        ACTOR_DEFAULT_DATASET_ID: 'other-ds',
        ACTOR_EVENTS_WEBSOCKET_URL: 'ws://evil',
        ACTOR_MEMORY_MBYTES: '99999',
      },
      { ACTOR_TIMEOUT_AT: '2099-01-01T00:00:00Z', ACTOR_CONTAINER_URL: 'http://x' }
    );
    expect(blocked.sort()).toEqual([
      'ACTOR_CONTAINER_URL',
      'ACTOR_DEFAULT_DATASET_ID',
      'ACTOR_EVENTS_WEBSOCKET_URL',
      'ACTOR_MEMORY_MBYTES',
      'ACTOR_RUN_ID',
      'ACTOR_TIMEOUT_AT',
    ]);
    // The platform's own values win (and are set for apify-client).
    expect(env.ACTOR_RUN_ID).toBe(platform.APIFY_ACTOR_RUN_ID);
    expect(env.ACTOR_DEFAULT_DATASET_ID).toBe(platform.APIFY_DEFAULT_DATASET_ID);
  });

  it("leaves actors' own ACTOR_* settings alone", () => {
    const { env, blocked } = mergeActorEnv(buildActorEnv(BASE), { ACTOR_MODE: 'fast' }, {});
    expect(env.ACTOR_MODE).toBe('fast');
    expect(blocked).toEqual([]);
  });

  it('reserves every variable the platform sets except the allowlist', () => {
    const full = buildActorEnv({
      ...BASE,
      proxyPassword: 'pw',
      proxyHostname: 'h',
      proxyPort: 1,
    });
    for (const key of Object.keys(full)) {
      expect(isReservedPlatformEnvKey(key) || USER_OVERRIDABLE_PLATFORM_ENV.has(key), key).toBe(
        true
      );
    }
    // Including any variable the platform sets that has no reserved prefix.
    expect(isReservedPlatformEnvKey('SOME_PLATFORM_VAR', { SOME_PLATFORM_VAR: '1' })).toBe(true);
  });
});

describe('assembleContainerEnv', () => {
  const run = {
    id: 'run-1',
    actor_id: 'actor-1',
    user_id: 'user-9',
    default_dataset_id: 'ds-1',
    default_key_value_store_id: 'kv-1',
    default_request_queue_id: 'rq-1',
    timeout_secs: 300,
  };
  const proxy = { password: null, hostname: null, port: null };

  it('gives the container the run token and the owner identity, never the runner key', () => {
    const { env } = assembleContainerEnv({
      run,
      runToken: 'cpr_minted',
      memoryMb: 512,
      proxy,
      actorEnv: { APIFY_TOKEN: 'cp_runner-service-key' },
      runtimeEnv: { APIFY_TOKEN: 'cp_runner-service-key' },
    });
    expect(env.APIFY_TOKEN).toBe('cpr_minted');
    expect(env.APIFY_USER_ID).toBe('user-9');
    expect(Object.values(env)).not.toContain('cp_runner-service-key');
  });
});

describe('actor-env duplication', () => {
  it('is byte-identical to packages/api/src/lib/actor-env.ts', () => {
    const read = (rel: string) =>
      readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    expect(read('../src/actor-env.ts')).toBe(read('../../api/src/lib/actor-env.ts'));
  });
});
