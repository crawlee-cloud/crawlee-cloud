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

describe('config — OIDC (parseOidcEnv)', () => {
  const base = {
    OIDC_ISSUER_URL: 'https://idm.example.com/oauth2/openid/crawlee',
    OIDC_CLIENT_ID: 'crawlee',
    OIDC_CLIENT_SECRET: 's3cret',
    OIDC_REDIRECT_URL: 'https://api.example.com/v2/auth/oidc/callback',
  };

  async function parse(env: Record<string, string | undefined>) {
    const { parseOidcEnv } = await import('../src/config.js');
    return () => parseOidcEnv(env);
  }

  it('is off without OIDC_ISSUER_URL, and by default in config', async () => {
    delete process.env.OIDC_ISSUER_URL;
    delete process.env.AUTH_PASSWORD_LOGIN;
    const { config, parseOidcEnv } = await import('../src/config.js');
    expect(config.oidc).toBeUndefined();
    expect(config.passwordLogin).toBe(true);
    expect(parseOidcEnv({})).toBeUndefined();
    expect(parseOidcEnv({ OIDC_ISSUER_URL: '  ' })).toBeUndefined();
  });

  it('applies defaults', async () => {
    expect((await parse(base))()).toEqual({
      issuerUrl: 'https://idm.example.com/oauth2/openid/crawlee',
      clientId: 'crawlee',
      clientSecret: 's3cret',
      tokenAuthMethod: 'client_secret_basic',
      redirectUrl: 'https://api.example.com/v2/auth/oidc/callback',
      scopes: 'openid email profile',
      groupsClaim: 'groups',
      adminGroup: undefined,
      userGroup: undefined,
      idTokenAlgs: ['RS256', 'ES256'],
      displayName: 'SSO',
    });
  });

  it('reads every setting, keeping the issuer exactly as given', async () => {
    const cfg = (
      await parse({
        ...base,
        OIDC_ISSUER_URL: 'https://authentik.example.com/application/o/crawlee/',
        OIDC_CLIENT_SECRET: undefined,
        OIDC_REDIRECT_URL: 'https://example.com/api/v2/auth/oidc/callback',
        OIDC_SCOPES: ' openid  email groups ',
        OIDC_GROUPS_CLAIM: 'realm_access.roles',
        OIDC_ADMIN_GROUP: 'crawlee-admins',
        OIDC_USER_GROUP: 'crawlee-users',
        OIDC_ID_TOKEN_ALGS: 'ES256, EdDSA',
        OIDC_DISPLAY_NAME: 'Kanidm',
      })
    )();
    expect(cfg).toMatchObject({
      issuerUrl: 'https://authentik.example.com/application/o/crawlee/',
      clientSecret: undefined,
      tokenAuthMethod: 'none',
      redirectUrl: 'https://example.com/api/v2/auth/oidc/callback',
      scopes: 'openid email groups',
      groupsClaim: 'realm_access.roles',
      adminGroup: 'crawlee-admins',
      userGroup: 'crawlee-users',
      idTokenAlgs: ['ES256', 'EdDSA'],
      displayName: 'Kanidm',
    });
    expect(
      (await parse({ ...base, OIDC_TOKEN_AUTH_METHOD: 'client_secret_post' }))()?.tokenAuthMethod
    ).toBe('client_secret_post');
  });

  it('rejects settings that cannot work', async () => {
    const cases: [Record<string, string | undefined>, RegExp][] = [
      [{ ...base, OIDC_CLIENT_ID: undefined }, /OIDC_CLIENT_ID is required/],
      [{ ...base, OIDC_REDIRECT_URL: undefined }, /OIDC_REDIRECT_URL is required/],
      [{ ...base, OIDC_ISSUER_URL: 'idm.example.com' }, /OIDC_ISSUER_URL/],
      [{ ...base, OIDC_ISSUER_URL: 'https://idm.example.com/?x=1' }, /OIDC_ISSUER_URL/],
      [{ ...base, OIDC_REDIRECT_URL: 'https://api.example.com/callback' }, /ending in/],
      [{ ...base, OIDC_REDIRECT_URL: 'ftp://api.example.com/v2/auth/oidc/callback' }, /http/],
      [{ ...base, OIDC_SCOPES: 'email profile' }, /must include openid/],
      [{ ...base, OIDC_ID_TOKEN_ALGS: 'HS256' }, /OIDC_ID_TOKEN_ALGS/],
      [{ ...base, OIDC_ID_TOKEN_ALGS: 'none' }, /OIDC_ID_TOKEN_ALGS/],
      [{ ...base, OIDC_ID_TOKEN_ALGS: ',' }, /OIDC_ID_TOKEN_ALGS/],
      [{ ...base, OIDC_TOKEN_AUTH_METHOD: 'private_key_jwt' }, /OIDC_TOKEN_AUTH_METHOD/],
      [{ ...base, OIDC_TOKEN_AUTH_METHOD: 'none' }, /would not send it/],
      [
        { ...base, OIDC_CLIENT_SECRET: undefined, OIDC_TOKEN_AUTH_METHOD: 'client_secret_basic' },
        /needs OIDC_CLIENT_SECRET/,
      ],
      [{ OIDC_CLIENT_ID: 'x' }, /set without OIDC_ISSUER_URL/],
    ];
    for (const [env, message] of cases) {
      expect(await parse(env), JSON.stringify(env)).toThrow(message);
    }
  });

  it('reads AUTH_PASSWORD_LOGIN and stops startup on a bad OIDC setting', async () => {
    process.env.AUTH_PASSWORD_LOGIN = 'false';
    Object.assign(process.env, base);
    const { config } = await import('../src/config.js');
    expect(config.passwordLogin).toBe(false);
    expect(config.oidc?.clientId).toBe('crawlee');
    vi.resetModules();
    process.env.OIDC_SCOPES = 'profile';
    await expect(import('../src/config.js')).rejects.toThrow(/OIDC_SCOPES/);
  });
});
