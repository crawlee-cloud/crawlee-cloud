/**
 * Security configuration validator.
 * Runs at startup to ensure secure configuration.
 *
 * Validates:
 * - API secret strength
 * - Known insecure default credentials
 * - CORS configuration
 */

import { config } from './config.js';
import constants from './security-constants.json' with { type: 'json' };
import { parsePrivateAllowlist } from './lib/safe-http.js';
import { imageOwnerPrefixProblem } from './lib/image-policy.js';

const WEAK_SECRETS: string[] = constants.weakSecrets;
const INSECURE_DB_PASSWORDS: string[] = constants.insecureDbPasswords;
const INSECURE_S3_CREDENTIALS: string[] = constants.insecureS3Credentials;

export interface SecurityValidationResult {
  valid: boolean;
  errors: string[];
  warnings: string[];
}

/**
 * Validate security configuration at startup.
 * In production, any error will prevent startup.
 * In development, warnings are logged but don't block.
 */
export function validateSecurityConfig(): SecurityValidationResult {
  const errors: string[] = [];
  const warnings: string[] = [];
  const isProduction = config.nodeEnv === 'production';
  const report = (msg: string) => {
    if (isProduction) {
      errors.push(msg);
    } else {
      warnings.push(msg);
    }
  };

  // Validate API secret (exact match against known defaults)
  if (WEAK_SECRETS.some((weak) => config.apiSecret.toLowerCase() === weak.toLowerCase())) {
    report('API_SECRET is a known weak/default value');
  }

  if (config.apiSecret.length < 32) {
    report(`API_SECRET is too short (${config.apiSecret.length} chars, minimum 32 recommended)`);
  }

  // Proxy password encryption: production must use an explicit key. Dev
  // falls back to sha256(API_SECRET) — see proxy-crypto.ts.
  if (isProduction && !process.env.PROXY_ENCRYPTION_KEY) {
    report('PROXY_ENCRYPTION_KEY must be set in production (64 hex chars = 32 bytes)');
  }
  if (
    process.env.PROXY_ENCRYPTION_KEY &&
    !/^[0-9a-fA-F]{64}$/.test(process.env.PROXY_ENCRYPTION_KEY)
  ) {
    // Hex regex catches both wrong length AND non-hex chars in one check.
    // Buffer.from(s, 'hex') silently truncates at the first non-hex char,
    // so a 64-char garbage string would otherwise pass a naive .length === 64
    // check and break at runtime when the AES key buffer comes back < 32 bytes.
    report('PROXY_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)');
  }

  // Check database credentials
  const dbUrl = config.databaseUrl;
  for (const insecure of INSECURE_DB_PASSWORDS) {
    if (dbUrl.includes(`:${insecure}@`)) {
      report('DATABASE_URL contains a known insecure default password');
      break;
    }
  }

  // Check S3 credentials
  for (const insecure of INSECURE_S3_CREDENTIALS) {
    if (config.s3AccessKey === insecure || config.s3SecretKey === insecure) {
      report('S3 credentials contain a known insecure default value');
      break;
    }
  }

  // Validate CORS configuration
  if (!config.corsOrigins || config.corsOrigins.trim() === '') {
    report('CORS_ORIGINS is not configured');
  }

  // OIDC: discovery, JWKS, the token request (client secret, authorization
  // code) and the callback (code, state) must not travel in clear text.
  // Development allows http for a local provider.
  const oidc = config.oidc;
  if (oidc) {
    if (new URL(oidc.issuerUrl).protocol !== 'https:') {
      report('OIDC_ISSUER_URL must be an https URL');
    }
    if (new URL(oidc.redirectUrl).protocol !== 'https:') {
      report('OIDC_REDIRECT_URL must be an https URL');
    }
    if (config.dashboardUrl && new URL(config.dashboardUrl).protocol !== 'https:') {
      report('DASHBOARD_URL must be an https URL when OIDC is enabled');
    }
  }

  return {
    valid: errors.length === 0,
    errors,
    warnings,
  };
}

/**
 * Run security validation and handle results.
 * Throws in production if validation fails.
 * Logs warnings in development.
 */
export function enforceSecurityConfig(): void {
  const result = validateSecurityConfig();
  const isProduction = config.nodeEnv === 'production';

  // Log warnings
  for (const warning of result.warnings) {
    console.warn(`[SECURITY WARNING] ${warning}`);
  }

  // Handle errors
  if (!result.valid) {
    for (const error of result.errors) {
      console.error(`[SECURITY ERROR] ${error}`);
    }

    if (isProduction) {
      throw new Error(
        `Security validation failed with ${result.errors.length} error(s). ` +
          'Cannot start in production with insecure configuration.'
      );
    }
  }

  if (result.warnings.length === 0 && result.valid) {
    console.log('[OK] Security configuration validated');
  }
}

/**
 * Settings that are wrong rather than insecure: refuse to start in every
 * environment, since the API would otherwise run and fail later on each
 * webhook delivery or image check. The webhook and image checks are
 * KEEP-IN-SYNC with the runner's assertPlatformConfig()
 * (packages/runner/src/startup-checks.ts); the sign-in checks
 * (authConfigProblems) are API-only.
 */
export function assertPlatformConfig(): void {
  const problems: string[] = [];
  try {
    parsePrivateAllowlist(config.webhookAllowPrivateCidrs);
  } catch (err) {
    problems.push(`WEBHOOK_ALLOW_PRIVATE_CIDRS: ${(err as Error).message}`);
  }
  const prefixProblem = imageOwnerPrefixProblem(config.imageOwnerPrefix);
  if (prefixProblem) problems.push(prefixProblem);
  problems.push(...authConfigProblems());
  if (problems.length > 0) {
    for (const problem of problems) console.error(`[CONFIG ERROR] ${problem}`);
    throw new Error(`Invalid configuration: ${problems.join('; ')}`);
  }
}

/**
 * Sign-in settings that leave nobody able to sign in to the dashboard, or
 * SSO unable to finish. API-only (not mirrored in the runner).
 */
export function authConfigProblems(): string[] {
  const problems: string[] = [];
  if (!config.passwordLogin && !config.oidc) {
    problems.push(
      'AUTH_PASSWORD_LOGIN=false needs OIDC (OIDC_ISSUER_URL, OIDC_CLIENT_ID, OIDC_REDIRECT_URL): nobody could sign in'
    );
  }
  if (config.oidc && !config.dashboardUrl) {
    problems.push(
      'DASHBOARD_URL is required when OIDC is enabled: the SSO callback returns the browser there'
    );
  }
  return problems;
}
