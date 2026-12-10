/**
 * Golden normalisation.
 *
 * An observation (what a scenario saw on the wire) is turned into a stable,
 * account-free document: server-chosen ids, timestamps, usernames, emails,
 * hostnames and volatile counters are replaced by placeholders, and anything
 * secret is scrubbed. Both sides go through the same function: the recorder
 * normalises what Apify returned before writing a golden, and the suite
 * normalises what the target returned before comparing it to that golden.
 *
 * The placeholders double as matchers (see match.ts): a golden `<id>` accepts
 * any id, `<timestamp>` any date, `<number>` any number.
 */

export const PLACEHOLDER = {
  id: '<id>',
  timestamp: '<timestamp>',
  number: '<number>',
  username: '<username>',
  email: '<email>',
  redacted: '<redacted>',
  base: '<base>',
  tag: '<tag>',
  signature: '<signature>',
  string: '<string>',
  ip: '<ip>',
  containerUrl: '<container-url>',
  webhookUrl: '<webhook-url>',
  console: '<console>',
} as const;

export interface NormalizeOptions {
  /**
   * Values that must never reach a golden: the token, the account's user id,
   * username and email. Each occurrence, anywhere in a string, becomes
   * `<redacted>` (or the more specific placeholder for its key).
   */
  secrets?: string[];
  /**
   * Credentials (the token, access-proxy header values): scrubbed like
   * `secrets`, and from object keys too. Account values in `secrets` are left
   * alone in keys, since a username can be (part of) a field name; long random
   * credentials cannot, and a key must never print one in a test failure.
   */
  credentials?: string[];
  /** The per-run tag used in resource names; becomes `<tag>`. */
  tag?: string;
  /** The target's base URL; its origin becomes `<base>` inside strings. */
  baseUrl?: string;
  /** The webhook request URL the suite used; becomes `<webhook-url>`. */
  webhookUrl?: string;
  /**
   * Server-chosen ids the scenario learned outside the observation (the
   * storages and Actors it created). They are replaced by `<id>` inside
   * strings even when the observation never shows them under an id key,
   * e.g. a store id inside a record URL.
   */
  knownIds?: string[];
}

/** Keys whose string value is a server-chosen identifier. */
const ID_KEY = /^(id|.+Id)$/;
/** Keys we choose ourselves even though they end in `Id`. */
const NOT_ID_KEYS = new Set(['exclusiveStartId']);
/** Keys holding a timestamp. */
const TIMESTAMP_KEY = /(At|Date|Time)$/;
/** Keys holding account identity. */
const USERNAME_KEYS = new Set(['username', 'userName', 'ownerUsername']);
const EMAIL_KEYS = new Set(['email']);
/**
 * Keys holding counters or measurements that depend on timing, storage
 * layout or billing rather than on the request (every number below them is
 * replaced by `<number>`).
 */
const VOLATILE_KEYS = new Set([
  'stats',
  'usage',
  'usageUsd',
  'usageTotalUsd',
  'pricingInfo',
  'readCount',
  'writeCount',
  'deleteCount',
  'listCount',
  'storageBytes',
  's3StorageBytes',
  'inflatedBytes',
  'durationMillis',
  'runTimeSecs',
  'computeUnits',
  'buildNumber',
  'queueModifiedAt',
]);
/**
 * Keys whose string value depends on the client, the run's host or the
 * platform's numbering, not on the contract. `buildNumber` is a string such
 * as "0.0.1" on Apify (a number, if any server sends one, is volatile above).
 */
const ANY_STRING_KEYS = new Set(['userAgent', 'buildNumber']);
const CONTAINER_URL_KEYS = new Set(['containerUrl']);

/**
 * Keys whose values may be credentials or personal data: their value is
 * replaced whole by `<redacted>`, whatever its type. `proxy` and `profile`
 * (account proxy password, personal profile) are dropped as subtrees.
 */
const DENIED_KEY = /password|secret|token|apikey|key$/i;
const DENIED_SUBTREES = new Set(['proxy', 'profile']);
/** Personal data under other names (the caller's public IP address). */
const DENIED_EXACT = new Set(['clientIp', 'ip', 'ipAddress', 'remoteAddress']);
/**
 * Keys that match DENIED_KEY but are values the suite chooses itself and the
 * contract is about (request uniqueKey, lock clientKey, record key, ...).
 */
const ALLOWED_KEYS = new Set([
  'key',
  'uniqueKey',
  'clientKey',
  'idempotencyKey',
  'exclusiveStartKey',
  'nextExclusiveStartKey',
  'isSecret',
]);

/** True when a value under this key must not reach a golden. */
export function isDeniedKey(key: string): boolean {
  if (ALLOWED_KEYS.has(key)) return false;
  return DENIED_SUBTREES.has(key) || DENIED_EXACT.has(key) || DENIED_KEY.test(key);
}

