/**
 * Proxy credentials for a run on a runner protocol v2 runner: the v1
 * runner's three-tier resolution (packages/runner/src/proxy-resolver.ts,
 * KEEP-IN-SYNC: actor → user → platform APIFY_PROXY_PASSWORD, a tier whose
 * password cannot be decrypted is skipped), turned into the job spec's
 * `proxy: { mode: 'apify', apifyPassword }`.
 *
 * On a v2 runner the Actor never sees the account's password: the runner
 * starts a per-run gateway that forwards to Apify Proxy with it and gives the
 * container the gateway's own address and random password (runner-v2
 * README, "Proxy gateway"). APIFY_PROXY_HOSTNAME / APIFY_PROXY_PORT go into
 * the spec when set; a runner accepts a host other than proxy.apify.com:8000
 * only when it was started with RUNNER_APIFY_PROXY_HOST naming it.
 */
import type pg from 'pg';
import { isApifyProxyPassword, type JobSpecProxy } from '@crawlee-cloud/runner-protocol';
import { config } from '../config.js';
import { decryptProxyPassword } from '../lib/proxy-crypto.js';

export type ProxySource = 'actor' | 'user' | 'platform' | 'none';

export interface SpecProxy {
  proxy: JobSpecProxy | null;
  source: ProxySource;
  /** Why a password that was found is not used (it cannot be sent to Apify Proxy as it is). */
  unusable?: ProxySource;
}

export async function resolveSpecProxy(
  db: Pick<pg.Pool, 'query'>,
  actorId: string,
  userId: string | null,
  decrypt: (enc: string) => string = decryptProxyPassword
): Promise<SpecProxy> {
  const tryDecrypt = (enc: string | null | undefined): string | null => {
    if (!enc) return null;
    try {
      return decrypt(enc);
    } catch {
      return null; // after a key rotation: fall through to the next tier, as v1 does
    }
  };
  let password: string | null = null;
  let source: ProxySource = 'none';
  const a = await db.query<{ proxy_password_encrypted: string | null }>(
    'SELECT proxy_password_encrypted FROM actors WHERE id = $1',
    [actorId]
  );
  password = tryDecrypt(a.rows[0]?.proxy_password_encrypted);
  if (password) source = 'actor';
  if (!password && userId) {
    const u = await db.query<{ proxy_password_encrypted: string | null }>(
      'SELECT proxy_password_encrypted FROM users WHERE id = $1',
      [userId]
    );
    password = tryDecrypt(u.rows[0]?.proxy_password_encrypted);
    if (password) source = 'user';
  }
  if (!password && config.apifyProxyPassword) {
    password = config.apifyProxyPassword;
    source = 'platform';
  }
  if (!password) return { proxy: null, source: 'none' };
  // the runner refuses the whole offer (spec_proxy) for a password it can't send
  if (!isApifyProxyPassword(password)) return { proxy: null, source: 'none', unusable: source };
  return {
    proxy: {
      mode: 'apify',
      apifyPassword: password,
      ...(config.apifyProxyHostname ? { hostname: config.apifyProxyHostname } : {}),
      ...(config.apifyProxyPort ? { port: config.apifyProxyPort } : {}),
    },
    source,
  };
}
