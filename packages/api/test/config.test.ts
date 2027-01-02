/**
 * Config validation tests. Each test isolates env state then dynamically
 * imports config.ts so the validators run on the test's env values.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const ORIGINAL_ENV = { ...process.env };

beforeEach(() => {
  // Reset to a clean baseline for each test.
  process.env = { ...ORIGINAL_ENV };
  // Clear all retention vars so defaults apply unless the test sets them.
  delete process.env.RETENTION_ENABLED;
  delete process.env.RETENTION_DAYS;
  delete process.env.RETENTION_TOMBSTONE_DAYS;
  delete process.env.RETENTION_BATCH_SIZE;
  delete process.env.RETENTION_CRON;
  vi.resetModules();
});

afterEach(() => {
  process.env = ORIGINAL_ENV;
});

describe('config — retention defaults', () => {
  it('applies defaults when env vars are unset', async () => {
    const { config } = await import('../src/config.js');
    expect(config.retentionEnabled).toBe(true);
    expect(config.retentionDays).toBe(30);
    expect(config.retentionTombstoneDays).toBe(365);
    expect(config.retentionBatchSize).toBe(500);
    expect(config.retentionCron).toBe('0 3 * * *');
  });

  it('reads env-supplied values when set', async () => {
    process.env.RETENTION_ENABLED = 'false';
    process.env.RETENTION_DAYS = '7';
    process.env.RETENTION_TOMBSTONE_DAYS = '90';
    process.env.RETENTION_BATCH_SIZE = '1000';
    process.env.RETENTION_CRON = '0 */6 * * *';
    const { config } = await import('../src/config.js');
    expect(config.retentionEnabled).toBe(false);
    expect(config.retentionDays).toBe(7);
    expect(config.retentionTombstoneDays).toBe(90);
    expect(config.retentionBatchSize).toBe(1000);
    expect(config.retentionCron).toBe('0 */6 * * *');
  });
});

describe('config-validator — PROXY_ENCRYPTION_KEY', () => {
  async function runValidator() {
    const { validateSecurityConfig } = await import('../src/config-validator.js');
    return validateSecurityConfig();
  }

  // In production mode, config.ts disables dev defaults — every required env
  // var must be set or it throws during import. Set the minimum here so the
  // validator can actually run.
  function setProductionEnv() {
    process.env.NODE_ENV = 'production';
    process.env.DATABASE_URL = 'postgresql://u:p@localhost:5432/test';
    process.env.REDIS_URL = 'redis://localhost:6379';
    process.env.S3_ENDPOINT = 'http://localhost:9000';
    process.env.S3_ACCESS_KEY = 'k';
    process.env.S3_SECRET_KEY = 's';
    process.env.S3_BUCKET = 'b';
    process.env.S3_REGION = 'us-east-1';
    process.env.API_SECRET = 'x'.repeat(64);
    process.env.CORS_ORIGINS = 'https://example.com';
  }

  it('errors in production when PROXY_ENCRYPTION_KEY is absent', async () => {
    setProductionEnv();
    delete process.env.PROXY_ENCRYPTION_KEY;
    const result = await runValidator();
    expect(result.errors.some((e) => e.includes('PROXY_ENCRYPTION_KEY must be set'))).toBe(true);
  });

  it('warns in development when PROXY_ENCRYPTION_KEY is absent', async () => {
    process.env.NODE_ENV = 'development';
    delete process.env.PROXY_ENCRYPTION_KEY;
    const result = await runValidator();
    expect(result.errors.some((e) => e.includes('PROXY_ENCRYPTION_KEY'))).toBe(false);
  });

  it('errors when PROXY_ENCRYPTION_KEY has wrong length', async () => {
    process.env.NODE_ENV = 'development';
    process.env.PROXY_ENCRYPTION_KEY = 'tooshort';
    const result = await runValidator();
    const msg = [...result.errors, ...result.warnings].find((m) =>
      m.includes('PROXY_ENCRYPTION_KEY must be exactly 64 hex')
    );
    expect(msg).toBeDefined();
  });

  it('errors when PROXY_ENCRYPTION_KEY is 64 chars but not hex', async () => {
    // 64-char garbage would otherwise pass a naive length check and silently
    // truncate at Buffer.from(s, 'hex'). The hex regex must reject it.
    process.env.NODE_ENV = 'development';
    process.env.PROXY_ENCRYPTION_KEY = 'z'.repeat(64);
    const result = await runValidator();
    const msg = [...result.errors, ...result.warnings].find((m) =>
      m.includes('PROXY_ENCRYPTION_KEY must be exactly 64 hex')
    );
    expect(msg).toBeDefined();
  });

  it('passes when PROXY_ENCRYPTION_KEY is 64 hex chars in production', async () => {
    setProductionEnv();
    process.env.PROXY_ENCRYPTION_KEY = 'a'.repeat(64);
    const result = await runValidator();
    const proxyMsg = [...result.errors, ...result.warnings].find((m) =>
      m.includes('PROXY_ENCRYPTION_KEY')
    );
    expect(proxyMsg).toBeUndefined();
  });
});

describe('config — retention validation', () => {
  it('rejects RETENTION_DAYS=0', async () => {
    process.env.RETENTION_DAYS = '0';
    await expect(import('../src/config.js')).rejects.toThrow(/RETENTION_DAYS/);
  });

  it('rejects negative RETENTION_BATCH_SIZE', async () => {
    process.env.RETENTION_BATCH_SIZE = '-5';
    await expect(import('../src/config.js')).rejects.toThrow(/RETENTION_BATCH_SIZE/);
  });

  it('rejects invalid RETENTION_CRON expression', async () => {
    process.env.RETENTION_CRON = 'not a cron expression';
    await expect(import('../src/config.js')).rejects.toThrow(/RETENTION_CRON/);
  });

  it('accepts valid five-field RETENTION_CRON', async () => {
    process.env.RETENTION_CRON = '*/15 * * * *';
    const { config } = await import('../src/config.js');
    expect(config.retentionCron).toBe('*/15 * * * *');
  });
});

