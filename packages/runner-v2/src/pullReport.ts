/**
 * Image pull reports: what the runner tells a host that listed `pull_report` in its `welcome`. Everything here is
 * pure. A report's `detail` is a fixed text built only from known values (a status number, a timeout in seconds, an
 * errno from a whitelist): nothing a registry or the daemon wrote is ever copied into it, so an echoed login can't
 * travel to the host. `scrubSecrets` is best-effort and only cleans the error text that stays in the runner's own log.
 */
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
/** The daemon's own wording for a refusal; a bare number or "not found" elsewhere in a message proves nothing. */
const DENIED_TEXT = /\bunauthorized\b|\bdenied\b|manifest unknown|not found: manifest/i;
const ERRNOS = new Set([
  'ECONNRESET',
  'ECONNREFUSED',
  'ECONNABORTED',
  'ENOTFOUND',
  'ETIMEDOUT',
  'EHOSTUNREACH',
  'ENETUNREACH',
  'EAI_AGAIN',
  'EPIPE',
]);

const errnoOf = (err: unknown, message: string): string | null => {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && ERRNOS.has(code)) return code;
  for (const n of ERRNOS) if (new RegExp(`\\b${n}\\b`).test(message)) return n;
  return null;
};

/**
 * `denied`: the registry refused (HTTP 401, 403 or 404, or the daemon's explicit refusal wording). `failed`: anything
 * else (timeout, network, 5xx). `detail` is one of a few fixed texts, never copied from the error.
 */
export function classifyPullError(err: unknown): { outcome: 'denied' | 'failed'; detail: string } {
  const message = err instanceof Error ? err.message : typeof err === 'string' ? err : '';
  const status = (err as { status?: unknown } | null)?.status;
  const n = typeof status === 'number' && Number.isInteger(status) ? status : null;
  if (n !== null && DENIED_STATUS.has(n))
    return { outcome: 'denied', detail: `registry returned ${n}` };
  if (n !== null && n >= 500 && n <= 599)
    return { outcome: 'failed', detail: `registry returned ${n}` };
  const timeout = /timed out after (\d{1,9}) ms/.exec(message);
  if (timeout) {
    return {
      outcome: 'failed',
      detail: `pull timed out after ${Math.round(Number(timeout[1]) / 1000)}s`,
    };
  }
  if (DENIED_TEXT.test(message)) return { outcome: 'denied', detail: 'registry refused the pull' };
  const errno = errnoOf(err, message);
  if (errno) return { outcome: 'failed', detail: `network error (${errno})` };
  if (/timed out/i.test(message)) return { outcome: 'failed', detail: 'pull timed out' };
  return { outcome: 'failed', detail: 'pull failed' };
}
