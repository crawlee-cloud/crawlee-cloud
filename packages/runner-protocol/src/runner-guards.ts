/**
 * Runner-side guards. Pure checks the runner applies to what the control
 * plane sends it, whoever signed it. They live here so both control planes
 * and the runner agree on them, and so they can be tested without Docker.
 */
import { UPDATE_HEALTH_DEADLINE_MS } from './constants.js';
import type { SealedJobSpec, ServerMessage } from './types.js';
import { ipKind, isRefusedAddress, normalizeHost } from './addresses.js';
import { MAX_ID_LENGTH } from './validate.js';
import { parseWelcomeFeatures } from './reports.js';

// ── Job spec hard refusals ─────────────────────────────────────────────────
//
// Allowlist, not denylist: a job spec may contain only the fields below, each
// with only the listed values. Anything else (unknown fields, other namespace
// modes, other security options) is refused, and the host builds the Docker
// request from the returned `vetted` spec only.

export interface JobSpecMount {
  /** Named volumes and tmpfs only. Bind mounts (host paths) are refused. */
  type: 'volume' | 'tmpfs';
  /** Volume name (no path separators). Absent for tmpfs. */
  source?: string;
  target: string;
}

/** The vetted container part of a job spec. Nothing outside this shape is accepted. */
export interface JobSpecContainer {
  /** `repo@sha256:<digest>`; a tag alone is refused. */
  image: string;
  /** Absent, `bridge` or `none`. */
  networkMode?: 'bridge' | 'none';
  /** Absent or `''` (Docker has no `private` PID mode; `''` is the private default). */
  pidMode?: '';
  /** Absent, `''`, `private` or `none`. */
  ipcMode?: '' | 'private' | 'none';
  mounts?: JobSpecMount[];
  /** Only `no-new-privileges` (or `no-new-privileges:true`). */
  securityOpt?: string[];
}

export type JobSpecRefusal =
  | 'not_an_object'
  | 'unknown_field'
  | 'privileged'
  | 'host_network'
  | 'host_pid'
  | 'host_ipc'
  | 'shared_namespace'
  | 'network_mode_not_allowed'
  | 'pid_mode_not_allowed'
  | 'ipc_mode_not_allowed'
  | 'host_mount'
  | 'docker_socket'
  | 'invalid_mount'
  | 'volume_not_allowed'
  | 'devices'
  | 'added_capabilities'
  | 'security_options'
  | 'image_not_pinned'
  | 'image_not_allowed';

export interface JobSpecCheck {
  ok: boolean;
  refusals: JobSpecRefusal[];
  /** The spec rebuilt from vetted fields only; present only when `ok`. */
  vetted?: JobSpecContainer;
  /** Names of refused unknown fields, for the run log. */
  unknownFields?: string[];
}

const DIGEST_REF = /^([^@\s]+)@sha256:[a-f0-9]{64}$/;

/** Repository part of a digest-pinned reference, or null if not pinned. */
export function pinnedRepository(image: string): string | null {
  const m = DIGEST_REF.exec(image);
  if (!m) return null;
  // Drop a tag in front of the digest (`repo:tag@sha256:...`), but keep a
  // registry port (`host:5000/repo`).
  const ref = m[1]!;
  const lastSlash = ref.lastIndexOf('/');
  const colon = ref.indexOf(':', lastSlash + 1);
  return colon === -1 ? ref : ref.slice(0, colon);
}

/** Allowlist entries are repositories, or prefixes ending in `/`. */
export function isImageAllowed(allowlist: readonly string[], image: string): boolean {
  const repo = pinnedRepository(image);
  if (repo === null) return false;
  return allowlist.some((entry) => (entry.endsWith('/') ? repo.startsWith(entry) : repo === entry));
}

