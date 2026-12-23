/**
 * Image pull reports: what the runner tells a host that listed `pull_report` in its `welcome`. Everything here is
 * pure; a report's `detail` is cut to 512 characters and scrubbed of anything that looks like a credential, so a
 * registry's echo of a login can never travel to the host.
 */
import {
  MAX_REPORT_DETAIL_LENGTH,
  MAX_REPORT_REGISTRY_LENGTH,
} from '@crawlee-cloud/runner-protocol';

/** The registry host of an image ref: its first path component when that is a host, else Docker Hub. */
export function registryOf(ref: string): string {
  const noDigest = ref.split('@')[0] ?? ref;
  const slash = noDigest.indexOf('/');
  const first = slash < 1 ? '' : noDigest.slice(0, slash);
  const host =
    first === 'localhost' || first.includes('.') || first.includes(':') ? first : 'docker.io';
  return host.slice(0, MAX_REPORT_REGISTRY_LENGTH);
}

const MIN_SECRET_LENGTH = 4;

/** Removes credentials from `text`: the given secrets, auth headers, Bearer/Basic values, `password=`-style pairs, URL logins. */
export function scrubSecrets(text: string, secrets: readonly string[] = []): string {
  let out = text;
  for (const s of secrets) if (s.length >= MIN_SECRET_LENGTH) out = out.split(s).join('***');
  return out
    .replace(
      /\b((?:proxy-)?authorization|x-registry-auth|x-registry-config)(\s*[:=]\s*)(?:(?:basic|bearer)\s+)?[^\s,;"']+/gi,
      '$1$2***'
    )
    .replace(/\b(bearer|basic)\s+[A-Za-z0-9._~+/=-]{4,}/gi, '$1 ***')
    .replace(
      /("?\b(?:password|passwd|pwd|token|secret|auth|identitytoken|registrytoken|credentials?)"?\s*[:=]\s*"?)[^\s",;}&]+/gi,
      '$1***'
    )
    .replace(/(:\/\/)[^\s/@]+@/g, '$1***@');
}

const DENIED_STATUS = new Set([401, 403, 404]);
const DENIED_TEXT = /unauthorized|denied|forbidden|not found|manifest unknown|\b(401|403|404)\b/i;

/**
 * `denied`: the registry refused (401, 403, 404, or an error line that says so). `failed`: anything else (timeout,
 * network, 5xx). `detail` is scrubbed and at most 512 characters.
 */
export function classifyPullError(
  err: unknown,
  secrets: readonly string[] = []
): { outcome: 'denied' | 'failed'; detail: string } {
  const message =
    err instanceof Error ? err.message : typeof err === 'string' ? err : 'pull failed';
  const status = (err as { status?: unknown } | null)?.status;
  const denied =
    (typeof status === 'number' && DENIED_STATUS.has(status)) ||
    ((typeof status !== 'number' || status < 500) && DENIED_TEXT.test(message));
  return {
    outcome: denied ? 'denied' : 'failed',
    detail: scrubSecrets(message, secrets).slice(0, MAX_REPORT_DETAIL_LENGTH),
  };
}
