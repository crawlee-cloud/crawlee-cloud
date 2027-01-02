/**
 * SSRF-safe outbound HTTP client for user-supplied URLs (webhook delivery).
 *
 * DUPLICATED BYTE-FOR-BYTE: packages/runner/src/safe-http.ts and
 * packages/api/src/lib/safe-http.ts. The packages share no runtime package,
 * so both copies must stay identical — a test in each package compares the
 * two files and runs the shared vectors in
 * packages/runner/test/safe-http.suite.ts against its own copy. Only
 * `node:` imports here, so the file is valid in either package.
 *
 * Guarantees:
 *  - Only http: and https: URLs.
 *  - The host is resolved ONCE per hop by this module; EVERY resolved address
 *    must be public, and the socket connects to the exact address that was
 *    checked (pinned via `host`), so DNS rebinding between check and connect
 *    is impossible. The original name is kept in the Host header and as the
 *    TLS SNI / certificate-verification name.
 *  - IP literals are checked as-is. WHATWG URL parsing already canonicalizes
 *    decimal / octal / hex / short IPv4 forms (`2130706433`, `0177.0.0.1`,
 *    `127.1`) to dotted-quad, so the check sees the real address.
 *  - Blocked: loopback, RFC 1918, link-local (169.254/16, fe80::/10),
 *    CGNAT 100.64/10, 0.0.0.0/8, multicast, reserved/broadcast, benchmark,
 *    documentation and IETF-protocol ranges, unique-local fc00::/7, and every
 *    IPv6 form that embeds IPv4 (mapped, compatible, NAT64, 6to4, Teredo).
 *    IPv6 is otherwise allow-listed to global unicast 2000::/3.
 *  - Redirects are followed MANUALLY (default cap 3); each hop goes through
 *    the same resolve -> check -> pin step. 301/302/303 turn into a body-less
 *    GET (as fetch does); 307/308 keep method and body. On a cross-origin
 *    hop ALL caller headers are dropped (secrets can live under any header
 *    name), keeping only Content-Type when the body is resent. Bodies of
 *    intermediate responses are discarded.
 *  - One overall deadline covers DNS, connect, every hop and the body read.
 *  - The response body is read up to `maxResponseBytes` (default: the
 *    storage cap) and the socket is destroyed at the cap; NUL bytes are
 *    stripped so the result is safe for Postgres text columns.
 *  - Errors are `SafeRequestError`s with a coarse `reason`; use
 *    `publicErrorMessage()` for anything persisted or shown to users, never
 *    the raw error message (it can contain internal addresses).
 *  - Ignores HTTP(S)_PROXY env vars and never reuses sockets (agent: false).
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

/** Max bytes of a receiver's response body that we keep/persist. */
export const RESPONSE_BODY_STORAGE_CAP = 1024;

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export interface SafeRequestOptions {
  method?: string;
  headers?: Record<string, string>;
  body?: string;
  /** Overall deadline for the whole exchange, redirects included. */
  timeoutMs?: number;
  /** Max response-body bytes read; the socket is destroyed beyond it. */
  maxResponseBytes?: number;
  /** Max redirects followed (0 disables following). */
  maxRedirects?: number;
  /** DNS resolver; defaults to the OS resolver (getaddrinfo, all records). */
  resolveHost?: (hostname: string) => Promise<ResolvedAddress[]>;
  /**
   * TEST SEAM ONLY — maps the already-validated pinned address to the
   * address actually dialled. Production callers must never set it.
   */
  dialAddress?: (pinned: ResolvedAddress) => ResolvedAddress;
  /**
   * Operator opt-in: non-public addresses inside these ranges may be dialled
   * (e.g. a webhook receiver on the self-hoster's own network). Build it once
   * with parsePrivateAllowlist(). Every other check still applies.
   */
  allowPrivate?: net.BlockList;
}

export interface SafeResponse {
  status: number;
  ok: boolean;
  /** Body, capped at maxResponseBytes and NUL-stripped. */
  body: string;
  truncated: boolean;
  /** Final URL after redirects. */
  url: string;
  /** Response headers of the final hop, lower-case names (repeated ones joined with ", "). */
  headers: Record<string, string>;
  /**
   * True when any hop dialled an address that was only reachable through
   * allowPrivate. Callers must not show such a response body to tenants.
   */
  privateTarget: boolean;
}