const ISO_TIMESTAMP = /\b\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g;
const RFC_2822_DATE =
  /\b(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun), \d{1,2} [A-Z][a-z]{2} \d{4} \d{2}:\d{2}:\d{2} (?:GMT|[+-]\d{4})\b/g;
const SIGNATURE_PARAM = /([?&]signature=)[^&\s"'<]+/g;
const TOKEN_PARAM = /([?&]token=)[^&\s"'<]+/g;
/** Presigned-URL credentials: S3 `X-Amz-*` and the generic CloudFront/S3 v2 parameters. */
const PRESIGNED_PARAMS =
  /([?&](?:X-Amz-[A-Za-z-]+|Signature|Expires|Credential|AWSAccessKeyId|Policy|Key-Pair-Id)=)[^&\s"'<]+/gi;
const CONSOLE_ORIGIN = /https:\/\/console\.apify\.com/g;
const CONTAINER_HOST = /https?:\/\/[a-z0-9-]+\.runs\.apify\.net/g;
// Digit-only guards: an address followed by a sentence's full stop, or
// preceded by `_`, a letter or `/`, is still an address.
const IPV4 =
  /(?<![\d.])(?:(?:25[0-5]|2[0-4]\d|1?\d?\d)\.){3}(?:25[0-5]|2[0-4]\d|1?\d?\d)(?!\.?\d)/g;
/** IPv6 with at least three colons or a `::` (so clock times like 10:11:12 are not taken). */
const IPV6 =
  /(?<![0-9a-f:])(?:(?:[0-9a-f]{1,4}:){3,7}[0-9a-f]{1,4}|(?:[0-9a-f]{1,4}:){1,6}:(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,5})?|::(?:[0-9a-f]{1,4}(?::[0-9a-f]{1,4}){0,6}))(?![0-9a-f:])/gi;
/** Bearer-style secrets: Apify API tokens, JWTs, AWS access key ids. Built so no literal token sits in the source. */
const TOKEN_SHAPES: RegExp[] = [
  new RegExp(['apify', 'api', '[A-Za-z0-9]{10,}'].join('_'), 'g'),
  /\beyJ[\w-]{8,}\.[\w-]{8,}\.[\w-]{8,}\b/g,
  new RegExp(`\\b(?:${['AK', 'IA'].join('')}|${['AS', 'IA'].join('')})[A-Z0-9]{16}\\b`, 'g'),
];

/** True when the text holds an IPv4 or IPv6 address. */
export function containsIpAddress(text: string): boolean {
  IPV4.lastIndex = 0;
  IPV6.lastIndex = 0;
  return IPV4.test(text) || IPV6.test(text);
}

/** Minimum length of an account value worth scrubbing (Apify usernames can be 3 characters). */
const MIN_SECRET_LENGTH = 3;
/**
 * Secrets this long (and anything with an `@`, i.e. emails) are matched as
 * case-insensitive substrings. Shorter ones (a 3 to 7 character username)
 * are matched in exact case and only as a whole word or path segment, so a
 * username "run" does not eat "RUNNING" or "/actor-runs".
 */
const LOOSE_SECRET_LENGTH = 8;

function isLooseSecret(secret: string): boolean {
  return secret.length >= LOOSE_SECRET_LENGTH || secret.includes('@');
}

/** The regex that finds one spelling of a secret, per the rule above. */
function secretPattern(secret: string, variant: string, flags: string): RegExp {
  const body = escapeRegExp(variant);
  return isLooseSecret(secret)
    ? new RegExp(body, `${flags}i`)
    : new RegExp(`(?<![A-Za-z0-9])${body}(?![A-Za-z0-9])`, flags);
}

/**
 * Every spelling of a secret that may appear on the wire or in a golden:
 * raw, percent-encoded (component and URI), JSON-escaped. Case variants are
 * covered by matching case-insensitively.
 */
export function secretVariants(secret: string): string[] {
  const out = new Set<string>([secret]);
  try {
    out.add(encodeURIComponent(secret));
    out.add(encodeURI(secret));
  } catch {
    // Lone surrogates: keep the raw form only.
  }
  out.add(JSON.stringify(secret).slice(1, -1));
  return [...out];
}

function percentDecode(text: string): string {
  return text.replace(/(%[0-9a-f]{2})+/gi, (m) => {
    try {
      return decodeURIComponent(m);
    } catch {
      return m;
    }
  });
}

/** Strings we treat as secret shapes even when they are not in `secrets`. */
export function containsTokenShape(text: string): boolean {
  return TOKEN_SHAPES.some((re) => {
    re.lastIndex = 0;
    return re.test(text);
  });
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function originOf(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    return new URL(url).origin;
  } catch {
    return undefined;
  }
}

/** Collect every server-chosen id in the observation, so it can be replaced inside URLs and text too. */
function collectIds(value: unknown, out: Set<string>, key?: string): void {
  if (typeof value === 'string') {
    if (key && ID_KEY.test(key) && !NOT_ID_KEYS.has(key) && value.length >= 6) out.add(value);
    return;
  }
  if (Array.isArray(value)) {
    for (const v of value) collectIds(v, out, key);
    return;
  }
  if (value && typeof value === 'object') {
    for (const [k, v] of Object.entries(value)) collectIds(v, out, k);
  }
}

interface Replacer {
  /**
   * `isKey`: the string is an object key. Account values are then left
   * alone, so a username like `status` or `contenttype` cannot rename a
   * schema field on either side of a comparison; credentials are still
   * replaced. A recording still fails closed: assertNoSecrets finds an
   * account value left in a key.
   */
  (s: string, isKey?: boolean): string;
}

function buildStringReplacer(opts: NormalizeOptions, ids: Set<string>): Replacer {
  const credentials = new Set(opts.credentials ?? []);
  const pairs = [...new Set([...(opts.secrets ?? []), ...credentials])]
    .filter((s) => s.length >= MIN_SECRET_LENGTH)
    .flatMap((s) => secretVariants(s).map((v) => [s, v] as const));
  // Longest first, so an id that contains another id is replaced whole.
  const idList = [...ids].sort((a, b) => b.length - a.length);
  const secretRes = pairs
    .sort((a, b) => b[1].length - a[1].length)
    .map(([s, v]) => ({ re: secretPattern(s, v, 'g'), credential: credentials.has(s) }));
  // Tolerant of a trailing slash on either side, but only as a whole URL: it
  // must end where the string, a query, a fragment or a quote begins, so a
  // short receiver URL (an origin) does not eat every URL that starts with it.
  const webhookRe = opts.webhookUrl
    ? new RegExp(`${escapeRegExp(opts.webhookUrl.replace(/\/+$/, ''))}/?(?=$|[?#"'\\s<>])`, 'g')
    : undefined;
  const idRes = idList.map((s) => new RegExp(escapeRegExp(s), 'g'));
  const tagRe = opts.tag ? new RegExp(escapeRegExp(opts.tag), 'g') : undefined;
  const origin = originOf(opts.baseUrl);
  const originRe = origin ? new RegExp(escapeRegExp(origin), 'g') : undefined;

  return (input: string, isKey = false): string => {
    let s = input;
    for (const re of TOKEN_SHAPES) s = s.replace(re, PLACEHOLDER.redacted);
    s = s.replace(TOKEN_PARAM, `$1${PLACEHOLDER.redacted}`);
    // Apify's own `signature` first; the generic pass skips values already replaced.
    s = s.replace(SIGNATURE_PARAM, `$1${PLACEHOLDER.signature}`);
    s = s.replace(PRESIGNED_PARAMS, `$1${PLACEHOLDER.redacted}`);
    for (const { re, credential } of secretRes) {
      if (credential || !isKey) s = s.replace(re, PLACEHOLDER.redacted);
    }
    s = s.replace(SIGNATURE_PARAM, `$1${PLACEHOLDER.signature}`);
    if (webhookRe) s = s.replace(webhookRe, PLACEHOLDER.webhookUrl);
    s = s.replace(CONSOLE_ORIGIN, PLACEHOLDER.console);
    s = s.replace(CONTAINER_HOST, PLACEHOLDER.containerUrl);
    if (originRe) s = s.replace(originRe, PLACEHOLDER.base);
    for (const re of idRes) s = s.replace(re, PLACEHOLDER.id);
    if (tagRe) s = s.replace(tagRe, PLACEHOLDER.tag);
    s = s.replace(ISO_TIMESTAMP, PLACEHOLDER.timestamp);
    s = s.replace(RFC_2822_DATE, PLACEHOLDER.timestamp);
    // After timestamps, so clock times are gone before addresses are matched.
    s = s.replace(IPV4, PLACEHOLDER.ip);
    s = s.replace(IPV6, PLACEHOLDER.ip);
    return s;
  };
}

function normalizeVolatile(value: unknown): unknown {
  if (typeof value === 'number') return PLACEHOLDER.number;
  if (Array.isArray(value)) return value.map(normalizeVolatile);
  if (value && typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) out[k] = normalizeVolatile(v);
    return out;
  }
  return value;
}

function walk(
  value: unknown,
  replace: Replacer,
  key: string | undefined,
  parent?: string
): unknown {
  if (value === null || value === undefined) return value ?? null;
  if (key !== undefined && isDeniedKey(key)) return PLACEHOLDER.redacted;
  // apify-client turns every *At field into a Date, whatever the server sent.
  // A Date has no own keys, so without this it would come out as {}.
  if (value instanceof Date) {
    return Number.isNaN(value.getTime()) ? 'Invalid Date' : PLACEHOLDER.timestamp;
  }

  if (key !== undefined) {
    if (typeof value === 'string' && ANY_STRING_KEYS.has(key)) return PLACEHOLDER.string;
    if (VOLATILE_KEYS.has(key)) {
      const v = normalizeVolatile(value);
      return typeof v === 'string' ? replace(v) : walk(v, replace, undefined);
    }
    if (typeof value === 'string') {
      if (ID_KEY.test(key) && !NOT_ID_KEYS.has(key)) return value === '' ? value : PLACEHOLDER.id;
      if (CONTAINER_URL_KEYS.has(key)) return value === '' ? value : PLACEHOLDER.containerUrl;
      if (USERNAME_KEYS.has(key)) return PLACEHOLDER.username;
      if (EMAIL_KEYS.has(key)) return PLACEHOLDER.email;
      // Error messages are prose and differ between servers; the status and
      // error.type carry the contract.
      if (key === 'message' && parent === 'error') return PLACEHOLDER.string;
      if (TIMESTAMP_KEY.test(key) && !Number.isNaN(Date.parse(value))) return PLACEHOLDER.timestamp;
    }
    if (typeof value === 'number' && TIMESTAMP_KEY.test(key) && value > 1e12) {
      return PLACEHOLDER.timestamp;
    }
  }

  if (typeof value === 'string') return replace(value);
  if (typeof value !== 'object') return value;
  if (Array.isArray(value)) return value.map((v) => walk(v, replace, key, parent));

  const out: Record<string, unknown> = {};
  for (const k of Object.keys(value).sort()) {
    out[replace(k, true)] = walk((value as Record<string, unknown>)[k], replace, k, key);
  }
  return out;
}

/**
 * Normalise an observation into its golden form. Pure; the input is not
 * modified. Object keys come out sorted, so goldens diff cleanly.
 */
export function normalize(value: unknown, opts: NormalizeOptions = {}): unknown {
  const ids = new Set<string>();
  collectIds(value, ids);
  for (const id of opts.knownIds ?? []) if (id.length >= 6) ids.add(id);
  // Never treat a secret as a mere id: it must come out as <redacted>.
  for (const s of [...(opts.secrets ?? []), ...(opts.credentials ?? [])]) ids.delete(s);
  return walk(value, buildStringReplacer(opts, ids), undefined);
}

export class SecretLeakError extends Error {
  constructor(what: string) {
    super(`Refusing to write a golden: it still contains ${what}.`);
    this.name = 'SecretLeakError';
  }
}

/**
 * Last line of defence before a golden is written: the serialised text must
 * not contain any of the given secrets nor anything token-shaped. Throws a
 * SecretLeakError that names the kind of leak but never the value.
 */
export function assertNoSecrets(serialised: string, secrets: string[] = []): void {
  // Every encoding, in the text and in a percent-decoded copy; case and
  // boundaries follow the same rule as normalize (see isLooseSecret).
  const haystacks = [serialised, percentDecode(serialised)];
  secrets.forEach((s, i) => {
    if (s.length < MIN_SECRET_LENGTH) return;
    const leaked = secretVariants(s).some((v) =>
      haystacks.some((h) => secretPattern(s, v, '').test(h))
    );
    if (leaked) {
      throw new SecretLeakError(`secret #${String(i + 1)} (an account value, header or the token)`);
    }
  });
  if (containsTokenShape(serialised) || containsTokenShape(percentDecode(serialised))) {
    throw new SecretLeakError('a token-shaped string');
  }
  if (containsIpAddress(serialised)) throw new SecretLeakError('an IP address');
  let parsed: unknown;
  try {
    parsed = JSON.parse(serialised);
  } catch {
    return;
  }
  const denied = findDeniedValue(parsed, '');
  if (denied) throw new SecretLeakError(`a value under the denied key "${denied}"`);
}

/** Path of the first denied key holding anything but `<redacted>` or null. */
function findDeniedValue(value: unknown, path: string): string | undefined {
  if (Array.isArray(value)) {
    for (const v of value) {
      const hit = findDeniedValue(v, path);
      if (hit) return hit;
    }
    return undefined;
  }
  if (!value || typeof value !== 'object') return undefined;
  for (const [k, v] of Object.entries(value)) {
    const p = path ? `${path}.${k}` : k;
    if (isDeniedKey(k) && v !== null && v !== PLACEHOLDER.redacted) return p;
    const hit = findDeniedValue(v, p);
    if (hit) return hit;
  }
  return undefined;
}