const NETWORK_MODES = new Set(['bridge', 'none']);
const PID_MODES = new Set(['']);
const IPC_MODES = new Set(['', 'private', 'none']);
const SECURITY_OPTS = new Set(['no-new-privileges', 'no-new-privileges:true']);
/** Only one option is allowed anyway; this caps what a spec can make us copy. */
const MAX_SECURITY_OPTS = 16;
/** Fields with a dedicated refusal code; every other unknown field is `unknown_field`. */
const NAMED_FORBIDDEN: Record<string, JobSpecRefusal> = {
  privileged: 'privileged',
  devices: 'devices',
  capAdd: 'added_capabilities',
  binds: 'host_mount',
};
const KNOWN_FIELDS = new Set([
  'image',
  'networkMode',
  'pidMode',
  'ipcMode',
  'mounts',
  'securityOpt',
]);
const MOUNT_FIELDS = new Set(['type', 'source', 'target']);

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function checkMode(
  value: unknown,
  allowed: Set<string>,
  host: JobSpecRefusal,
  other: JobSpecRefusal,
  refusals: JobSpecRefusal[]
): void {
  if (value === undefined) return;
  if (typeof value === 'string' && allowed.has(value)) return;
  if (value === 'host') refusals.push(host);
  else if (typeof value === 'string' && value.startsWith('container:'))
    refusals.push('shared_namespace');
  else refusals.push(other);
}

export interface JobSpecPolicy {
  /**
   * Runner-chosen prefix for this run's volumes, e.g. `ccrun-<runId>-<epoch>-`. A
   * volume mount is accepted only if its name is the prefix followed by
   * letters and digits only, so a spec can't name the runner's own state,
   * spool or key volumes, or another run's volumes. Names only: the runner
   * must create the run's volumes itself before mounting them, and never
   * mount a matching volume it didn't create.
   * The prefix must end with `-`, `_` or `.`. Because the rest has no
   * separator, a name has exactly one possible prefix (everything up to its
   * last separator): `ccrun-a-` can't take `ccrun-a-b-data` from run `a-b`,
   * even when run IDs contain separators. Without a valid prefix, every
   * volume mount is refused.
   */
  volumePrefix?: string;
}

/**
 * Hard refusals, applied after the signature check and regardless of it: a
 * valid signature never makes these acceptable. `allowlist` is the runner's
 * local image allowlist and `policy` the runner's own volume naming, both
 * set by the runner; nothing from the control plane changes them. Takes
 * untrusted input; returns the vetted spec when it passes.
 */
