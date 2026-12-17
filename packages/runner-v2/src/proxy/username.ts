/**
 * The proxy username an Apify SDK sends: `groups-A+B`, `session-<id>` and `country-<CC>` joined with commas, or
 * `auto`. Only the session and the country matter here; groups and anything unknown are ignored. A session or
 * country that does not match its pattern is an error, because both are filled into upstream credentials.
 */
export interface ProxyUsername {
  session?: string;
  country?: string;
  /** Apify mode only: the whole username, already checked by `parseApifyUsername`. */
  apify?: string;
}

export const SESSION_RE = /^[\w.~]{1,50}$/;
export const COUNTRY_RE = /^[A-Za-z]{2}$/;

/** Returns null when a session or country is malformed. */
export function parseProxyUsername(user: string): ProxyUsername | null {
  const out: ProxyUsername = {};
  if (!user || user === 'auto') return out;
  for (const part of user.split(',')) {
    const dash = part.indexOf('-');
    if (dash < 1) continue;
    const key = part.slice(0, dash);
    const value = part.slice(dash + 1);
    if (key === 'session') {
      if (!SESSION_RE.test(value)) return null;
      out.session = value;
    } else if (key === 'country') {
      if (!COUNTRY_RE.test(value)) return null;
      out.country = value;
    }
  }
  return out;
}

const GROUP_RE = /^[\w.~]+(?:\+[\w.~]+)*$/;
export const MAX_APIFY_USERNAME_LENGTH = 200;

/**
 * Apify mode: the username goes to the Apify Proxy as it is, so it is checked strictly for exactly what the SDK
 * builds: `auto`, or `groups-A+B`, `session-<id>` and `country-<CC>` joined with commas, each at most once, with
 * the character sets above. Returns the username when it is acceptable, null otherwise (the caller answers 407).
 */
export function parseApifyUsername(user: string): string | null {
  if (!user || user.length > MAX_APIFY_USERNAME_LENGTH) return null;
  if (user === 'auto') return user;
  const seen = new Set<string>();
  for (const part of user.split(',')) {
    const dash = part.indexOf('-');
    if (dash < 1) return null;
    const key = part.slice(0, dash);
    const value = part.slice(dash + 1);
    if (seen.has(key)) return null;
    seen.add(key);
    if (key === 'session') {
      if (!SESSION_RE.test(value)) return null;
    } else if (key === 'country') {
      if (!COUNTRY_RE.test(value)) return null;
    } else if (key === 'groups') {
      if (!GROUP_RE.test(value)) return null;
    } else return null;
  }
  return user;
}

/** Splits a `Basic` Proxy-Authorization header; null when it is not one. */
export function parseBasicAuth(header: string | undefined): { user: string; pass: string } | null {
  if (!header) return null;
  const m = /^Basic\s+([A-Za-z0-9+/=]+)\s*$/i.exec(header);
  if (!m?.[1]) return null;
  const s = Buffer.from(m[1], 'base64').toString('utf8');
  const colon = s.indexOf(':');
  if (colon < 0) return null;
  return { user: s.slice(0, colon), pass: s.slice(colon + 1) };
}