describe('config — run cost analysis', () => {
  it('defaults APIFY_CU_PRICE to the Apify Starter rate of $0.20', async () => {
    delete process.env.APIFY_CU_PRICE;
    const { config } = await import('../src/config.js');
    expect(config.apifyCuPrice).toBe(0.2);
  });

  it('reads APIFY_CU_PRICE when set', async () => {
    process.env.APIFY_CU_PRICE = '0.16';
    const { config } = await import('../src/config.js');
    expect(config.apifyCuPrice).toBe(0.16);
  });
});

describe('config — PUBLIC_API_URL / DASHBOARD_URL', () => {
  it('normalises a trailing slash and a trailing /v2', async () => {
    process.env.PUBLIC_API_URL = 'https://api.example.com/v2/';
    process.env.DASHBOARD_URL = 'https://dash.example.com/';
    const { config } = await import('../src/config.js');
    expect(config.publicApiUrl).toBe('https://api.example.com');
    expect(config.dashboardUrl).toBe('https://dash.example.com');
  });

  it('drops an empty query or fragment delimiter', async () => {
    process.env.PUBLIC_API_URL = 'https://api.example.com/?';
    process.env.DASHBOARD_URL = 'https://dash.example.com/#';
    const { config } = await import('../src/config.js');
    expect(config.publicApiUrl).toBe('https://api.example.com');
    expect(config.dashboardUrl).toBe('https://dash.example.com');
  });

  it('drops empty delimiters before stripping /v2', async () => {
    process.env.PUBLIC_API_URL = 'https://api.example.com/v2?#';
    const { config } = await import('../src/config.js');
    expect(config.publicApiUrl).toBe('https://api.example.com');
  });

  it('rejects a non-empty query or fragment', async () => {
    process.env.PUBLIC_API_URL = 'https://api.example.com/?a=1';
    await expect(import('../src/config.js')).rejects.toThrow(/PUBLIC_API_URL/);
    vi.resetModules();
    delete process.env.PUBLIC_API_URL;
    process.env.DASHBOARD_URL = 'https://dash.example.com/#x';
    await expect(import('../src/config.js')).rejects.toThrow(/DASHBOARD_URL/);
  });
});

describe('config — rate limiting and TRUST_PROXY', () => {
  const RATE_LIMIT_VARS = [
    'RATE_LIMIT_ENABLED',
    'RATE_LIMIT_WINDOW_SECS',
    'RATE_LIMIT_LOGIN_MAX',
    'RATE_LIMIT_ANONYMOUS_MAX',
    'RATE_LIMIT_USER_MAX',
    'RATE_LIMIT_STORAGE_MAX',
    'RATE_LIMIT_RUN_MAX',
    'TRUST_PROXY',
  ];
  beforeEach(() => {
    for (const v of RATE_LIMIT_VARS) delete process.env[v];
  });

  it('is on with the documented defaults outside NODE_ENV=test', async () => {
    process.env.NODE_ENV = 'development';
    const { config } = await import('../src/config.js');
    expect(config.rateLimit).toEqual({
      enabled: true,
      windowSecs: 60,
      loginMax: 10,
      anonymousMax: 60,
      userMax: 1200,
      storageMax: 30000,
      runMax: 60000,
    });
    expect(config.trustProxy).toBe(false);
  });

  it('is off by default under NODE_ENV=test, and RATE_LIMIT_ENABLED wins', async () => {
    process.env.NODE_ENV = 'test';
    expect((await import('../src/config.js')).config.rateLimit.enabled).toBe(false);
    vi.resetModules();
    process.env.RATE_LIMIT_ENABLED = 'true';
    expect((await import('../src/config.js')).config.rateLimit.enabled).toBe(true);
  });

  it('reads per-class limits, accepts 0 (class off), rejects negatives', async () => {
    process.env.RATE_LIMIT_LOGIN_MAX = '3';
    process.env.RATE_LIMIT_RUN_MAX = '0';
    process.env.RATE_LIMIT_WINDOW_SECS = '10';
    const { config } = await import('../src/config.js');
    expect(config.rateLimit).toMatchObject({ loginMax: 3, runMax: 0, windowSecs: 10 });
    vi.resetModules();
    process.env.RATE_LIMIT_USER_MAX = '-1';
    await expect(import('../src/config.js')).rejects.toThrow(/RATE_LIMIT_USER_MAX/);
    vi.resetModules();
    delete process.env.RATE_LIMIT_USER_MAX;
    process.env.RATE_LIMIT_WINDOW_SECS = '0';
    await expect(import('../src/config.js')).rejects.toThrow(/RATE_LIMIT_WINDOW_SECS/);
  });

  it('parses TRUST_PROXY and refuses a hop count', async () => {
    const trustProxy = async (value: string) => {
      vi.resetModules();
      process.env.TRUST_PROXY = value;
      return (await import('../src/config.js')).config.trustProxy;
    };
    expect(await trustProxy('')).toBe(false);
    expect(await trustProxy('false')).toBe(false);
    expect(await trustProxy('true')).toBe(true);
    expect(await trustProxy(' loopback, 10.0.0.0/8 ')).toBe('loopback, 10.0.0.0/8');
    await expect(trustProxy('1')).rejects.toThrow(/TRUST_PROXY=1 — hop counts are not supported/);
  });
});