export function checkJobSpec(
  input: unknown,
  allowlist: readonly string[],
  policy: JobSpecPolicy = {}
): JobSpecCheck {
  if (!isObj(input)) return { ok: false, refusals: ['not_an_object'] };
  const prefix =
    policy.volumePrefix !== undefined && /^[A-Za-z0-9][\w.-]*[-_.]$/.test(policy.volumePrefix)
      ? policy.volumePrefix
      : null;
  const refusals: JobSpecRefusal[] = [];
  const unknownFields: string[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (KNOWN_FIELDS.has(key)) continue;
    const named = Object.prototype.hasOwnProperty.call(NAMED_FORBIDDEN, key)
      ? NAMED_FORBIDDEN[key]
      : undefined;
    // An explicitly harmless value of a named field (privileged: false,
    // devices: []) is still a field we don't build from: drop it silently.
    const harmless = value === false || (Array.isArray(value) && value.length === 0);
    if (named !== undefined) {
      if (!harmless) refusals.push(named);
    } else {
      unknownFields.push(key);
      refusals.push('unknown_field');
    }
  }

  checkMode(input.networkMode, NETWORK_MODES, 'host_network', 'network_mode_not_allowed', refusals);
  checkMode(input.pidMode, PID_MODES, 'host_pid', 'pid_mode_not_allowed', refusals);
  checkMode(input.ipcMode, IPC_MODES, 'host_ipc', 'ipc_mode_not_allowed', refusals);

  const mounts: JobSpecMount[] = [];
  if (input.mounts !== undefined) {
    if (!Array.isArray(input.mounts)) refusals.push('invalid_mount');
    else {
      for (const m of input.mounts as unknown[]) {
        if (!isObj(m)) {
          refusals.push('invalid_mount');
          continue;
        }
        const source = m.source;
        if (m.type === 'bind') {
          refusals.push(
            typeof source === 'string' && /docker\.sock$/.test(source)
              ? 'docker_socket'
              : 'host_mount'
          );
          continue;
        }
        const extra = Object.keys(m).some((k) => !MOUNT_FIELDS.has(k));
        const target = m.target;
        const validTarget = typeof target === 'string' && target.startsWith('/');
        if (extra || !validTarget) {
          refusals.push('invalid_mount');
        } else if (
          m.type === 'volume' &&
          typeof source === 'string' &&
          /^[A-Za-z0-9][\w.-]*$/.test(source)
        ) {
          if (
            prefix === null ||
            !source.startsWith(prefix) ||
            !/^[A-Za-z0-9]+$/.test(source.slice(prefix.length))
          ) {
            refusals.push('volume_not_allowed');
          } else {
            mounts.push({ type: 'volume', source, target });
          }
        } else if (m.type === 'tmpfs' && source === undefined) {
          mounts.push({ type: 'tmpfs', target });
        } else {
          // Volume sources that look like paths are host mounts in disguise.
          refusals.push(
            typeof source === 'string' && source.includes('/') ? 'host_mount' : 'invalid_mount'
          );
        }
      }
    }
  }

  let securityOpt: string[] = [];
  if (input.securityOpt !== undefined) {
    if (
      !Array.isArray(input.securityOpt) ||
      input.securityOpt.length > MAX_SECURITY_OPTS ||
      !(input.securityOpt as unknown[]).every((o) => typeof o === 'string' && SECURITY_OPTS.has(o))
    ) {
      refusals.push('security_options');
    } else {
      securityOpt = (input.securityOpt as string[]).slice();
    }
  }

  const image = input.image;
  if (typeof image !== 'string' || pinnedRepository(image) === null)
    refusals.push('image_not_pinned');
  else if (!isImageAllowed(allowlist, image)) refusals.push('image_not_allowed');

  if (refusals.length > 0) {
    return { ok: false, refusals, ...(unknownFields.length ? { unknownFields } : {}) };
  }
  const vetted: JobSpecContainer = { image: image as string };
  if (input.networkMode !== undefined)
    vetted.networkMode = input.networkMode as JobSpecContainer['networkMode'];
  if (input.pidMode !== undefined) vetted.pidMode = input.pidMode as JobSpecContainer['pidMode'];
  if (input.ipcMode !== undefined) vetted.ipcMode = input.ipcMode as JobSpecContainer['ipcMode'];
  if (input.mounts !== undefined) vetted.mounts = mounts;
  if (input.securityOpt !== undefined) vetted.securityOpt = securityOpt;
  return { ok: true, refusals: [], vetted };
}

// ── Server message parsing ─────────────────────────────────────────────────

type FieldCheck = (v: unknown) => boolean;
const id: FieldCheck = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH;
const text: FieldCheck = (v) => typeof v === 'string' && v.length <= MAX_ID_LENGTH;
/** Epochs and sequence numbers start at 1; lease TTLs are positive. */
const positive: FieldCheck = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
/** `lease_revoked` echoes the epoch a runner claimed, which may be 0. */
const nonNegative: FieldCheck = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

/**
 * Longest sealed job spec the runner will look at (base64 chars of the ciphertext). The control plane seals at most
 * 3 MiB of those, so this leaves headroom; a spec that escapes heavily (a 256 KB input can seal to about 1.4 M
 * chars) must still get through.
 */
export const MAX_JOB_SPEC_CT_LENGTH = 4 * 1024 * 1024;
const b64 =
  (max: number): FieldCheck =>
  (v) =>
    typeof v === 'string' && v.length > 0 && v.length <= max && /^[A-Za-z0-9+/_-]+={0,2}$/.test(v);

