import { MAX_TIMER_MS } from './constants.js';
import type { Message } from './types.js';

/** Longest ID (run, runner, connection, instance, queue, status, reason). */
export const MAX_ID_LENGTH = 256;
/** Longest status message a runner may send. */
export const MAX_STATUS_MESSAGE_LENGTH = 4096;
/** Most labels, and most lease claims, in one message. */
export const MAX_LIST_LENGTH = 1024;

type Check = (v: unknown) => boolean;

// IDs become record keys: refuse the one key that would reach the prototype.
const str: Check = (v) =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH && v !== '__proto__';
const message: Check = (v) => typeof v === 'string' && v.length <= MAX_STATUS_MESSAGE_LENGTH;
const int: Check = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
/** A delay the host can schedule: larger ones would fire at once (see MAX_TIMER_MS). */
const timerMs: Check = (v) => int(v) && (v as number) <= MAX_TIMER_MS;
// State-change sequence numbers start at 1 (lastSeq starts at 0).
const seq: Check = (v) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 1;
const strArr: Check = (v) => Array.isArray(v) && v.length <= MAX_LIST_LENGTH && v.every(str);
// An epoch or life floor from the host: bounded so epoch + 2 stays a safe integer.
const floor: Check = (v) => int(v) && (v as number) <= 2 ** 52;
const opt =
  (c: Check): Check =>
  (v) =>
    v === undefined || c(v);
const nullable =
  (c: Check): Check =>
  (v) =>
    v === null || c(v);
const obj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const capacity: Check = (v) => obj(v) && int(v.slots) && int(v.memoryMb);
// What a runner can do beyond the base protocol. Only a known capability's value is checked (a boolean); keys
// this version does not know are allowed, so a newer runner can sign in to an older host.
const capabilities: Check = (v) =>
  obj(v) &&
  (v.proxyGateway === undefined || typeof v.proxyGateway === 'boolean') &&
  (v.apifyProxy === undefined || typeof v.apifyProxy === 'boolean') &&
  (v.metamorph === undefined || typeof v.metamorph === 'boolean') &&
  (v.reboot === undefined || typeof v.reboot === 'boolean');
const claims: Check = (v) =>
  Array.isArray(v) &&
  v.length <= MAX_LIST_LENGTH &&
  v.every((c) => obj(c) && str(c.runId) && int(c.epoch));
const timer: Check = (v) => {
  if (!obj(v)) return false;
  if (v.kind === 'offline') return str(v.runnerId);
  return (
    (v.kind === 'offer' || v.kind === 'lease' || v.kind === 'grace' || v.kind === 'run_timeout') &&
    str(v.runId)
  );
};
const reportedStatus: Check = (v) =>
  v === 'RUNNING' || v === 'SUCCEEDED' || v === 'FAILED' || v === 'ABORTED' || v === 'TIMED_OUT';

const conn = { runnerId: str, connectionId: str };

/** Exported from this module only (not the package index) so tests can generate their tables from every type. */
export const SHAPES: Record<Message['type'], Record<string, Check>> = {
  'api.create_run': {
    runId: str,
    memoryMb: opt(int),
    labels: opt(strArr),
    timeoutMs: opt(nullable(timerMs)),
    maxRetriesOnLost: opt(int),
    retryOf: opt(str),
    attempt: opt(int),
    lineageId: opt(str),
  },
  'api.resurrect_run': {
    runId: str,
    timeoutMs: opt(nullable(timerMs)),
    labels: opt(strArr),
    maxRetriesOnLost: opt(int),
    memoryMb: opt(int),
    minEpoch: opt(floor),
    minLife: opt((v) => floor(v) && (v as number) >= 1),
    attempt: opt(int),
    retryOf: opt(str),
    lineageId: opt(str),
    clearUnrecoverable: opt((v) => typeof v === 'boolean'),
  },
  'api.metamorph': { runId: str },
  'api.reboot': { runId: str },
  'api.abort': { runId: str },
  'api.set_status': { runId: str, status: str },
  'api.drain': { runnerId: str },
  'api.resume': { runnerId: str },
  'api.release_queue': { queueName: str },
  'host.runner_enrolled': { runnerId: str },
  'host.runner_removed': { runnerId: str },
  'host.mark_unrecoverable': { runId: str, reason: message },
  'host.prune_runs': {
    finishedBefore: int,
    includePendingRetries: opt((v) => typeof v === 'boolean'),
  },
  'runner.hello': {
    ...conn,
    instanceId: str,
    capacity,
    labels: strArr,
    exclusiveLabels: opt(strArr),
    leases: claims,
    capabilities: opt(capabilities),
  },
  'runner.ping': conn,
  'runner.metrics': { ...conn, capacity: opt(capacity), leases: claims },
  'runner.accept': { ...conn, runId: str, epoch: int },
  'runner.decline': { ...conn, runId: str, epoch: int },
  'runner.run_status': {
    ...conn,
    runId: str,
    epoch: int,
    seq,
    status: reportedStatus,
    statusMessage: opt(message),
    reportedAt: opt((v) => typeof v === 'number'),
  },
  'runner.metamorphed': { ...conn, runId: str, epoch: int, n: seq },
  'runner.rebooted': { ...conn, runId: str, epoch: int, n: seq },
  'runner.drained': conn,
  'runner.queue_open': { ...conn, runId: str, epoch: int, queueName: str },
  'runner.disconnected': conn,
  'timer.fired': { timer },
};

/**
 * Structural check of an untrusted message. Returns an error string, or null
 * when the message is well formed. Unknown extra fields are allowed.
 */
export function validateMessage(input: unknown): string | null {
  if (!obj(input)) return 'message must be an object';
  const type = input.type;
  if (typeof type !== 'string' || !Object.prototype.hasOwnProperty.call(SHAPES, type)) {
    // Never coerce an untrusted value to a string: it may throw.
    return typeof type === 'string'
      ? `unknown message type: ${type.slice(0, MAX_ID_LENGTH)}`
      : 'message type must be a string';
  }
  const shape = SHAPES[type as Message['type']];
  for (const [field, check] of Object.entries(shape)) {
    if (!check(input[field])) return `${type}: invalid or missing field "${field}"`;
  }
  if (type === 'runner.hello' && input.exclusiveLabels !== undefined) {
    // Both passed their checks above.
    const labels = new Set(input.labels as string[]);
    if (!(input.exclusiveLabels as string[]).every((l) => labels.has(l)))
      return `${type}: every entry of "exclusiveLabels" must be in "labels"`;
  }
  return null;
}

export function isMessage(input: unknown): input is Message {
  return validateMessage(input) === null;
}