export type SafeRequestErrorReason =
  | 'INVALID_URL'
  | 'BLOCKED'
  | 'DNS'
  | 'TIMEOUT'
  | 'NETWORK'
  | 'TOO_MANY_REDIRECTS';

const PUBLIC_MESSAGES: Record<SafeRequestErrorReason, string> = {
  INVALID_URL: 'Webhook URL is invalid or uses an unsupported protocol',
  BLOCKED: 'Webhook URL targets a private/internal network address',
  DNS: 'Webhook host could not be resolved',
  TIMEOUT: 'Webhook request timed out',
  NETWORK: 'Webhook request failed (connection error)',
  TOO_MANY_REDIRECTS: 'Webhook URL redirected too many times',
};
const GENERIC_MESSAGE = 'Webhook request failed';

export class SafeRequestError extends Error {
  readonly reason: SafeRequestErrorReason;
  /** True when retrying cannot help (bad URL / forbidden destination). */
  readonly permanent: boolean;

  constructor(reason: SafeRequestErrorReason) {
    super(PUBLIC_MESSAGES[reason]);
    this.name = 'SafeRequestError';
    this.reason = reason;
    this.permanent = reason === 'INVALID_URL' || reason === 'BLOCKED';
  }
}

/** Safe-to-store, detail-free description of any delivery error. */
export function publicErrorMessage(err: unknown): string {
  return err instanceof SafeRequestError ? PUBLIC_MESSAGES[err.reason] : GENERIC_MESSAGE;
}

// ---------------------------------------------------------------------------
// Address classification
// ---------------------------------------------------------------------------

/** [network, prefixLength] pairs for IPv4 ranges that must never be dialled. */
const BLOCKED_V4: [string, number][] = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // CGNAT (RFC 6598)
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local / cloud metadata
  ['172.16.0.0', 12], // RFC 1918
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.88.99.0', 24], // 6to4 relay anycast
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved + 255.255.255.255 broadcast
];

function v4ToInt(ip: string): number {
  return ip.split('.').reduce((acc, part) => acc * 256 + Number(part), 0);
}

const BLOCKED_V4_INT = BLOCKED_V4.map(([base, bits]) => {
  const size = 2 ** (32 - bits);
  const start = v4ToInt(base);
  return [start, start + size - 1] as const;
});

function isBlockedV4(ip: string): boolean {
  const n = v4ToInt(ip);
  return BLOCKED_V4_INT.some(([start, end]) => n >= start && n <= end);
}