/** The sealed job spec on an offer; only the four known fields are copied. */
function parseJobSpecEnvelope(v: unknown): SealedJobSpec | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const o = v as Record<string, unknown>;
  if (o.v !== 1) return null;
  if (!b64(64)(o.epk) || !b64(32)(o.iv) || !b64(MAX_JOB_SPEC_CT_LENGTH)(o.ct)) return null;
  return { v: 1, epk: o.epk as string, iv: o.iv as string, ct: o.ct as string };
}

/** A machine-readable refusal code: 1 to 64 characters. */
const shortCode: FieldCheck = (v) => typeof v === 'string' && v.length > 0 && v.length <= 64;
/** A human-readable message: at most 4096 characters. */
const longText: FieldCheck = (v) => typeof v === 'string' && v.length <= 4096;

const SERVER_MESSAGE_FIELDS: Record<ServerMessage['type'], Record<string, FieldCheck>> = {
  offer: { runId: id, epoch: positive, leaseTtlMs: positive },
  lease_revoked: { runId: id, epoch: nonNegative, reason: text },
  abort: { runId: id, epoch: positive, reason: (v) => v === 'user' || v === 'timeout' },
  metamorph: { runId: id, epoch: positive, n: positive },
  reboot: { runId: id, epoch: positive, n: positive },
  ack: { runId: id, seq: positive },
  queue_opened: { runId: id, queueName: id },
  queue_refused: { runId: id, queueName: id, code: shortCode, message: longText },
  drain: {},
  resume: {},
  welcome: {},
};

/**
 * Parse a control-plane message on the runner. The vocabulary is closed: no
 * message can change the image allowlist, the signing identity or the hard
 * refusals, and anything outside it is dropped.
 */
export function parseServerMessage(
  input: unknown
): { ok: true; message: ServerMessage } | { ok: false; error: string } {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) {
    return { ok: false, error: 'message must be an object' };
  }
  const o = input as Record<string, unknown>;
  const type = o.type;
  if (
    typeof type !== 'string' ||
    !Object.prototype.hasOwnProperty.call(SERVER_MESSAGE_FIELDS, type)
  ) {
    // Never coerce an untrusted value to a string: it may throw.
    return {
      ok: false,
      error:
        typeof type === 'string'
          ? `unknown server message type: ${type.slice(0, MAX_ID_LENGTH)}`
          : 'server message type must be a string',
    };
  }
  const fields = SERVER_MESSAGE_FIELDS[type as ServerMessage['type']];
  const out: Record<string, unknown> = { type };
  for (const [field, check] of Object.entries(fields)) {
    if (!check(o[field])) return { ok: false, error: `${type}: invalid field "${field}"` };
    out[field] = o[field];
  }
  if ((type === 'offer' || type === 'metamorph') && o.jobSpec !== undefined) {
    const env = parseJobSpecEnvelope(o.jobSpec);
    if (!env) return { ok: false, error: `${type}: invalid field "jobSpec"` };
    out.jobSpec = env;
  }
  // A metamorph without its new spec is meaningless: the runner has nothing to run.
  if (type === 'metamorph' && out.jobSpec === undefined) {
    return { ok: false, error: 'metamorph: missing field "jobSpec"' };
  }
  if (type === 'queue_opened' && o.hosted !== undefined && o.hosted !== null) {
    // hosted absent, false or null is a local open. A host that keeps the
    // queue itself says hosted:true and names the storage to use.
    if (o.hosted === true) {
      if (!id(o.queueId)) {
        return { ok: false, error: 'queue_opened: hosted needs hosted:true and a queueId' };
      }
      out.hosted = true;
      out.queueId = o.queueId;
    } else if (o.hosted !== false) {
      return { ok: false, error: 'queue_opened: hosted must be true, false or absent' };
    }
  }
  if (type === 'welcome') {
    // optional; a malformed list is dropped, never fatal
    const features = parseWelcomeFeatures(o.features);
    if (features) out.features = features;
  }
  // Only the known fields are copied: extra fields never reach the runner.
  return { ok: true, message: out as unknown as ServerMessage };
}

