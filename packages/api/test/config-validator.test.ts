/**
 * Tests for enforceSecurityConfig — the startup gate that turns security
 * findings into hard failures in production and warnings in development.
 * (validateSecurityConfig's individual checks are covered via the same
 * mutable config mock.)
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

const mockConfig = vi.hoisted(() => ({
  nodeEnv: 'development',
  apiSecret: 'a-perfectly-long-and-unique-secret-value-123',
  databaseUrl: 'postgresql://user:s3curepw@db:5432/crawlee',
  s3AccessKey: 'real-access-key',
  s3SecretKey: 'real-secret-key',
  corsOrigins: 'https://app.example.com',
  webhookAllowPrivateCidrs: '',
  imageOwnerPrefix: '',
  passwordLogin: true,
  oidc: undefined,
  dashboardUrl: undefined,
}));
vi.mock('../src/config.js', () => ({ config: mockConfig }));

import {
  validateSecurityConfig,
  enforceSecurityConfig,
  assertPlatformConfig,
} from '../src/config-validator.js';

const ORIGINAL_PROXY_KEY = process.env.PROXY_ENCRYPTION_KEY;

function secureBaseline() {
  mockConfig.nodeEnv = 'development';
  mockConfig.apiSecret = 'a-perfectly-long-and-unique-secret-value-123';
  mockConfig.databaseUrl = 'postgresql://user:s3curepw@db:5432/crawlee';
  mockConfig.s3AccessKey = 'real-access-key';
  mockConfig.s3SecretKey = 'real-secret-key';
  mockConfig.corsOrigins = 'https://app.example.com';
  process.env.PROXY_ENCRYPTION_KEY = 'ab'.repeat(32);
}

beforeEach(() => {
  secureBaseline();
  vi.spyOn(console, 'log').mockImplementation(() => undefined);
  vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  if (ORIGINAL_PROXY_KEY === undefined) delete process.env.PROXY_ENCRYPTION_KEY;
  else process.env.PROXY_ENCRYPTION_KEY = ORIGINAL_PROXY_KEY;
  vi.restoreAllMocks();
});

describe('validateSecurityConfig', () => {
  it('passes a secure configuration', () => {
    const result = validateSecurityConfig();
    expect(result).toEqual({ valid: true, errors: [], warnings: [] });
  });

  it('downgrades findings to warnings outside production', () => {
    mockConfig.apiSecret = 'short';
    const result = validateSecurityConfig();
    expect(result.valid).toBe(true);
    expect(result.warnings.some((w) => w.includes('too short'))).toBe(true);
  });

  it('escalates the same findings to errors in production', () => {
    mockConfig.nodeEnv = 'production';
    mockConfig.apiSecret = 'short';
    const result = validateSecurityConfig();
    expect(result.valid).toBe(false);
    expect(result.errors.some((e) => e.includes('too short'))).toBe(true);
  });

  it('requires PROXY_ENCRYPTION_KEY in production', () => {
    mockConfig.nodeEnv = 'production';
    delete process.env.PROXY_ENCRYPTION_KEY;
    const result = validateSecurityConfig();
    expect(result.errors.some((e) => e.includes('PROXY_ENCRYPTION_KEY must be set'))).toBe(true);
  });

  it('rejects a malformed PROXY_ENCRYPTION_KEY in any environment', () => {
    process.env.PROXY_ENCRYPTION_KEY = 'not-hex';
    const result = validateSecurityConfig();
    expect(result.warnings.some((w) => w.includes('64 hex characters'))).toBe(true);
  });

  it('flags known-insecure database passwords and S3 credentials', () => {
    mockConfig.databaseUrl = 'postgresql://postgres:postgres@db:5432/crawlee';
    mockConfig.s3AccessKey = 'minioadmin';
    const result = validateSecurityConfig();
    expect(result.warnings.some((w) => w.includes('DATABASE_URL'))).toBe(true);
    expect(result.warnings.some((w) => w.includes('S3 credentials'))).toBe(true);
  });

  it('flags missing CORS configuration', () => {
    mockConfig.corsOrigins = '  ';
    const result = validateSecurityConfig();
    expect(result.warnings.some((w) => w.includes('CORS_ORIGINS'))).toBe(true);
  });
});

describe('enforceSecurityConfig', () => {
  it('logs the all-clear when everything validates', () => {
    enforceSecurityConfig();
    expect(console.log).toHaveBeenCalledWith('[OK] Security configuration validated');
    expect(console.warn).not.toHaveBeenCalled();
  });

  it('logs warnings without throwing in development', () => {
    mockConfig.apiSecret = 'short';
    expect(() => enforceSecurityConfig()).not.toThrow();
    expect(console.warn).toHaveBeenCalledWith(expect.stringContaining('[SECURITY WARNING]'));
    expect(console.log).not.toHaveBeenCalledWith('[OK] Security configuration validated');
  });

  it('throws in production when validation fails, after logging each error', () => {
    mockConfig.nodeEnv = 'production';
    mockConfig.apiSecret = 'short';
    mockConfig.corsOrigins = '';

    expect(() => enforceSecurityConfig()).toThrow(/Security validation failed with \d+ error/);
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining('[SECURITY ERROR]'));
  });

  it('does not throw for warnings-only findings outside production', () => {
    mockConfig.corsOrigins = '';
    expect(() => enforceSecurityConfig()).not.toThrow();
  });
});

/**
 * The DigitalOcean one-click specs ship placeholders the operator must
 * replace in the deploy form. Left as-is, the API must refuse to start with
 * a message that says what is wrong — not boot with a guessable secret.
 * The placeholder strings are read from the specs so the two cannot drift.
 */