/** Parse an IPv6 address into 8 hextets; null when malformed. */
function parseV6(ip: string): number[] | null {
  if (!net.isIPv6(ip)) return null;
  let text = ip;
  // Rewrite a dotted-quad tail (`::ffff:1.2.3.4`) as two hextets.
  const lastColon = text.lastIndexOf(':');
  const tail = text.slice(lastColon + 1);
  if (tail.includes('.')) {
    const n = v4ToInt(tail);
    text = `${text.slice(0, lastColon + 1)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const toHextets = (s: string) => (s ? s.split(':').map((h) => parseInt(h, 16)) : []);
  const halves = text.split('::');
  const left = toHextets(halves[0] ?? '');
  const right = toHextets(halves[1] ?? '');
  const missing = 8 - left.length - right.length;
  if (missing < 0 || (halves.length === 1 && missing !== 0)) return null;
  return [...left, ...new Array<number>(missing).fill(0), ...right];
}

function isBlockedV6(ip: string): boolean {
  const h = parseV6(ip);
  if (!h) return true;
  const [h0 = 0, h1 = 0] = h;
  // ::/96 covers ::, ::1 and IPv4-compatible; ::ffff:0:0/96 is IPv4-mapped;
  // ::ffff:0:0:0/96 is SIIT. All embed (or are) non-routable targets.
  if (h.slice(0, 5).every((x) => x === 0)) {
    const h5 = h[5] ?? 0;
    if (h5 === 0 || h5 === 0xffff) return true;
  }
  if (h.slice(0, 4).every((x) => x === 0) && h[4] === 0xffff && h[5] === 0) return true;
  // Only global unicast (2000::/3) is eligible at all; this alone excludes
  // fc00::/7 unique-local, fe80::/10 link-local, fec0::/10, ff00::/8
  // multicast and 64:ff9b::/96 NAT64.
  if ((h0 & 0xe000) !== 0x2000) return true;
  if (h0 === 0x2002) return true; // 6to4 (embeds IPv4)
  if (h0 === 0x2001 && h1 === 0x0000) return true; // Teredo (embeds IPv4)
  if (h0 === 0x2001 && h1 === 0x0db8) return true; // documentation
  if (h0 === 0x2001 && h1 < 0x0200) return true; // IETF protocol assignments
  return false;
}

/**
 * True when `ip` must not be dialled. Accepts bracketed IPv6 and zone ids.
 * Anything that is not a well-formed IP literal is blocked (fail closed).
 */
export function isBlockedIp(ip: string): boolean {
  let candidate = ip.trim();
  if (candidate.startsWith('[') && candidate.endsWith(']')) candidate = candidate.slice(1, -1);
  const zone = candidate.indexOf('%');
  if (zone !== -1) candidate = candidate.slice(0, zone);
  if (net.isIPv4(candidate)) return isBlockedV4(candidate);
  if (net.isIPv6(candidate)) return isBlockedV6(candidate);
  return true;
}

// The allowlist can never open these, whatever the operator lists:
// "this network", loopback, link-local (cloud metadata), multicast and
// reserved/broadcast. For IPv6 it can only open unique-local fc00::/7, so no
// IPv4-embedding form (mapped, compatible, NAT64, 6to4, Teredo) gets through.
const NEVER_ALLOW_V4 = new net.BlockList();
NEVER_ALLOW_V4.addSubnet('0.0.0.0', 8, 'ipv4');
NEVER_ALLOW_V4.addSubnet('127.0.0.0', 8, 'ipv4');
NEVER_ALLOW_V4.addSubnet('169.254.0.0', 16, 'ipv4');
NEVER_ALLOW_V4.addSubnet('224.0.0.0', 4, 'ipv4');
NEVER_ALLOW_V4.addSubnet('240.0.0.0', 4, 'ipv4');
const ALLOWABLE_V6 = new net.BlockList();
ALLOWABLE_V6.addSubnet('fc00::', 7, 'ipv6');
const MIN_PREFIX = { ipv4: 8, ipv6: 32 } as const;

/**
 * Parses a comma-separated CIDR list (WEBHOOK_ALLOW_PRIVATE_CIDRS) into an
 * allowlist. Empty input → undefined (nothing allowed). Throws on a malformed
 * entry, a prefix shorter than /8 (IPv4) or /32 (IPv6), an IPv4 range in a
 * never-allowed block, or an IPv6 range outside fc00::/7, so a mistake fails
 * at startup instead of silently opening too much.
 */
export function parsePrivateAllowlist(value: string | undefined): net.BlockList | undefined {
  const entries = (value ?? '')
    .split(',')
    .map((e) => e.trim())
    .filter(Boolean);
  if (entries.length === 0) return undefined;
  const list = new net.BlockList();
  for (const entry of entries) {
    const invalid = () => new Error(`Invalid CIDR in private-address allowlist: "${entry}"`);
    const [addr = '', prefixRaw, ...rest] = entry.split('/');
    const family = net.isIPv4(addr) ? 'ipv4' : net.isIPv6(addr) ? 'ipv6' : null;
    if (!family || rest.length > 0) throw invalid();
    const max = family === 'ipv4' ? 32 : 128;
    if (prefixRaw !== undefined && !/^\d+$/.test(prefixRaw)) throw invalid();
    const prefix = prefixRaw === undefined ? max : Number(prefixRaw);
    if (prefix < MIN_PREFIX[family] || prefix > max) throw invalid();
    if (family === 'ipv4' && NEVER_ALLOW_V4.check(addr, 'ipv4')) throw invalid();
    if (family === 'ipv6' && !ALLOWABLE_V6.check(addr, 'ipv6')) throw invalid();
    list.addSubnet(addr, prefix, family);
  }
  return list;
}

function isAllowedPrivate(ip: string, allow: net.BlockList | undefined): boolean {
  if (!allow) return false;
  if (net.isIPv4(ip)) return !NEVER_ALLOW_V4.check(ip, 'ipv4') && allow.check(ip, 'ipv4');
  if (net.isIPv6(ip)) return ALLOWABLE_V6.check(ip, 'ipv6') && allow.check(ip, 'ipv6');
  return false;
}

function isDenied(ip: string, allow: net.BlockList | undefined): boolean {
  return isBlockedIp(ip) && !isAllowedPrivate(ip, allow);
}

// ---------------------------------------------------------------------------
// Request
// ---------------------------------------------------------------------------

async function defaultResolveHost(hostname: string): Promise<ResolvedAddress[]> {
  const records = await dns.promises.lookup(hostname, { all: true, verbatim: true });
  return records.map((r) => ({ address: r.address, family: r.family === 6 ? 6 : 4 }));
}

/** Labels that only look numeric are IPv4 in some parser or other: refuse. */
const NUMERIC_LABEL = /^(0x[0-9a-f]*|[0-9]+)$/i;

function parseTarget(rawUrl: string): { url: URL; hostname: string } {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new SafeRequestError('INVALID_URL');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new SafeRequestError('INVALID_URL');
  }
  let hostname = url.hostname;
  if (hostname.startsWith('[') && hostname.endsWith(']')) hostname = hostname.slice(1, -1);
  if (!hostname) throw new SafeRequestError('INVALID_URL');
  if (!net.isIP(hostname)) {
    const labels = hostname.replace(/\.$/, '').split('.');
    if (labels.every((l) => NUMERIC_LABEL.test(l))) throw new SafeRequestError('BLOCKED');
  }
  return { url, hostname };
}

async function resolveAndCheck(
  hostname: string,
  resolveHost: (hostname: string) => Promise<ResolvedAddress[]>,
  allow?: net.BlockList
): Promise<ResolvedAddress> {
  if (net.isIP(hostname)) {
    if (isDenied(hostname, allow)) throw new SafeRequestError('BLOCKED');
    return { address: hostname, family: net.isIPv6(hostname) ? 6 : 4 };
  }
  let addresses: ResolvedAddress[];
  try {
    addresses = await resolveHost(hostname);
  } catch {
    throw new SafeRequestError('DNS');
  }
  if (addresses.length === 0) throw new SafeRequestError('DNS');
  if (addresses.some((a) => isDenied(a.address, allow))) throw new SafeRequestError('BLOCKED');
  return addresses[0]!;
}

interface HopResult {
  status: number;
  location: string | undefined;
  body: string;
  truncated: boolean;
  headers: Record<string, string>;
}

function flatHeaders(raw: http.IncomingHttpHeaders): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(raw)) {
    if (v !== undefined) out[k] = Array.isArray(v) ? v.join(', ') : v;
  }
  return out;
}

function sendOnce(
  url: URL,
  hostname: string,
  dial: ResolvedAddress,
  method: string,
  headers: Record<string, string>,
  body: string | undefined,
  maxResponseBytes: number,
  signal: AbortSignal
): Promise<HopResult> {
  return new Promise<HopResult>((resolve, reject) => {
    const isHttps = url.protocol === 'https:';
    const outHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(headers)) {
      const lower = k.toLowerCase();
      if (lower === 'host' || lower === 'content-length' || lower === 'accept-encoding') continue;
      outHeaders[k] = v;
    }
    outHeaders.Host = url.host;
    outHeaders['Accept-Encoding'] = 'identity';
    if (body !== undefined) outHeaders['Content-Length'] = String(Buffer.byteLength(body));

    const requestOptions: https.RequestOptions = {
      // Pinned: connect to the checked IP, never re-resolve the name.
      host: dial.address,
      family: dial.family,
      port: url.port ? Number(url.port) : isHttps ? 443 : 80,
      path: `${url.pathname}${url.search}`,
      method,
      headers: outHeaders,
      agent: false,
      signal,
    };
    if (url.username || url.password) {
      requestOptions.auth = `${decodeURIComponent(url.username)}:${decodeURIComponent(url.password)}`;
    }
    // TLS: SNI + certificate verification against the original name.
    if (isHttps && !net.isIP(hostname)) requestOptions.servername = hostname;

    const req = (isHttps ? https : http).request(requestOptions, (res) => {
      const status = res.statusCode ?? 0;
      const location = res.headers.location;
      if (status >= 300 && status < 400 && location) {
        res.destroy();
        resolve({
          status,
          location,
          body: '',
          truncated: false,
          headers: flatHeaders(res.headers),
        });
        return;
      }
      const chunks: Buffer[] = [];
      let size = 0;
      let truncated = false;
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        const text = Buffer.concat(chunks).subarray(0, maxResponseBytes).toString('utf8');
        resolve({
          status,
          location: undefined,
          body: text.replaceAll('\u0000', ''),
          truncated,
          headers: flatHeaders(res.headers),
        });
      };
      res.on('data', (chunk: Buffer) => {
        if (settled) return;
        chunks.push(chunk);
        size += chunk.length;
        if (size > maxResponseBytes) {
          truncated = true;
          finish();
          res.destroy();
        }
      });
      res.on('end', finish);
      res.on('error', (err) => {
        if (settled) return;
        settled = true;
        reject(err);
      });
    });
    req.on('error', reject);
    req.end(body);
  });
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/**
 * Perform an HTTP request to a user-supplied URL with SSRF protection.
 * Resolves for any HTTP status; rejects with SafeRequestError otherwise.
 */
export async function safeRequest(
  rawUrl: string,
  options: SafeRequestOptions = {}
): Promise<SafeResponse> {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const maxResponseBytes = options.maxResponseBytes ?? RESPONSE_BODY_STORAGE_CAP;
  const maxRedirects = options.maxRedirects ?? 3;
  const resolveHost = options.resolveHost ?? defaultResolveHost;

  const controller = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  const deadline = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new SafeRequestError('TIMEOUT'));
    }, timeoutMs);
  });
  // Avoid an unhandled rejection if the deadline fires after we settle.
  deadline.catch(() => undefined);

  const run = async (): Promise<SafeResponse> => {
    let method = (options.method ?? 'GET').toUpperCase();
    let headers: Record<string, string> = { ...(options.headers ?? {}) };
    let body = options.body;
    let current = parseTarget(rawUrl);
    let privateTarget = false;

    for (let hop = 0; ; hop++) {
      const pinned = await resolveAndCheck(current.hostname, resolveHost, options.allowPrivate);
      if (isBlockedIp(pinned.address)) privateTarget = true;
      if (controller.signal.aborted) throw new SafeRequestError('TIMEOUT');
      const dial = options.dialAddress ? options.dialAddress(pinned) : pinned;

      let result: HopResult;
      try {
        result = await sendOnce(
          current.url,
          current.hostname,
          dial,
          method,
          headers,
          body,
          maxResponseBytes,
          controller.signal
        );
      } catch {
        if (controller.signal.aborted) throw new SafeRequestError('TIMEOUT');
        throw new SafeRequestError('NETWORK');
      }

      if (!REDIRECT_STATUSES.has(result.status) || result.location === undefined) {
        return {
          status: result.status,
          ok: result.status >= 200 && result.status < 300,
          body: result.body,
          truncated: result.truncated,
          url: current.url.toString(),
          headers: result.headers,
          privateTarget,
        };
      }

      if (hop >= maxRedirects) throw new SafeRequestError('TOO_MANY_REDIRECTS');

      let nextUrl: string;
      try {
        nextUrl = new URL(result.location, current.url).toString();
      } catch {
        throw new SafeRequestError('INVALID_URL');
      }
      const next = parseTarget(nextUrl);

      if (
        result.status === 303 ||
        ((result.status === 301 || result.status === 302) && method === 'POST')
      ) {
        if (method !== 'HEAD') method = 'GET';
        body = undefined;
        headers = Object.fromEntries(
          Object.entries(headers).filter(([k]) => k.toLowerCase() !== 'content-type')
        );
      }
      if (next.url.origin !== current.url.origin) {
        const contentType = Object.entries(headers).find(
          ([k]) => k.toLowerCase() === 'content-type'
        );
        headers = body !== undefined && contentType ? { [contentType[0]]: contentType[1] } : {};
      }
      current = next;
    }
  };

  try {
    return await Promise.race([run(), deadline]);
  } finally {
    clearTimeout(timer);
    controller.abort();
  }
}