// ── Self-update rollback ───────────────────────────────────────────────────

export type UpdateDecision = 'keep' | 'wait' | 'rollback';

/**
 * After switching to a new runner image: keep it once it reports healthy,
 * roll back to the previous image if it isn't healthy within 5 minutes (or
 * its health check failed outright).
 */
export function decideUpdate(input: {
  switchedAt: number;
  now: number;
  healthyAt?: number | null;
  healthCheckFailed?: boolean;
  deadlineMs?: number;
}): UpdateDecision {
  const deadline = input.switchedAt + (input.deadlineMs ?? UPDATE_HEALTH_DEADLINE_MS);
  // Only a report about the new image counts: after the switch, on time, and
  // not from the future.
  const h = input.healthyAt;
  if (h != null && h >= input.switchedAt && h <= Math.min(input.now, deadline)) return 'keep';
  if (input.healthCheckFailed === true) return 'rollback';
  return input.now >= deadline ? 'rollback' : 'wait';
}

// ── Job spec proxy ─────────────────────────────────────────────────────────
//
// The optional `proxy` field of a job spec, a sibling of `container`. The runner
// serves the run's traffic through a gateway of its own: `direct` sends it out
// from the runner's own address, `upstream` through one of the listed proxies.
// Strict like the container part: only these keys, only these values.

/** The vetted proxy part of a job spec. */
export interface JobSpecProxy {
  mode: 'direct' | 'upstream' | 'apify';
  /** `upstream` mode only: 1 to {@link MAX_PROXY_UPSTREAMS} proxy URLs (http, https or socks5). */
  upstreams?: string[];
  /**
   * `apify` mode only: the account's own Apify Proxy password. It lives in the sealed spec and in the runner's
   * memory; the Actor container never sees it. After a check it is always accompanied by `hostname` and `port`.
   */
  apifyPassword?: string;
  /** `apify` mode only: {@link DEFAULT_APIFY_PROXY_HOST} unless the runner was told otherwise (see the check). */
  hostname?: string;
  /** `apify` mode only: {@link DEFAULT_APIFY_PROXY_PORT} unless the runner was told otherwise. */
  port?: number;
}

export const DEFAULT_APIFY_PROXY_HOST = 'proxy.apify.com';
export const DEFAULT_APIFY_PROXY_PORT = 8000;
export const MAX_APIFY_PASSWORD_LENGTH = 200;

/** Printable ASCII, 1..200, and no `:` `@` or whitespace (it goes into Basic auth and a proxy URL). */
export function isApifyProxyPassword(v: unknown): v is string {
  return (
    typeof v === 'string' &&
    /^[\x21-\x7e]+$/.test(v) &&
    v.length <= MAX_APIFY_PASSWORD_LENGTH &&
    !/[:@]/.test(v)
  );
}

export interface ApifyUpstreamOverride {
  hostname: string;
  port: number;
}

export type JobSpecProxyRefusal =
  | 'not_an_object'
  | 'unknown_field'
  | 'proxy_mode'
  | 'proxy_upstreams'
  | 'proxy_upstream_url'
  | 'proxy_apify_password'
  | 'proxy_apify_host';

export const MAX_PROXY_UPSTREAMS = 50;
export const MAX_PROXY_URL_LENGTH = 2048;
const PROXY_FIELDS = new Set(['mode', 'upstreams']);
const APIFY_PROXY_FIELDS = new Set(['mode', 'apifyPassword', 'hostname', 'port']);
const PROXY_PROTOCOLS = new Set(['http:', 'https:', 'socks5:']);

