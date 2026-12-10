/**
 * Runner-side guards. Pure checks the runner applies to what the control
 * plane sends it, whoever signed it. They live here so both control planes
 * and the runner agree on them, and so they can be tested without Docker.
 */
import { UPDATE_HEALTH_DEADLINE_MS } from './constants.js';
import type { ServerMessage } from './types.js';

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
  /** Absent, `''` or `private`. */
  pidMode?: '' | 'private';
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
const PID_MODES = new Set(['', 'private']);
const IPC_MODES = new Set(['', 'private', 'none']);
const SECURITY_OPTS = new Set(['no-new-privileges', 'no-new-privileges:true']);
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
   * Runner-chosen prefix for this run's volumes, e.g. `ccrun-<runId>-`. A
   * volume mount is accepted only if its name starts with it (and has
   * something after it), so a spec can't mount the runner's own state, spool
   * or key volumes, another run's volumes, or any pre-existing volume. The
   * prefix must end with `-`, `_` or `.`, so `run-ab-` can't match
   * `run-abc-...`. Without a valid prefix, every volume mount is refused.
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
          if (prefix === null || !source.startsWith(prefix) || source.length === prefix.length) {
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

  const securityOpt: string[] = [];
  if (input.securityOpt !== undefined) {
    if (
      !Array.isArray(input.securityOpt) ||
      !(input.securityOpt as unknown[]).every((o) => typeof o === 'string' && SECURITY_OPTS.has(o))
    ) {
      refusals.push('security_options');
    } else {
      securityOpt.push(...(input.securityOpt as string[]));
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

const SERVER_MESSAGE_FIELDS: Record<ServerMessage['type'], Record<string, 'string' | 'number'>> = {
  offer: { runId: 'string', epoch: 'number', leaseTtlMs: 'number' },
  lease_revoked: { runId: 'string', epoch: 'number', reason: 'string' },
  abort: { runId: 'string', epoch: 'number', reason: 'string' },
  ack: { runId: 'string', seq: 'number' },
  queue_opened: { runId: 'string', queueName: 'string' },
  drain: {},
  resume: {},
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
    return { ok: false, error: `unknown server message type: ${String(type)}` };
  }
  const fields = SERVER_MESSAGE_FIELDS[type as ServerMessage['type']];
  const out: Record<string, unknown> = { type };
  for (const [field, kind] of Object.entries(fields)) {
    if (typeof o[field] !== kind) return { ok: false, error: `${type}: invalid field "${field}"` };
    out[field] = o[field];
  }
  if (type === 'abort' && out.reason !== 'user' && out.reason !== 'timeout') {
    return { ok: false, error: 'abort: invalid field "reason"' };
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
  if (input.healthyAt != null && input.healthyAt <= deadline) return 'keep';
  if (input.healthCheckFailed === true) return 'rollback';
  return input.now >= deadline ? 'rollback' : 'wait';
}