describe('DigitalOcean one-click placeholders', () => {
  const placeholder = (file: string, key: string): string => {
    const spec = readFileSync(fileURLToPath(new URL(`../../../${file}`, import.meta.url)), 'utf8');
    const match = new RegExp(`- key: ${key}\\n\\s+type: SECRET\\n\\s+value: (\\S+)`).exec(spec);
    if (!match) throw new Error(`${key} not found in ${file}`);
    return match[1];
  };

  it.each(['.do/deploy.template.yaml', 'deploy/digitalocean/app.yaml'])(
    '%s: unreplaced placeholders are rejected in production with clear messages',
    (file) => {
      mockConfig.nodeEnv = 'production';
      mockConfig.apiSecret = placeholder(file, 'API_SECRET');
      process.env.PROXY_ENCRYPTION_KEY = placeholder(file, 'PROXY_ENCRYPTION_KEY');

      const result = validateSecurityConfig();

      expect(result.valid).toBe(false);
      expect(result.errors).toContain(
        'PROXY_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)'
      );
      expect(result.errors.some((e) => e.startsWith('API_SECRET is too short'))).toBe(true);
      expect(() => enforceSecurityConfig()).toThrow(/Cannot start in production/);
    }
  );
});

describe('assertPlatformConfig', () => {
  afterEach(() => {
    mockConfig.webhookAllowPrivateCidrs = '';
    mockConfig.imageOwnerPrefix = '';
    vi.restoreAllMocks();
  });

  it('passes with defaults and valid values', () => {
    expect(() => assertPlatformConfig()).not.toThrow();
    mockConfig.webhookAllowPrivateCidrs = '172.18.0.0/16';
    mockConfig.imageOwnerPrefix = 'ghcr.io/org/{username}';
    expect(() => assertPlatformConfig()).not.toThrow();
  });

  it('refuses to start (in any environment) on a bad CIDR or owner-prefix template', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockConfig.webhookAllowPrivateCidrs = '10.0.0.0/4';
    expect(() => assertPlatformConfig()).toThrow(/WEBHOOK_ALLOW_PRIVATE_CIDRS/);
    mockConfig.webhookAllowPrivateCidrs = '';
    mockConfig.imageOwnerPrefix = 'ghcr.io/org/{userId}';
    expect(() => assertPlatformConfig()).toThrow(/\{userId\}/);
  });
});

describe('OIDC settings', () => {
  const oidc = {
    issuerUrl: 'https://idm.example.com/oauth2/openid/crawlee',
    redirectUrl: 'https://api.example.com/v2/auth/oidc/callback',
  };

  afterEach(() => {
    mockConfig.passwordLogin = true;
    mockConfig.oidc = undefined;
    mockConfig.dashboardUrl = undefined;
    vi.restoreAllMocks();
  });

  it('needs https for the issuer, the redirect URL and the dashboard in production', () => {
    mockConfig.oidc = {
      issuerUrl: 'http://idm.example.com',
      redirectUrl: 'http://api.example.com/v2/auth/oidc/callback',
    };
    mockConfig.dashboardUrl = 'http://dash.example.com';
    const dev = validateSecurityConfig();
    expect(dev.valid).toBe(true);
    expect(dev.warnings).toEqual(
      expect.arrayContaining([
        'OIDC_ISSUER_URL must be an https URL',
        'OIDC_REDIRECT_URL must be an https URL',
        'DASHBOARD_URL must be an https URL when OIDC is enabled',
      ])
    );
    mockConfig.nodeEnv = 'production';
    expect(validateSecurityConfig().errors).toEqual(
      expect.arrayContaining(['OIDC_ISSUER_URL must be an https URL'])
    );

    mockConfig.oidc = oidc;
    mockConfig.dashboardUrl = 'https://dash.example.com';
    const secure = validateSecurityConfig();
    expect([...secure.errors, ...secure.warnings].filter((m) => /OIDC|DASHBOARD/.test(m))).toEqual(
      []
    );
  });

  it('refuses to start without a way to sign in, or OIDC without DASHBOARD_URL', () => {
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    mockConfig.passwordLogin = false;
    expect(() => assertPlatformConfig()).toThrow(/AUTH_PASSWORD_LOGIN=false needs OIDC/);
    mockConfig.oidc = oidc;
    expect(() => assertPlatformConfig()).toThrow(/DASHBOARD_URL is required/);
    mockConfig.dashboardUrl = 'https://dash.example.com';
    expect(() => assertPlatformConfig()).not.toThrow();
  });
});