/** The WHATWG URL parser (Node, browsers, Workers): the same one the runner's gateway parses upstreams with. */
interface ParsedUrl {
  protocol: string;
  username: string;
  password: string;
  hostname: string;
  port: string;
  pathname: string;
  search: string;
  hash: string;
}
const WhatwgUrl = (globalThis as unknown as { URL: new (s: string) => ParsedUrl }).URL;

/** Userinfo as the URL parser leaves it: unreserved characters and percent escapes only. */
const USERINFO_RAW = /^(?:[A-Za-z0-9._~+-]|%[0-9A-Fa-f]{2})*$/;
/** `{session}` and `{country}`, filled in by the gateway; any other brace is refused. */
const PLACEHOLDERS = /\{session\}|\{country\}/g;

function userinfoOk(raw: string, isUser: boolean): boolean {
  if (!USERINFO_RAW.test(raw)) return false;
  let decoded: string;
  try {
    decoded = decodeURIComponent(raw);
  } catch {
    return false;
  }
  // printable ASCII only once decoded: no control characters, CR/LF, whitespace or DEL, and nothing past ASCII
  // either (C1 controls such as NEL, U+2028, U+2029, a BOM), which some readers treat as line ends or drop
  for (let i = 0; i < decoded.length; i++) {
    const c = decoded.charCodeAt(i);
    if (c <= 0x20 || c >= 0x7f) return false;
  }
  if (/[{}]/.test(decoded.replace(PLACEHOLDERS, ''))) return false;
  // a colon in the user name would split differently in Basic auth
  if (isUser && decoded.includes(':')) return false;
  return true;
}

/**
 * A host an upstream may name: a public IP literal, or a qualified DNS name (at least two labels, the last one not
 * numeric). Refused: loopback, private, link-local, ULA and unspecified literals, `localhost`, and single-label
 * names, which only mean something on the runner's own network. A name can still resolve to such an address: the
 * gateway checks the resolved address of the upstream when it connects.
 */
export function isProxyUpstreamHost(hostname: string): boolean {
  const h = normalizeHost(hostname);
  if (!h || h.length > 253) return false;
  if (ipKind(h) !== 0) return !isRefusedAddress(h);
  if (h.includes(':')) return false;
  const labels = h.split('.');
  if (labels.length < 2) return false;
  if (!labels.every((l) => /^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$/.test(l))) return false;
  const tld = labels[labels.length - 1] ?? '';
  if (!/^[a-z]/.test(tld)) return false; // `127.1`, `0x7f.1` and other numeric forms
  if (tld === 'localhost' || h === 'localhost') return false;
  return true;
}

/**
 * A proxy URL the runner can use: http, https or socks5, a public host (see {@link isProxyUpstreamHost}), optional
 * credentials (which may hold `{session}` and `{country}`), and nothing after the authority but an optional `/`.
 * Parsed with the WHATWG parser, the same as the gateway, so the two cannot read it differently. Never echoes the
 * URL: it holds credentials.
 */
export function isProxyUpstreamUrl(v: unknown): v is string {
  if (typeof v !== 'string' || v.length === 0 || v.length > MAX_PROXY_URL_LENGTH) return false;
  // printable ASCII only, and no backslash (special schemes read it as a slash, others do not)
  if (!/^[\x21-\x7e]+$/.test(v) || v.includes('\\')) return false;
  // Before parsing, the raw string must already have the plain shape `scheme://[userinfo@]host[:port][/]`: only the
  // characters that shape needs, one `@` at most, and no path but a final `/`. The parser would otherwise accept and
  // rewrite what a different reader could split differently (`u@x@host`, `/%2e%2e`, an empty `?` or `#`).
  if (!/^[A-Za-z0-9._~%+\-:/@[\]{}]+$/.test(v)) return false;
  if (v.indexOf('@') !== v.lastIndexOf('@')) return false;
  const sep = v.indexOf('://');
  if (sep < 1) return false;
  const rest = v.slice(sep + 3);
  const slash = rest.indexOf('/');
  if (slash !== -1 && slash !== rest.length - 1) return false;
  let u: ParsedUrl;
  try {
    u = new WhatwgUrl(v);
  } catch {
    return false;
  }
  if (!PROXY_PROTOCOLS.has(u.protocol)) return false;
  if (u.search || u.hash || (u.pathname !== '' && u.pathname !== '/')) return false;
  if (!userinfoOk(u.username, true) || !userinfoOk(u.password, false)) return false;
  if (u.port !== '' && (Number(u.port) < 1 || Number(u.port) > 65535)) return false;
  return isProxyUpstreamHost(u.hostname);
}

export interface JobSpecProxyCheck {
  ok: boolean;
  refusals: JobSpecProxyRefusal[];
  /** Rebuilt from vetted fields only; present only when `ok`. */
  vetted?: JobSpecProxy;
}

/**
 * Checks the `proxy` field of a job spec (call it only when the field is
 * present). Refusals are codes only: they are logged and sent to the control
 * plane, and an upstream URL or an Apify Proxy password is a credential.
 *
 * `apify` mode names the proxy host and port only to be explicit: the only accepted ones are the defaults
 * (`proxy.apify.com:8000`). A runner started with an explicit override (`RUNNER_APIFY_PROXY_HOST`, for tests and
 * local setups) passes it as `opts.apifyUpstream`: the spec may then name the override as well, and a vetted
 * spec always carries the host and port the gateway must connect to, which is the override when there is one.
 */
export function checkJobSpecProxy(
  input: unknown,
  opts: { apifyUpstream?: ApifyUpstreamOverride | null } = {}
): JobSpecProxyCheck {
  if (!isObj(input)) return { ok: false, refusals: ['not_an_object'] };
  const refusals: JobSpecProxyRefusal[] = [];
  const mode = input.mode;
  const fields = mode === 'apify' ? APIFY_PROXY_FIELDS : PROXY_FIELDS;
  if (Object.keys(input).some((k) => !fields.has(k))) refusals.push('unknown_field');
  if (mode !== 'direct' && mode !== 'upstream' && mode !== 'apify') refusals.push('proxy_mode');
  const ups = input.upstreams;
  if (mode === 'direct' && ups !== undefined) refusals.push('proxy_upstreams');
  if (mode === 'upstream') {
    if (!Array.isArray(ups) || ups.length < 1 || ups.length > MAX_PROXY_UPSTREAMS)
      refusals.push('proxy_upstreams');
    else if (!ups.every(isProxyUpstreamUrl)) refusals.push('proxy_upstream_url');
  }
  let apify: { hostname: string; port: number } | null = null;
  if (mode === 'apify') {
    if (!isApifyProxyPassword(input.apifyPassword)) refusals.push('proxy_apify_password');
    const ov = opts.apifyUpstream ?? null;
    // an explicit null is a malformed spec, not an absent field
    const host = input.hostname === undefined ? DEFAULT_APIFY_PROXY_HOST : input.hostname;
    const port = input.port === undefined ? DEFAULT_APIFY_PROXY_PORT : input.port;
    const isDefault = host === DEFAULT_APIFY_PROXY_HOST && port === DEFAULT_APIFY_PROXY_PORT;
    const isOverride = ov !== null && host === ov.hostname && port === ov.port;
    if (!isDefault && !isOverride) refusals.push('proxy_apify_host');
    else apify = ov ?? { hostname: DEFAULT_APIFY_PROXY_HOST, port: DEFAULT_APIFY_PROXY_PORT };
  }
  if (refusals.length) return { ok: false, refusals };
  if (mode === 'apify' && apify)
    return {
      ok: true,
      refusals: [],
      vetted: {
        mode: 'apify',
        apifyPassword: input.apifyPassword as string,
        hostname: apify.hostname,
        port: apify.port,
      },
    };
  return {
    ok: true,
    refusals: [],
    vetted:
      mode === 'upstream'
        ? { mode: 'upstream', upstreams: [...(ups as string[])] }
        : { mode: 'direct' },
  };
}
