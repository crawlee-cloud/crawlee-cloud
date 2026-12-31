import { APIFY_STATUS, parseRequestedStatus } from './apify.js';
import {
  DEFAULT_LOST_GRACE_MS,
  KEY_SWAP_WINDOW_MS,
  LEASE_TTL_MS,
  MAX_TIMER_MS,
  OFFER_TIMEOUT_MS,
  OFFLINE_AFTER_MS,
  STOP_TIMEOUT_MS,
  UNHEALTHY_AFTER_MS,
} from './constants.js';
import { lastSignOfLife } from './health.js';
import { DEFAULT_RUN_SHARD_COUNT, runShardIndex } from './runs.js';
import { canTransition, isTerminal, SLOT_USING_STATUSES } from './transitions.js';
import type {
  Effect,
  LeaseClaim,
  Message,
  Observations,
  ProtocolConfig,
  ProtocolState,
  Rejection,
  RejectionCode,
  RunRecord,
  RunTimerKind,
  RunStatus,
  RunnerRecord,
  ServerMessage,
  StepResult,
  TerminalRunStatus,
  TimerRef,
  WebhookEventType,
} from './types.js';
import { validateMessage } from './validate.js';

export const DEFAULT_CONFIG: Readonly<ProtocolConfig> = {
  offerTimeoutMs: OFFER_TIMEOUT_MS,
  leaseTtlMs: LEASE_TTL_MS,
  lostGraceMs: DEFAULT_LOST_GRACE_MS,
  runnerLeaseGraceMs: 900_000,
  unhealthyAfterMs: UNHEALTHY_AFTER_MS,
  offlineAfterMs: OFFLINE_AFTER_MS,
  keySwapWindowMs: KEY_SWAP_WINDOW_MS,
  stopTimeoutMs: STOP_TIMEOUT_MS,
};

/**
 * Bounds that keep every deadline strictly after `now`: `now` is at most the
 * latest valid Date (8.64e15 ms) and a timer at most 2^31 - 1 ms (setTimeout's
 * own limit, ~24.8 days), so `now + timer` stays far below 2^53 and is exact.
 */
export const MAX_NOW_MS = 8.64e15;
/** Timers that must move time forward (a zero offer timeout would re-offer forever). */
const POSITIVE_CONFIG = [
  'offerTimeoutMs',
  'leaseTtlMs',
  'unhealthyAfterMs',
  'offlineAfterMs',
  'stopTimeoutMs',
] as const;
const NON_NEGATIVE_CONFIG = ['lostGraceMs', 'runnerLeaseGraceMs', 'keySwapWindowMs'] as const;

/**
 * An empty state. Unlike `step`, this throws (`RangeError`) on an invalid
 * configuration, so a bad config fails at startup rather than at dispatch.
 */
export function createState(config: Partial<ProtocolConfig> = {}): ProtocolState {
  const merged: ProtocolConfig = { ...DEFAULT_CONFIG, ...config };
  for (const key of POSITIVE_CONFIG) {
    const v = merged[key];
    if (!Number.isSafeInteger(v) || v <= 0 || v > MAX_TIMER_MS) {
      throw new RangeError(
        `${key} must be an integer in 1..${MAX_TIMER_MS} (ms), got ${String(v)}`
      );
    }
  }
  for (const key of NON_NEGATIVE_CONFIG) {
    const v = merged[key];
    if (!Number.isSafeInteger(v) || v < 0 || v > MAX_TIMER_MS) {
      throw new RangeError(
        `${key} must be an integer in 0..${MAX_TIMER_MS} (ms), got ${String(v)}`
      );
    }
  }
  return {
    version: 1,
    config: merged,
    runShards: {},
    runShardCount: DEFAULT_RUN_SHARD_COUNT,
    queued: {},
    active: [],
    runners: {},
    namedQueues: {},
    nextOrder: 0,
    lineageStamped: true,
  };
}

const TERMINAL_WEBHOOK: Record<TerminalRunStatus, WebhookEventType> = {
  SUCCEEDED: 'ACTOR.RUN.SUCCEEDED',
  FAILED: 'ACTOR.RUN.FAILED',
  ABORTED: 'ACTOR.RUN.ABORTED',
  TIMED_OUT: 'ACTOR.RUN.TIMED_OUT',
};

/**
 * Stable webhook event IDs: one created event per run, and exactly one terminal
 * event per life (life 0 is the original run; each resurrect starts the next).
 */
export const webhookEventId = {
  created: (runId: string) => `${runId}:created`,
  terminal: (runId: string, life = 0) =>
    life === 0 ? `${runId}:terminal` : `${runId}:terminal:${life}`,
  resurrected: (runId: string, life: number) => `${runId}:resurrected:${life}`,
};

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

class InvariantError extends Error {}

type IndexName = 'queued' | 'active';

/** Which index a run with this status belongs to (finished runs: none). */
function indexFor(status: RunStatus): IndexName | null {
  if (status === 'QUEUED') return 'queued';
  return isTerminal(status) ? null : 'active';
}

/**
 * Requirement class of a run: runs with the same memory and labels fit the
 * same runners. The queue is grouped by it so dispatch looks at one run per
 * class rather than every queued run.
 */
export function requirementClass(run: Pick<RunRecord, 'memoryMb' | 'labels'>): string {
  return JSON.stringify([run.memoryMb, [...new Set(run.labels)].sort()]);
}

interface Outcome {
  rejection?: Rejection;
  duplicate?: true;
}

const reject = (code: RejectionCode, message: string, extra: Partial<Rejection> = {}): Outcome => ({
  rejection: { code, message, ...extra },
});

/**
 * One step's working copy. Copy-on-write: records are copied the first time
 * they are written, so the input state is never mutated and unchanged
 * records keep their identity.
 */
class Tx {
  readonly effects: Effect[] = [];
  readonly config: ProtocolConfig;
  private shards: Record<string, Record<string, RunRecord>>;
  private shardsCopied = false;
  private readonly ownShards = new Set<number>();
  private runners: Record<string, RunnerRecord>;
  private queues: Record<string, string>;
  private nextOrder: number;
  private active: string[];
  private ownActive = false;
  private queued: Record<string, string[]>;
  private queuedCopied = false;
  private readonly ownQueued = new Set<string>();
  private readonly ownRuns = new Set<string>();
  private readonly ownRunners = new Set<string>();
  private changed = false;

  constructor(
    private readonly base: ProtocolState,
    readonly now: number,
    readonly pings: Record<string, number>
  ) {
    // A state saved by an older version may lack newer keys: backfill once, here.
    this.config = { ...DEFAULT_CONFIG, ...base.config };
    this.shards = base.runShards;
    this.runners = base.runners;
    this.queues = base.namedQueues;
    this.nextOrder = base.nextOrder;
    this.active = base.active;
    this.queued = base.queued;
  }

  // ── records ──────────────────────────────────────────────────────────

  private shardKey(id: string): number {
    return runShardIndex(id, this.base.runShardCount);
  }

  run(id: string): RunRecord | undefined {
    // Shard keys are integers: no inherited property can answer for one.
    const shard = this.shards[this.shardKey(id)];
    return shard !== undefined && has(shard, id) ? shard[id] : undefined;
  }

  /** The shard holding `id`, copied (with the shard map) on first write. */
  private writableShard(id: string): Record<string, RunRecord> {
    const key = this.shardKey(id);
    if (!this.shardsCopied) {
      this.shards = { ...this.shards };
      this.shardsCopied = true;
    }
    if (!this.ownShards.has(key)) {
      const current = this.shards[key];
      this.shards[key] = current !== undefined ? { ...current } : {};
      this.ownShards.add(key);
    }
    this.changed = true;
    return this.shards[key]!;
  }

  runner(id: string): RunnerRecord | undefined {
    return has(this.runners, id) ? this.runners[id] : undefined;
  }

  /** Every run: a full scan, for rare host messages only (prune). */
  allRuns(): RunRecord[] {
    // No spread: a shard has no size limit, and spreading a huge one throws.
    const out: RunRecord[] = [];
    for (const shard of Object.values(this.shards)) {
      for (const run of Object.values(shard)) out.push(run);
    }
    return out;
  }

  /** Runs this step marked `retryPending` (their `create_retry_run` is in this step's effects). */
  readonly freshRetries = new Set<string>();
  /** Shards a deletion touched: checked for emptiness once, in `finish`. */
  private readonly maybeEmpty = new Set<number>();

  /** Requirement classes with queued runs. */
  queuedClasses(): string[] {
    return Object.keys(this.queued);
  }

  /** QUEUED run IDs of one class, FIFO (live: re-read after a status change). */
  queuedIn(cls: string): readonly string[] {
    return has(this.queued, cls) ? this.queued[cls]! : [];
  }

  /** Unfinished non-QUEUED run IDs (LEASED … LOST), in order. Copy before mutating loops. */
  activeIds(): readonly string[] {
    return this.active;
  }

  private writableList(name: IndexName, run: RunRecord): string[] {
    this.changed = true;
    if (name === 'active') {
      if (!this.ownActive) {
        this.active = [...this.active];
        this.ownActive = true;
      }
      return this.active;
    }
    const cls = requirementClass(run);
    if (!this.queuedCopied) {
      this.queued = { ...this.queued };
      this.queuedCopied = true;
    }
    if (!this.ownQueued.has(cls)) {
      this.queued[cls] = has(this.queued, cls) ? [...this.queued[cls]!] : [];
      this.ownQueued.add(cls);
    }
    return this.queued[cls]!;
  }

  /** Insert keeping `order` (a withdrawn offer goes back to its FIFO place). */
  private indexInsert(name: IndexName, run: RunRecord): void {
    const ids = this.writableList(name, run);
    // New runs always come last: skip the search.
    const last = ids.length > 0 ? this.run(ids[ids.length - 1]!)! : undefined;
    if (last === undefined || last.order < run.order) {
      ids.push(run.id);
      return;
    }
    let lo = 0;
    let hi = ids.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.run(ids[mid]!)!.order < run.order) lo = mid + 1;
      else hi = mid;
    }
    ids.splice(lo, 0, run.id);
  }

  private indexRemove(name: IndexName, run: RunRecord): void {
    const ids = this.writableList(name, run);
    const i = ids.indexOf(run.id);
    if (i === -1) throw new InvariantError(`run ${run.id} missing from the ${name} index`);
    ids.splice(i, 1);
    if (name === 'queued' && ids.length === 0) {
      const cls = requirementClass(run);
      delete this.queued[cls];
      this.ownQueued.delete(cls);
    }
  }

  allRunners(): RunnerRecord[] {
    return Object.values(this.runners);
  }

  mutRun(id: string): RunRecord {
    if (!this.ownRuns.has(id)) {
      const current = this.run(id);
      if (!current) throw new InvariantError(`no run ${id}`);
      this.writableShard(id)[id] = { ...current };
      this.ownRuns.add(id);
    }
    return this.run(id)!;
  }

  mutRunner(id: string): RunnerRecord {
    if (!this.ownRunners.has(id)) {
      if (this.runners === this.base.runners) this.runners = { ...this.base.runners };
      const current = this.runners[id];
      if (!current) throw new InvariantError(`no runner ${id}`);
      this.runners[id] = { ...current };
      this.ownRunners.add(id);
      this.changed = true;
    }
    return this.runners[id]!;
  }

  addRun(run: RunRecord): void {
    this.writableShard(run.id)[run.id] = run;
    this.ownRuns.add(run.id);
    const name = indexFor(run.status);
    if (name) this.indexInsert(name, run);
  }

  deleteRun(id: string): void {
    const run = this.run(id);
    const name = run ? indexFor(run.status) : null;
    if (run && name) this.indexRemove(name, run);
    delete this.writableShard(id)[id];
    this.maybeEmpty.add(this.shardKey(id));
    this.ownRuns.delete(id);
    this.changed = true;
  }

  addRunner(runner: RunnerRecord): void {
    if (this.runners === this.base.runners) this.runners = { ...this.base.runners };
    this.runners[runner.id] = runner;
    this.ownRunners.add(runner.id);
    this.changed = true;
  }

  deleteRunner(id: string): void {
    if (this.runners === this.base.runners) this.runners = { ...this.base.runners };
    delete this.runners[id];
    this.ownRunners.delete(id);
    this.changed = true;
  }

  takeOrder(): number {
    this.changed = true;
    return this.nextOrder++;
  }

  queueOwner(name: string): string | undefined {
    return has(this.queues, name) ? this.queues[name] : undefined;
  }

  setQueueOwner(name: string, runnerId: string | null): void {
    const next = { ...this.queues };
    if (runnerId === null) delete next[name];
    else next[name] = runnerId;
    this.queues = next;
    this.changed = true;
  }

  /**
   * A state saved before `lineageId` existed: give every held record its
   * lineage now, while its ancestors are still held (a prune may remove them
   * later). Once per state; the flag is then kept.
   */
  stampLegacy(): void {
    if (this.base.lineageStamped === true) return;
    this.stamped = true;
    this.changed = true;
    for (const r of this.allRuns()) {
      if (r.lineageId === undefined) this.mutRun(r.id).lineageId = lineageOf(this, r);
    }
  }
  private stamped = false;

  finish(): ProtocolState {
    if (!this.changed) return this.base;
    // Keep the state minimal: drop shards that deletions emptied.
    for (const key of this.maybeEmpty) {
      const shard = this.shards[key];
      if (shard !== undefined && Object.keys(shard).length === 0) {
        delete this.shards[key];
        this.ownShards.delete(key);
      }
    }
    return {
      ...this.base,
      runShards: this.shards,
      queued: this.queued,
      active: this.active,
      runners: this.runners,
      namedQueues: this.queues,
      nextOrder: this.nextOrder,
      ...(this.stamped ? { lineageStamped: true as const } : {}),
    };
  }

  // ── effects ──────────────────────────────────────────────────────────

  emit(effect: Effect): void {
    this.effects.push(effect);
  }

  schedule(timer: TimerRef, at: number): void {
    this.emit({ type: 'schedule_timer', timer, at });
  }

  cancel(timer: TimerRef): void {
    this.emit({ type: 'cancel_timer', timer });
  }

  /** Send to a runner's current connection; dropped if it has none. */
  sendToRunner(runnerId: string | null, message: ServerMessage): void {
    if (runnerId === null) return;
    const runner = this.runner(runnerId);
    if (!runner?.connectionId) return;
    this.emit({ type: 'send', runnerId, connectionId: runner.connectionId, message });
  }

  // ── run transitions ──────────────────────────────────────────────────

  /** The only place a run's status changes. Checks the transition table. */
  setStatus(run: RunRecord, to: RunStatus, at: number = this.now): void {
    const from = run.status;
    if (!canTransition(from, to)) throw new InvariantError(`illegal transition ${from} → ${to}`);
    run.status = to;
    if (to !== 'QUEUED') delete run.offerHoldUntil;
    const fromIndex = indexFor(from);
    const toIndex = indexFor(to);
    if (fromIndex !== toIndex) {
      if (fromIndex) this.indexRemove(fromIndex, run);
      if (toIndex) this.indexInsert(toIndex, run);
    }
    this.emit({
      type: 'run_status_changed',
      runId: run.id,
      from,
      to,
      at,
      apifyStatus: APIFY_STATUS[to],
    });
    if (isTerminal(to)) {
      run.finishedAt = at;
      delete run.pendingTransform;
      this.emit({
        type: 'emit_webhook',
        eventId: webhookEventId.terminal(run.id, run.life ?? 0),
        eventType: TERMINAL_WEBHOOK[to],
        runId: run.id,
      });
    }
  }

  /**
   * Resurrect: the one status change that leaves a terminal state. The caller
   * has reset the record; the run goes back into its queued class.
   */
  requeueFinished(run: RunRecord): void {
    const from = run.status;
    run.status = 'QUEUED';
    this.indexInsert('queued', run);
    this.emit({
      type: 'run_status_changed',
      runId: run.id,
      from,
      to: 'QUEUED',
      at: this.now,
      apifyStatus: APIFY_STATUS.QUEUED,
    });
  }

  endLease(run: RunRecord, at: number, reason: string): void {
    if (run.lease && run.runnerId !== null) {
      this.emit({
        type: 'lease_ended',
        runId: run.id,
        runnerId: run.runnerId,
        epoch: run.epoch,
        startedAt: run.lease.startedAt,
        at: Math.max(at, run.lease.startedAt),
        reason,
      });
    }
    run.lease = null;
  }

  /**
   * Move a run to a terminal status, closing its lease and timers. `at` dates
   * the outcome: a deadline's own time when a deadline caused it, so a late
   * step records the same result as a timely one.
   */
  finalize(
    run: RunRecord,
    to: TerminalRunStatus,
    opts: { leaseEnd: number; reason: string; statusMessage?: string | null; at?: number }
  ): void {
    // A QUEUED run may hold a re-offer wake-up (see dispatch).
    if (run.offerExpiresAt !== null || run.status === 'QUEUED')
      this.cancel({ kind: 'offer', runId: run.id });
    if (run.lease) this.cancel({ kind: 'lease', runId: run.id });
    if (run.lost) this.cancel({ kind: 'grace', runId: run.id });
    if (run.timeoutAt !== null) this.cancel({ kind: 'run_timeout', runId: run.id });
    this.endLease(run, opts.leaseEnd, opts.reason);
    run.offerExpiresAt = null;
    run.lost = null;
    run.timeoutAt = null;
    run.stopDeadlineAt = null;
    if (opts.statusMessage !== undefined) run.statusMessage = opts.statusMessage;
    this.setStatus(run, to, opts.at ?? this.now);
  }

  revokeLease(
    runnerId: string,
    connectionId: string,
    runId: string,
    epoch: number,
    reason: string
  ) {
    this.emit({
      type: 'send',
      runnerId,
      connectionId,
      message: { type: 'lease_revoked', runId, epoch, reason },
    });
  }
}

// ── run helpers ────────────────────────────────────────────────────────────

function withdrawOffer(
  tx: Tx,
  run: RunRecord,
  reason: string,
  decline: boolean,
  at: number = tx.now
): void {
  if (run.runnerId !== null) {
    tx.sendToRunner(run.runnerId, {
      type: 'lease_revoked',
      runId: run.id,
      epoch: run.epoch,
      reason,
    });
    if (decline && !run.declinedBy.includes(run.runnerId)) {
      run.declinedBy = [...run.declinedBy, run.runnerId];
    }
  }
  tx.cancel({ kind: 'offer', runId: run.id });
  run.offerExpiresAt = null;
  run.runnerId = null;
  tx.setStatus(run, 'QUEUED', at);
}

function markLost(tx: Tx, run: RunRecord): void {
  const lease = run.lease!;
  const from = run.status as 'STARTING' | 'RUNNING';
  run.lost = { at: lease.expiresAt, graceEndsAt: lease.expiresAt + tx.config.lostGraceMs, from };
  tx.setStatus(run, 'LOST', lease.expiresAt);
  tx.schedule({ kind: 'grace', runId: run.id }, run.lost.graceEndsAt);
}

/**
 * Start stopping a run. The stop must end within `stopTimeoutMs` of `at`:
 * the lease is never renewed past that, so a runner that keeps renewing but
 * never reports the container's end can't hold the run (and its slot) forever.
 */
function beginStop(tx: Tx, run: RunRecord, to: 'ABORTING' | 'TIMING_OUT', at: number): void {
  tx.setStatus(run, to, at);
  run.stopDeadlineAt = at + tx.config.stopTimeoutMs;
  capLease(tx, run);
}

/** Keep a stopping run's lease within its stop deadline. */
function capLease(tx: Tx, run: RunRecord): void {
  if (run.lease === null || run.stopDeadlineAt === null) return;
  if (run.lease.expiresAt <= run.stopDeadlineAt) return;
  run.lease = { ...run.lease, expiresAt: run.stopDeadlineAt };
  tx.schedule({ kind: 'lease', runId: run.id }, run.lease.expiresAt);
}

function startTimeout(tx: Tx, run: RunRecord, at: number = tx.now): void {
  beginStop(tx, run, 'TIMING_OUT', at);
  tx.sendToRunner(run.runnerId, {
    type: 'abort',
    runId: run.id,
    epoch: run.epoch,
    reason: 'timeout',
  });
}

function lostMessage(run: RunRecord): string {
  const base = `Run lost: runner ${run.runnerId ?? 'unknown'} stopped renewing its lease.`;
  return run.retryRunId ? `${base} Retried as run ${run.retryRunId}.` : base;
}

/**
 * When the machine ends a life on its own, the runner's container may still be
 * running: until its lease ends, plus the longest it keeps going without the
 * API (the runner's lease grace, or our LOST grace if longer), plus a stop, the
 * run can't be resurrected unless that runner is fenced first.
 */
function windowEnd(tx: Tx, leaseEnd: number): number {
  return (
    leaseEnd +
    Math.max(tx.config.lostGraceMs, tx.config.runnerLeaseGraceMs) +
    tx.config.stopTimeoutMs
  );
}

/** Keep a finished run's window open (never shorten it). */
function holdWindow(run: RunRecord, until: number): void {
  run.unconfirmedUntil = Math.max(run.unconfirmedUntil ?? 0, until);
}

/** Most links followed in a retry chain, in either direction. */
const CHAIN_CAP = 64;

/** A held run that is still going, or has a retry to create. */
function isLive(r: RunRecord): boolean {
  return !isTerminal(r.status) || r.retryPending;
}

/** Some held run in the retry chain below `run` is live or inside its window (capped walk). */
function heldLiveRetry(tx: Tx, run: RunRecord): boolean {
  let next = run.retryRunId;
  const seen = new Set<string>([run.id]);
  for (let step = 0; next != null && !seen.has(next); step++) {
    // A chain past the cap can't be walked to its end: keep the run only while
    // some held member of its lineage is going or inside a window.
    if (step >= CHAIN_CAP) return lineageActive(tx, run, lineageOf(tx, run));
    seen.add(next);
    const retry = tx.run(next);
    if (!retry) return false;
    if (isLive(retry) || windowOpen(tx, retry.unconfirmedUntil)) return true;
    next = retry.retryRunId;
  }
  return false;
}

/**
 * The lineage a run belongs to: its stored `lineageId`, else (a record saved
 * before the field existed) the oldest ancestor the machine holds, else itself.
 */
function lineageOf(tx: Tx, run: RunRecord): string {
  if (run.lineageId !== undefined) return run.lineageId;
  let oldest = run;
  const seen = new Set<string>([run.id]);
  for (let step = 0; step < CHAIN_CAP && oldest.retryOf != null; step++) {
    const parent = tx.run(oldest.retryOf);
    if (!parent || seen.has(parent.id)) break;
    if (parent.lineageId !== undefined) return parent.lineageId;
    seen.add(parent.id);
    oldest = parent;
  }
  return oldest.id;
}

/** Some held run other than `run` in the lineage is going, has a retry pending, or is inside its window. */
function lineageActive(tx: Tx, run: { id: string }, lineage: string): boolean {
  for (const r of tx.allRuns()) {
    if (r.id === run.id || lineageOf(tx, r) !== lineage) continue;
    if (isLive(r) || windowOpen(tx, r.unconfirmedUntil)) return true;
  }
  return false;
}

/**
 * Refuse while any other held run of the lineage is going, has a retry to
 * create, or is inside its window. Independent of retry links, which a
 * resurrect clears. A live run wins over an open window.
 */
function lineageScan(tx: Tx, run: { id: string }, lineage: string): Outcome | null {
  let unconfirmed: RunRecord | null = null;
  for (const r of tx.allRuns()) {
    if (r.id === run.id || lineageOf(tx, r) !== lineage) continue;
    if (isLive(r)) {
      return reject(
        'retry_exists',
        `run ${run.id} shares a lineage with run ${r.id}, which is not finished or has a retry pending`,
        { runId: run.id }
      );
    }
    if (unconfirmed === null && windowOpen(tx, r.unconfirmedUntil)) unconfirmed = r;
  }
  if (unconfirmed !== null) {
    return reject(
      'previous_life_unconfirmed',
      `run ${unconfirmed.id}, in the lineage of run ${run.id}, was ended without the runner's word; retry after ${unconfirmed.unconfirmedUntil}`,
      { runId: run.id }
    );
  }
  return null;
}

/** The first refusal, a live one (`retry_exists`) before an open window, from checks that both ran. */
function firstRefusal(...outcomes: (Outcome | null)[]): Outcome | null {
  const refused = outcomes.filter((o): o is Outcome => o !== null);
  return refused.find((o) => o.rejection?.code === 'retry_exists') ?? refused[0] ?? null;
}

interface LineageScan {
  seen: Set<string>;
  unconfirmed: { id: string; until: number | null | undefined } | null;
}

/** Walk the retry chain down from `start`; a live link is refused, a window is noted. */
function scanDown(tx: Tx, runId: string, start: string | null, scan: LineageScan): Outcome | null {
  let next = start;
  for (let step = 0; next !== null && !scan.seen.has(next); step++) {
    // Fails closed: a missing link or a chain past the cap can't be shown finished.
    const retry: RunRecord | undefined = step < CHAIN_CAP ? tx.run(next) : undefined;
    if (!retry) {
      return reject(
        'retry_exists',
        `the retry chain of run ${runId} is incomplete or too long to check`,
        { runId }
      );
    }
    scan.seen.add(next);
    if (isLive(retry)) {
      return reject(
        'retry_exists',
        `run ${runId} has a related run ${next} that is not finished or still has a retry pending`,
        { runId }
      );
    }
    if (scan.unconfirmed === null && windowOpen(tx, retry.unconfirmedUntil)) {
      scan.unconfirmed = { id: next, until: retry.unconfirmedUntil };
    }
    next = retry.retryRunId;
  }
  return null;
}

/**
 * Refuse a resurrect while another life of the same lineage could run: every
 * retry below the run, and every run it retries (and their retries), must be
 * finished with its window closed. An ancestor the machine no longer holds
 * can't run, so the walk up stops there. A live link wins over an open window.
 */
function lineageBlock(
  tx: Tx,
  runId: string,
  up: string | null | undefined,
  down: (string | null)[]
): Outcome | null {
  const scan: LineageScan = { seen: new Set([runId]), unconfirmed: null };
  for (const start of down) {
    const blocked = scanDown(tx, runId, start, scan);
    if (blocked) return blocked;
  }
  let ancestor = up ?? null;
  for (let step = 0; ancestor !== null && !scan.seen.has(ancestor); step++) {
    const a = step < CHAIN_CAP ? tx.run(ancestor) : undefined;
    if (step >= CHAIN_CAP) {
      return reject('retry_exists', `the ancestry of run ${runId} is too long to check`, { runId });
    }
    if (!a) break;
    scan.seen.add(ancestor);
    if (isLive(a)) {
      return reject(
        'retry_exists',
        `run ${runId} retries run ${ancestor}, which is not finished or has a retry pending`,
        { runId }
      );
    }
    if (scan.unconfirmed === null && windowOpen(tx, a.unconfirmedUntil)) {
      scan.unconfirmed = { id: ancestor, until: a.unconfirmedUntil };
    }
    const blocked = scanDown(tx, runId, a.retryRunId, scan);
    if (blocked) return blocked;
    ancestor = a.retryOf ?? null;
  }
  if (scan.unconfirmed !== null) {
    return reject(
      'previous_life_unconfirmed',
      `run ${scan.unconfirmed.id}, in the lineage of run ${runId}, was ended without the runner's word; retry after ${scan.unconfirmed.until}`,
      { runId }
    );
  }
  return null;
}

/** Fails closed: a non-finite window (corrupted record) counts as open. */
function windowOpen(tx: Tx, until: number | null | undefined): boolean {
  return until != null && !(Number.isFinite(until) && tx.now >= until);
}

/** A run ended before any lease while its runner is out of reach: it may still start it. */
function runnerUnreachable(tx: Tx, runnerId: string | null): boolean {
  if (runnerId === null) return false;
  const r = tx.runner(runnerId);
  return !r || r.connectionId === null || r.offline;
}

function expireGrace(tx: Tx, run: RunRecord): void {
  const lost = run.lost!;
  if (run.unrecoverable !== null) {
    tx.finalize(run, 'ABORTED', {
      leaseEnd: lost.at,
      reason: 'unrecoverable',
      statusMessage: `Run aborted: ${run.unrecoverable}`,
      at: lost.graceEndsAt,
    });
    holdWindow(run, windowEnd(tx, lost.at));
    return;
  }
  tx.finalize(run, 'FAILED', {
    leaseEnd: lost.at,
    reason: 'lost',
    statusMessage: lostMessage(run),
    at: lost.graceEndsAt,
  });
  holdWindow(run, windowEnd(tx, lost.at));
  if (run.attempt < run.maxRetriesOnLost) {
    run.retryPending = true;
    tx.freshRetries.add(run.id);
    tx.emit({ type: 'create_retry_run', fromRunId: run.id, attempt: run.attempt + 1 });
  }
}

/** Apply every deadline of this run that is due at `now`, earliest first. */
function settleRun(tx: Tx, id: string): void {
  for (let guard = 0; guard < 8; guard++) {
    const run = tx.run(id)!;
    const now = tx.now;
    if (run.status === 'LEASED' && run.offerExpiresAt !== null && run.offerExpiresAt <= now) {
      withdrawOffer(tx, tx.mutRun(id), 'offer_expired', true, run.offerExpiresAt);
      continue;
    }
    if (run.status === 'STARTING' || run.status === 'RUNNING') {
      const leaseDue = run.lease !== null && run.lease.expiresAt <= now;
      const timeoutDue = run.timeoutAt !== null && run.timeoutAt <= now;
      if (timeoutDue && (!leaseDue || run.timeoutAt! < run.lease!.expiresAt)) {
        const m = tx.mutRun(id);
        const due = m.timeoutAt!;
        tx.cancel({ kind: 'run_timeout', runId: id });
        m.timeoutAt = null;
        startTimeout(tx, m, due);
        continue;
      }
      if (leaseDue) {
        markLost(tx, tx.mutRun(id));
        continue;
      }
    }
    if ((run.status === 'ABORTING' || run.status === 'TIMING_OUT') && run.lease !== null) {
      if (run.lease.expiresAt <= now) {
        const stopping = tx.mutRun(id);
        const endedAt = run.lease.expiresAt;
        // Read before finalize: `run` may already be this tx's own copy (stamped), which finalize clears.
        const granted = run.lease.grantedUntil ?? endedAt;
        tx.finalize(stopping, run.status === 'ABORTING' ? 'ABORTED' : 'TIMED_OUT', {
          leaseEnd: endedAt,
          // A renewed lease only lapses at the stop deadline (capLease).
          reason: endedAt === run.stopDeadlineAt ? 'stop_timeout' : 'lease_expired',
          at: endedAt,
        });
        // The runner kept the lease it was granted, not the one capLease shortened.
        holdWindow(stopping, windowEnd(tx, Math.max(endedAt, granted)));
        continue;
      }
    }
    if (run.status === 'LOST' && run.lost !== null && run.lost.graceEndsAt <= now) {
      expireGrace(tx, tx.mutRun(id));
      continue;
    }
    return;
  }
  throw new InvariantError(`settle did not converge for run ${id}`);
}

function settleAll(tx: Tx): void {
  // Copy: settling moves runs between indexes.
  for (const id of [...tx.activeIds()]) settleRun(tx, id);
}

/**
 * Recover a LOST run for its lease holder. Returns false when the run was
 * aborted instead (host marked it unrecoverable).
 */
function recover(tx: Tx, run: RunRecord, connectionId: string): boolean {
  const lost = run.lost!;
  if (run.unrecoverable !== null) {
    tx.revokeLease(run.runnerId!, connectionId, run.id, run.epoch, 'unrecoverable');
    tx.finalize(run, 'ABORTED', {
      leaseEnd: lost.at,
      reason: 'unrecoverable',
      statusMessage: `Run aborted: ${run.unrecoverable}`,
    });
    // The runner's stop is unconfirmed; its terminal report closes the window.
    holdWindow(run, windowEnd(tx, tx.now));
    return false;
  }
  tx.cancel({ kind: 'grace', runId: run.id });
  run.lost = null;
  tx.setStatus(run, lost.from);
  const granted = tx.now + tx.config.leaseTtlMs;
  run.lease = { startedAt: run.lease!.startedAt, expiresAt: granted, grantedUntil: granted };
  tx.schedule({ kind: 'lease', runId: run.id }, run.lease.expiresAt);
  if (run.timeoutAt !== null && run.timeoutAt <= tx.now) {
    tx.cancel({ kind: 'run_timeout', runId: run.id });
    run.timeoutAt = null;
    startTimeout(tx, run);
  }
  return true;
}

function renew(tx: Tx, run: RunRecord): void {
  if (run.unrecoverable !== null || run.lease === null) return;
  const granted = tx.now + tx.config.leaseTtlMs;
  run.lease = { ...run.lease, expiresAt: granted, grantedUntil: granted };
  tx.schedule({ kind: 'lease', runId: run.id }, run.lease.expiresAt);
  capLease(tx, run);
}

// ── runner message checks ──────────────────────────────────────────────────

type RunnerCheck = { ok: true; runner: RunnerRecord } | { ok: false; outcome: Outcome };

function checkConnection(tx: Tx, runnerId: string, connectionId: string): RunnerCheck {
  const runner = tx.runner(runnerId);
  if (!runner) {
    tx.emit({ type: 'close_socket', runnerId, connectionId, reason: 'unknown_runner' });
    return {
      ok: false,
      outcome: reject('unknown_runner', `runner ${runnerId} is not enrolled`, { runnerId }),
    };
  }
  if (runner.revoked) {
    tx.emit({ type: 'close_socket', runnerId, connectionId, reason: 'runner_revoked' });
    return {
      ok: false,
      outcome: reject('runner_revoked', `runner ${runnerId} is revoked`, { runnerId }),
    };
  }
  if (runner.connectionId !== connectionId) {
    tx.emit({ type: 'close_socket', runnerId, connectionId, reason: 'stale_connection' });
    return {
      ok: false,
      outcome: reject('stale_connection', `connection ${connectionId} was replaced`, { runnerId }),
    };
  }
  return { ok: true, runner: touch(tx, runner.id) };
}

function touch(tx: Tx, runnerId: string): RunnerRecord {
  const r = tx.mutRunner(runnerId);
  r.lastSeenAt = tx.now;
  if (r.offline) {
    r.offline = false;
    tx.emit({ type: 'runner_status_changed', runnerId, status: 'online' });
  }
  // Back from OFFLINE (or never armed): arm the deadline again, or a runner
  // that goes silent before its next metrics message would never alert.
  if (r.offlineCheckAt === null) rescheduleOffline(tx, r);
  return r;
}

function rescheduleOffline(tx: Tx, runner: RunnerRecord): void {
  runner.offlineCheckAt = tx.now + tx.config.offlineAfterMs;
  tx.schedule({ kind: 'offline', runnerId: runner.id }, runner.offlineCheckAt);
}

type ClaimCheck = { ok: true; run: RunRecord } | { ok: false; outcome: Outcome; revoked: boolean };

/**
 * A runner message about a run must come from the lease holder with the
 * current epoch, for a run that isn't finished. Anything else is rejected
 * and the runner is told to kill the container.
 */
function checkClaim(
  tx: Tx,
  runnerId: string,
  connectionId: string,
  runId: string,
  epoch: number
): ClaimCheck {
  const run = tx.run(runId);
  const kill = (code: RejectionCode, message: string): ClaimCheck => {
    tx.revokeLease(runnerId, connectionId, runId, epoch, code);
    return { ok: false, outcome: reject(code, message, { runId, runnerId }), revoked: true };
  };
  if (!run) return kill('unknown_run', `run ${runId} does not exist`);
  if (epoch !== run.epoch) {
    return kill(
      'stale_epoch',
      `epoch ${epoch} is not the current epoch ${run.epoch} of run ${runId}`
    );
  }
  if (run.runnerId !== runnerId) {
    return kill('not_lease_holder', `runner ${runnerId} does not hold run ${runId}`);
  }
  if (isTerminal(run.status)) {
    // The kill needs time to take effect: it extends the window, never closes it
    // (a final status for the epoch closes it, see onRunStatus).
    if (run.unconfirmedUntil != null)
      holdWindow(tx.mutRun(runId), tx.now + tx.config.stopTimeoutMs);
    return kill('run_terminal', `run ${runId} is ${run.status}`);
  }
  return { ok: true, run };
}

/**
 * Renew (or recover) every valid claim. On a new connection (`hello`), a run
 * that is stopping gets its `abort` again: one sent while the runner had no
 * socket was dropped, and nothing else would repeat it. On a live socket the
 * transport either delivered it or the socket died, so metrics don't repeat it.
 */
function processClaims(
  tx: Tx,
  runnerId: string,
  connectionId: string,
  claims: LeaseClaim[],
  newConnection: boolean
): void {
  for (const claim of claims) {
    const c = checkClaim(tx, runnerId, connectionId, claim.runId, claim.epoch);
    if (!c.ok) continue;
    if (c.run.status === 'LEASED') continue; // offer pending; accept starts the lease
    const run = tx.mutRun(c.run.id);
    if (run.status === 'LOST') {
      // Recovery into TIMING_OUT sends its own abort.
      if (recover(tx, run, connectionId)) askAgain(tx, run, runnerId, newConnection);
      continue;
    }
    renew(tx, run);
    if (newConnection && (run.status === 'ABORTING' || run.status === 'TIMING_OUT')) {
      tx.sendToRunner(runnerId, {
        type: 'abort',
        runId: run.id,
        epoch: run.epoch,
        reason: run.status === 'ABORTING' ? 'user' : 'timeout',
      });
    }
    askAgain(tx, run, runnerId, newConnection);
  }
}

/** A metamorph or reboot the runner may never have seen (its socket was down): ask again on a new connection. */
function askAgain(tx: Tx, run: RunRecord, runnerId: string, newConnection: boolean): void {
  if (!newConnection || run.status !== 'RUNNING' || !run.pendingTransform) return;
  const { kind, n } = run.pendingTransform;
  tx.sendToRunner(runnerId, { type: kind, runId: run.id, epoch: run.epoch, n });
}

// ── handlers ───────────────────────────────────────────────────────────────

function onCreateRun(tx: Tx, m: Extract<Message, { type: 'api.create_run' }>): Outcome {
  if (tx.run(m.runId))
    return reject('duplicate_run', `run ${m.runId} already exists`, { runId: m.runId });
  if (m.retryOf !== undefined) {
    const original = tx.run(m.retryOf);
    // Only a run the machine asked a retry for (lost, grace expired, within
    // maxRetriesOnLost), only once, and only as the next attempt.
    if (!original || !original.retryPending) {
      return reject('invalid_retry', `run ${m.retryOf} is not a failed run waiting for a retry`, {
        runId: m.runId,
        ...(original ? { from: original.status } : {}),
      });
    }
    if (m.attempt !== original.attempt + 1) {
      return reject(
        'invalid_retry',
        `a retry of run ${m.retryOf} must be attempt ${original.attempt + 1}`,
        { runId: m.runId, from: original.status }
      );
    }
    if (m.lineageId !== undefined && m.lineageId !== lineageOf(tx, original)) {
      return reject(
        'invalid_message',
        `lineageId ${m.lineageId} is not the lineage of run ${m.retryOf}`,
        { runId: m.runId }
      );
    }
  }
  tx.addRun({
    id: m.runId,
    status: 'QUEUED',
    order: tx.takeOrder(),
    createdAt: tx.now,
    epoch: 0,
    runnerId: null,
    lastSeq: 0,
    memoryMb: m.memoryMb ?? 0,
    labels: m.labels ? [...m.labels] : [],
    // Apify: a timeout of 0 means no limit.
    timeoutMs: m.timeoutMs || null,
    timeoutAt: null,
    maxRetriesOnLost: m.maxRetriesOnLost ?? 0,
    attempt: m.attempt ?? 0,
    retryOf: m.retryOf ?? null,
    lineageId:
      m.retryOf !== undefined ? lineageOf(tx, tx.run(m.retryOf)!) : (m.lineageId ?? m.runId),
    retryRunId: null,
    retryPending: false,
    offerExpiresAt: null,
    declinedBy: [],
    lease: null,
    lost: null,
    stopDeadlineAt: null,
    unrecoverable: null,
    statusMessage: null,
    finishedAt: null,
  });
  tx.emit({
    type: 'emit_webhook',
    eventId: webhookEventId.created(m.runId),
    eventType: 'ACTOR.RUN.CREATED',
    runId: m.runId,
  });
  if (m.retryOf !== undefined) {
    const original = tx.mutRun(m.retryOf);
    original.retryRunId = m.runId;
    original.retryPending = false;
    original.statusMessage = lostMessage(original);
  }
  return {};
}

function onResurrect(tx: Tx, m: Extract<Message, { type: 'api.resurrect_run' }>): Outcome {
  const current = tx.run(m.runId);
  if (!current) {
    // Pruned: the host knows the run's epoch, the machine does not.
    if (m.retryOf === m.runId)
      return reject('invalid_message', `run ${m.runId} can't be a retry of itself`, {
        runId: m.runId,
      });
    if (m.minEpoch === undefined || m.minLife === undefined)
      return reject(
        'invalid_message',
        `run ${m.runId} is unknown: minEpoch and minLife are required`,
        { runId: m.runId }
      );
    // A retry belongs to its original's family: the machine's own record of it wins.
    const original = m.retryOf !== undefined ? tx.run(m.retryOf) : undefined;
    let lineage: string;
    if (original) {
      lineage = lineageOf(tx, original);
      if (m.lineageId !== undefined && m.lineageId !== lineage) {
        return reject(
          'invalid_message',
          `lineageId ${m.lineageId} is not the lineage of run ${m.retryOf}`,
          { runId: m.runId }
        );
      }
    } else if (m.retryOf !== undefined || (m.attempt ?? 0) > 0) {
      // A pruned retry's family can't be derived: the host must name it.
      if (m.lineageId === undefined) {
        // Best effort first: a retry of a lineage root that still runs is a live family.
        // Only a live member answers retry_exists; a window alone never does here, so
        // the permanent invalid_message is not hidden behind a retryable code.
        const live = m.retryOf !== undefined ? lineageScan(tx, { id: m.runId }, m.retryOf) : null;
        return live?.rejection?.code === 'retry_exists'
          ? live
          : reject('invalid_message', 'lineageId is required to resurrect a pruned retry', {
              runId: m.runId,
            });
      }
      lineage = m.lineageId;
    } else {
      lineage = m.lineageId ?? m.runId;
    }
    // Runs the machine still holds may be retries of this one (or of its ancestors).
    const children = tx
      .allRuns()
      .filter((r) => r.retryOf === m.runId)
      .map((r) => r.id);
    const blocked = firstRefusal(
      lineageBlock(tx, m.runId, m.retryOf, children),
      // The host's lineageId is only trusted where the held records agree: the run's own
      // id and its original's id are family names too, and any of them running refuses.
      ...[...new Set([lineage, m.runId, ...(m.retryOf !== undefined ? [m.retryOf] : [])])].map(
        (l) => lineageScan(tx, { id: m.runId }, l)
      )
    );
    if (blocked) return blocked;
    tx.addRun({
      id: m.runId,
      status: 'QUEUED',
      order: tx.takeOrder(),
      createdAt: tx.now,
      epoch: m.minEpoch,
      life: m.minLife,
      runnerId: null,
      lastSeq: 0,
      memoryMb: m.memoryMb ?? 0,
      labels: m.labels ? [...m.labels] : [],
      timeoutMs: m.timeoutMs || null,
      timeoutAt: null,
      maxRetriesOnLost: m.maxRetriesOnLost ?? 0,
      attempt: m.attempt ?? 0,
      retryOf: m.retryOf ?? null,
      lineageId: lineage,
      retryRunId: null,
      retryPending: false,
      offerExpiresAt: null,
      declinedBy: [],
      lease: null,
      lost: null,
      stopDeadlineAt: null,
      unrecoverable: null,
      statusMessage: null,
      finishedAt: null,
    });
    tx.emit({
      type: 'emit_webhook',
      eventId: webhookEventId.resurrected(m.runId, m.minLife),
      eventType: 'ACTOR.RUN.RESURRECTED',
      runId: m.runId,
    });
    return {};
  }
  // Only a finished run, and not one whose retry the host still has to create.
  if (!isTerminal(current.status) || current.retryPending) {
    return reject(
      'illegal_transition',
      `run ${m.runId} is ${current.status}${current.retryPending ? ' (retry pending)' : ''} and can't be resurrected`,
      { runId: m.runId, from: current.status, to: 'QUEUED' }
    );
  }
  if (current.unrecoverable !== null && m.clearUnrecoverable !== true) {
    return reject(
      'unrecoverable',
      `run ${m.runId} is marked unrecoverable (${current.unrecoverable}); pass clearUnrecoverable to resurrect it`,
      { runId: m.runId }
    );
  }
  const lineage = lineageOf(tx, current);
  const blocked = firstRefusal(
    lineageBlock(tx, m.runId, current.retryOf, [current.retryRunId]),
    lineageScan(tx, current, lineage),
    windowOpen(tx, current.unconfirmedUntil)
      ? reject(
          'previous_life_unconfirmed',
          `the previous life of run ${m.runId} was ended without the runner's word; retry after ${current.unconfirmedUntil}`,
          { runId: m.runId }
        )
      : null
  );
  if (blocked) return blocked;
  const run = tx.mutRun(m.runId);
  run.lineageId = lineage;
  run.unconfirmedUntil = null;
  // Never back: ids and epochs only grow, whatever the host knows.
  run.life = Math.max((run.life ?? 0) + 1, m.minLife ?? 0);
  run.epoch = Math.max(run.epoch, (m.minEpoch ?? 0) - 1) + 1;
  delete run.lastMetamorphN;
  delete run.lastRebootN;
  delete run.lastMetamorphDone;
  delete run.lastRebootDone;
  run.order = tx.takeOrder();
  run.lastSeq = 0;
  run.runnerId = null;
  run.lease = null;
  run.lost = null;
  run.offerExpiresAt = null;
  run.stopDeadlineAt = null;
  run.unrecoverable = null;
  run.statusMessage = null;
  run.finishedAt = null;
  run.timeoutAt = null;
  run.declinedBy = [];
  delete run.offerHoldUntil;
  run.retryRunId = null;
  if (m.timeoutMs !== undefined) run.timeoutMs = m.timeoutMs || null;
  if (m.labels !== undefined) run.labels = [...m.labels];
  if (m.maxRetriesOnLost !== undefined) run.maxRetriesOnLost = m.maxRetriesOnLost;
  if (m.memoryMb !== undefined) run.memoryMb = m.memoryMb;
  tx.requeueFinished(run);
  tx.emit({
    type: 'emit_webhook',
    eventId: webhookEventId.resurrected(m.runId, run.life),
    eventType: 'ACTOR.RUN.RESURRECTED',
    runId: m.runId,
  });
  return {};
}

/** `api.metamorph` / `api.reboot`: only a RUNNING run, one request at a time. The epoch stays. */
function onTransform(tx: Tx, runId: string, kind: 'metamorph' | 'reboot'): Outcome {
  const current = tx.run(runId);
  if (!current) return reject('unknown_run', `run ${runId} does not exist`, { runId });
  if (current.status !== 'RUNNING') {
    return reject('illegal_transition', `run ${runId} is ${current.status} and can't ${kind}`, {
      runId,
      from: current.status,
      to: kind,
    });
  }
  if (!tx.runner(current.runnerId!)?.capabilities?.[kind]) {
    return reject('not_supported', `the runner of run ${runId} did not advertise ${kind}`, {
      runId,
      runnerId: current.runnerId ?? undefined,
    });
  }
  if (current.pendingTransform) {
    return reject(
      'illegal_transition',
      `run ${runId} already has a ${current.pendingTransform.kind} pending`,
      { runId, from: current.status, to: kind }
    );
  }
  const run = tx.mutRun(runId);
  const issued =
    kind === 'metamorph'
      ? Math.max(run.lastMetamorphN ?? 0, run.transformCount ?? 0)
      : Math.max(run.lastRebootN ?? 0, run.restartCount ?? 0);
  const n = issued + 1;
  if (kind === 'metamorph') run.lastMetamorphN = n;
  else run.lastRebootN = n;
  run.pendingTransform = { kind, n };
  tx.sendToRunner(run.runnerId, { type: kind, runId, epoch: run.epoch, n });
  return {};
}

/**
 * `runner.metamorphed` / `runner.rebooted`: checked like a run status (connection, holder, epoch). It completes
 * the pending request with the same kind and `n`; a repeat of the last completed `n` is a duplicate; any other
 * `n` is `stale_transform`. After an abort or timeout began, the answer changes nothing: the stop wins.
 */
function onTransformed(
  tx: Tx,
  m: { runnerId: string; connectionId: string; runId: string; epoch: number; n: number },
  kind: 'metamorph' | 'reboot'
): Outcome {
  const c = checkConnection(tx, m.runnerId, m.connectionId);
  if (!c.ok) return c.outcome;
  const claim = checkClaim(tx, m.runnerId, m.connectionId, m.runId, m.epoch);
  if (!claim.ok) return claim.outcome;
  const field = kind === 'metamorph' ? 'transformCount' : 'restartCount';
  const pending = claim.run.pendingTransform;
  if (pending && pending.kind === kind && pending.n === m.n) {
    const lostRunning = claim.run.status === 'LOST' && claim.run.lost?.from === 'RUNNING';
    // After an abort or timeout began the stop wins; a LOST run that was RUNNING is still the runner's.
    if (claim.run.status !== 'RUNNING' && !lostRunning) return { duplicate: true };
    const run = tx.mutRun(m.runId);
    if (run.status === 'LOST' && !recover(tx, run, m.connectionId)) {
      return reject('run_terminal', `run ${m.runId} could not be recovered and was aborted`, {
        runId: m.runId,
      });
    }
    if (run.status !== 'RUNNING') {
      // Recovery ran into a timeout that fell inside the grace: the stop wins, as it does for a RUNNING run.
      delete run.pendingTransform;
      return { duplicate: true };
    }
    // The completed count goes up by one whatever `n` was: a cleared request leaves a gap in the issued numbers.
    run[field] = (run[field] ?? 0) + 1;
    if (kind === 'metamorph') run.lastMetamorphDone = pending.n;
    else run.lastRebootDone = pending.n;
    delete run.pendingTransform;
    if (kind === 'reboot') {
      tx.emit({ type: 'run_restarted', runId: run.id, restartCount: run[field] });
    }
    return {};
  }
  const lastDone =
    (kind === 'metamorph' ? claim.run.lastMetamorphDone : claim.run.lastRebootDone) ??
    claim.run[field] ??
    0;
  if (m.n === lastDone) return { duplicate: true };
  return reject(
    'stale_transform',
    `${kind} number ${m.n} of run ${m.runId} is not the pending request`,
    { runId: m.runId, runnerId: m.runnerId }
  );
}

function onAbort(tx: Tx, runId: string): Outcome {
  const current = tx.run(runId);
  if (!current) return reject('unknown_run', `run ${runId} does not exist`, { runId });
  // Apify: aborting a finished run "does nothing". Clients retry aborts.
  if (isTerminal(current.status)) return {};
  const run = tx.mutRun(runId);
  switch (run.status) {
    case 'QUEUED':
      tx.finalize(run, 'ABORTED', { leaseEnd: tx.now, reason: 'aborted' });
      return {};
    case 'LEASED': {
      tx.sendToRunner(run.runnerId, {
        type: 'lease_revoked',
        runId,
        epoch: run.epoch,
        reason: 'aborted',
      });
      const unreachable = runnerUnreachable(tx, run.runnerId);
      tx.finalize(run, 'ABORTED', { leaseEnd: tx.now, reason: 'aborted' });
      if (unreachable) holdWindow(run, windowEnd(tx, tx.now));
      return {};
    }
    case 'STARTING':
    case 'RUNNING':
      beginStop(tx, run, 'ABORTING', tx.now);
      tx.sendToRunner(run.runnerId, { type: 'abort', runId, epoch: run.epoch, reason: 'user' });
      return {};
    case 'ABORTING':
    case 'TIMING_OUT':
      return {}; // already stopping; idempotent
    case 'LOST': {
      tx.sendToRunner(run.runnerId, {
        type: 'lease_revoked',
        runId,
        epoch: run.epoch,
        reason: 'aborted',
      });
      const lostAt = run.lost!.at;
      tx.finalize(run, 'ABORTED', { leaseEnd: lostAt, reason: 'aborted' });
      holdWindow(run, windowEnd(tx, lostAt));
      return {};
    }
    default:
      return reject('illegal_transition', `run ${runId} is ${run.status} and can't be aborted`, {
        runId,
        from: run.status,
        to: 'ABORTING',
      });
  }
}

function onSetStatus(tx: Tx, m: Extract<Message, { type: 'api.set_status' }>): Outcome {
  const run = tx.run(m.runId);
  if (!run) return reject('unknown_run', `run ${m.runId} does not exist`, { runId: m.runId });
  const to = parseRequestedStatus(m.status);
  if (to === 'ABORTING' || to === 'ABORTED') return onAbort(tx, m.runId);
  // The current status, as the API shows it, is a no-op (READY covers
  // QUEUED, LEASED and STARTING; RUNNING covers LOST).
  if (to !== null && APIFY_STATUS[to] === APIFY_STATUS[run.status]) return {};
  return reject('illegal_transition', `the API can't set ${run.status} → ${m.status}`, {
    runId: m.runId,
    from: run.status,
    to: m.status,
  });
}

function withdrawOffersTo(tx: Tx, runnerId: string, reason: string): void {
  for (const id of [...tx.activeIds()]) {
    const run = tx.run(id)!;
    if (run.status === 'LEASED' && run.runnerId === runnerId) {
      withdrawOffer(tx, tx.mutRun(run.id), reason, false);
    }
  }
}

/**
 * A hello on the same connection can change labels or exclusive labels. Offers
 * (LEASED) that the new values no longer fit go back to the queue, not counted
 * as a decline. Leases already past accept (STARTING, RUNNING, ...) are left alone.
 */
function withdrawUnfitOffers(tx: Tx, r: RunnerRecord): void {
  for (const id of [...tx.activeIds()]) {
    const run = tx.run(id)!;
    if (run.status !== 'LEASED' || run.runnerId !== r.id) continue;
    const fits =
      run.labels.every((l) => r.labels.includes(l)) &&
      (r.exclusiveLabels ?? []).every((l) => run.labels.includes(l));
    if (!fits) withdrawOffer(tx, tx.mutRun(run.id), 'labels_changed', false);
  }
}

function onDrain(tx: Tx, runnerId: string): Outcome {
  if (!tx.runner(runnerId))
    return reject('unknown_runner', `runner ${runnerId} is not enrolled`, { runnerId });
  const r = tx.runner(runnerId)!;
  if (r.mode !== 'active') return {};
  tx.mutRunner(runnerId).mode = 'draining';
  withdrawOffersTo(tx, runnerId, 'draining');
  tx.sendToRunner(runnerId, { type: 'drain' });
  tx.emit({ type: 'runner_status_changed', runnerId, status: 'draining' });
  return {};
}

function onResume(tx: Tx, runnerId: string): Outcome {
  const r = tx.runner(runnerId);
  if (!r) return reject('unknown_runner', `runner ${runnerId} is not enrolled`, { runnerId });
  if (r.mode === 'active') return {};
  tx.mutRunner(runnerId).mode = 'active';
  tx.sendToRunner(runnerId, { type: 'resume' });
  tx.emit({ type: 'runner_status_changed', runnerId, status: 'active' });
  return {};
}

function onEnrolled(tx: Tx, runnerId: string): Outcome {
  const r = tx.runner(runnerId);
  if (!r) {
    tx.addRunner({
      id: runnerId,
      revoked: false,
      mode: 'active',
      connectionId: null,
      instanceId: null,
      capacity: { slots: 0, memoryMb: 0 },
      labels: [],
      exclusiveLabels: [],
      lastSeenAt: null,
      offline: false,
      offlineCheckAt: null,
      swaps: [],
    });
    return {};
  }
  // Offers made to the old key can't be accepted any more.
  withdrawOffersTo(tx, runnerId, 're_enrolled');
  const m = tx.mutRunner(runnerId);
  if (m.connectionId !== null) {
    tx.emit({
      type: 'close_socket',
      runnerId,
      connectionId: m.connectionId,
      reason: 're_enrolled',
    });
    m.connectionId = null;
  }
  m.revoked = false;
  m.swaps = [];
  return {};
}

function onRemoved(tx: Tx, runnerId: string): Outcome {
  const r = tx.runner(runnerId);
  if (!r) return {};
  // A LOST run doesn't count: its machine has stopped answering. It keeps its
  // runnerId (lease accounting and the lost message need it).
  const busy = tx.activeIds().some((id) => {
    const run = tx.run(id)!;
    return run.runnerId === runnerId && run.status !== 'LOST';
  });
  if (busy) {
    return reject('runner_busy', `runner ${runnerId} is offered or holds a run`, { runnerId });
  }
  // The only timer that belongs to a runner; run timers stay with their runs.
  tx.cancel({ kind: 'offline', runnerId });
  if (r.connectionId !== null) {
    tx.emit({
      type: 'close_socket',
      runnerId,
      connectionId: r.connectionId,
      reason: 'runner_removed',
    });
  }
  tx.deleteRunner(runnerId);
  return {};
}

function onMarkUnrecoverable(tx: Tx, runId: string, reason: string): Outcome {
  const run = tx.run(runId);
  if (!run) return reject('unknown_run', `run ${runId} does not exist`, { runId });
  if (isTerminal(run.status))
    return reject('run_terminal', `run ${runId} is ${run.status}`, { runId });
  const m = tx.mutRun(runId);
  m.unrecoverable = reason;
  // No container yet: don't dispatch it, end it now.
  if (m.status === 'QUEUED' || m.status === 'LEASED') {
    if (m.status === 'LEASED') {
      tx.sendToRunner(m.runnerId, {
        type: 'lease_revoked',
        runId,
        epoch: m.epoch,
        reason: 'unrecoverable',
      });
    }
    const unreachable = m.status === 'LEASED' && runnerUnreachable(tx, m.runnerId);
    tx.finalize(m, 'ABORTED', {
      leaseEnd: tx.now,
      reason: 'unrecoverable',
      statusMessage: `Run aborted: ${reason}`,
    });
    if (unreachable) holdWindow(m, windowEnd(tx, tx.now));
  }
  return {};
}

function onHello(tx: Tx, m: Extract<Message, { type: 'runner.hello' }>): Outcome {
  const existing = tx.runner(m.runnerId);
  if (!existing) {
    tx.emit({
      type: 'close_socket',
      runnerId: m.runnerId,
      connectionId: m.connectionId,
      reason: 'unknown_runner',
    });
    return reject('unknown_runner', `runner ${m.runnerId} is not enrolled`, {
      runnerId: m.runnerId,
    });
  }
  if (existing.revoked) {
    tx.emit({
      type: 'close_socket',
      runnerId: m.runnerId,
      connectionId: m.connectionId,
      reason: 'runner_revoked',
    });
    return reject('runner_revoked', `runner ${m.runnerId} is revoked`, { runnerId: m.runnerId });
  }
  const r = tx.mutRunner(m.runnerId);
  const wasAway = r.connectionId === null || r.offline;
  const oldConnection = r.connectionId;
  const replaced = oldConnection !== null && oldConnection !== m.connectionId;
  if (oldConnection !== null && oldConnection !== m.connectionId) {
    // A new signed connection replaces the old one (the common case is a
    // network flap where the old socket looks open long after it died).
    tx.emit({
      type: 'close_socket',
      runnerId: r.id,
      connectionId: oldConnection,
      reason: 'replaced',
    });
    if (r.instanceId !== null && r.instanceId !== m.instanceId) {
      const windowStart = tx.now - tx.config.keySwapWindowMs;
      const swaps = r.swaps.filter((s) => s.at >= windowStart);
      const alternating = swaps.some((s) => s.from === m.instanceId && s.to === r.instanceId);
      r.swaps = [...swaps, { at: tx.now, from: r.instanceId, to: m.instanceId }];
      if (alternating) {
        // Stolen key: two machines keep taking turns on one key.
        r.revoked = true;
        r.connectionId = null;
        tx.emit({
          type: 'close_socket',
          runnerId: r.id,
          connectionId: m.connectionId,
          reason: 'key_revoked',
        });
        tx.emit({ type: 'revoke_key', runnerId: r.id, reason: 'alternating_connections' });
        tx.emit({ type: 'alert', kind: 'key_revoked', runnerId: r.id });
        tx.emit({ type: 'runner_status_changed', runnerId: r.id, status: 'revoked' });
        withdrawOffersTo(tx, r.id, 'key_revoked');
        return reject('runner_revoked', `runner ${r.id} key revoked: alternating connections`, {
          runnerId: r.id,
        });
      }
    }
  }
  r.connectionId = m.connectionId;
  r.instanceId = m.instanceId;
  r.capacity = { ...m.capacity };
  r.labels = [...m.labels];
  r.exclusiveLabels = [...(m.exclusiveLabels ?? [])];
  r.capabilities = {
    ...(m.capabilities?.metamorph === true ? { metamorph: true as const } : {}),
    ...(m.capabilities?.reboot === true ? { reboot: true as const } : {}),
  };
  // A request the new connection can't honour is dropped; the run carries on as it was.
  for (const id of [...tx.activeIds()]) {
    const run = tx.run(id)!;
    if (
      run.runnerId === r.id &&
      run.pendingTransform &&
      !r.capabilities[run.pendingTransform.kind]
    ) {
      delete tx.mutRun(id).pendingTransform;
    }
  }
  r.lastSeenAt = tx.now;
  r.offline = false;
  if (wasAway) tx.emit({ type: 'runner_status_changed', runnerId: r.id, status: 'online' });
  rescheduleOffline(tx, r);
  // Offers sent on the replaced socket: the old socket's disconnect will be
  // ignored as stale, so withdraw them here (to the new socket) rather than
  // let each wait out its timeout and count as a decline.
  if (replaced) withdrawOffersTo(tx, r.id, 'replaced');
  else withdrawUnfitOffers(tx, r);
  // The current mode, every time: a drain or resume sent while the runner had
  // no socket was dropped, and a runner may keep its mode across reconnects.
  tx.sendToRunner(r.id, { type: r.mode === 'active' ? 'resume' : 'drain' });
  processClaims(tx, r.id, m.connectionId, m.leases, true);
  return {};
}

function onMetrics(tx: Tx, m: Extract<Message, { type: 'runner.metrics' }>): Outcome {
  const c = checkConnection(tx, m.runnerId, m.connectionId);
  if (!c.ok) return c.outcome;
  if (m.capacity) c.runner.capacity = { ...m.capacity };
  rescheduleOffline(tx, c.runner);
  processClaims(tx, m.runnerId, m.connectionId, m.leases, false);
  return {};
}

function onAccept(tx: Tx, m: Extract<Message, { type: 'runner.accept' }>): Outcome {
  const c = checkConnection(tx, m.runnerId, m.connectionId);
  if (!c.ok) return c.outcome;
  const current = tx.run(m.runId);
  if (current?.status === 'QUEUED' && current.epoch === m.epoch) {
    tx.revokeLease(m.runnerId, m.connectionId, m.runId, m.epoch, 'offer_not_pending');
    return reject('offer_not_pending', `the offer of run ${m.runId} expired`, { runId: m.runId });
  }
  const claim = checkClaim(tx, m.runnerId, m.connectionId, m.runId, m.epoch);
  if (!claim.ok) return claim.outcome;
  if (claim.run.status !== 'LEASED') return { duplicate: true }; // already accepted
  const run = tx.mutRun(m.runId);
  tx.cancel({ kind: 'offer', runId: run.id });
  run.offerExpiresAt = null;
  run.declinedBy = [];
  run.lease = {
    startedAt: tx.now,
    expiresAt: tx.now + tx.config.leaseTtlMs,
    grantedUntil: tx.now + tx.config.leaseTtlMs,
  };
  tx.setStatus(run, 'STARTING');
  tx.schedule({ kind: 'lease', runId: run.id }, run.lease.expiresAt);
  // The run timeout counts from accept, so a container stuck starting (image
  // pull, create) with a renewing lease still times out.
  if (run.timeoutMs !== null) {
    run.timeoutAt = tx.now + run.timeoutMs;
    tx.schedule({ kind: 'run_timeout', runId: run.id }, run.timeoutAt);
  }
  tx.emit({
    type: 'lease_started',
    runId: run.id,
    runnerId: m.runnerId,
    epoch: run.epoch,
    at: tx.now,
  });
  return {};
}

function onDecline(tx: Tx, m: Extract<Message, { type: 'runner.decline' }>): Outcome {
  const c = checkConnection(tx, m.runnerId, m.connectionId);
  if (!c.ok) return c.outcome;
  const run = tx.run(m.runId);
  if (!run || run.status !== 'LEASED' || run.epoch !== m.epoch || run.runnerId !== m.runnerId) {
    return reject('offer_not_pending', `no pending offer of run ${m.runId} for this runner`, {
      runId: m.runId,
    });
  }
  withdrawOffer(tx, tx.mutRun(m.runId), 'declined', true);
  return {};
}

function onRunStatus(tx: Tx, m: Extract<Message, { type: 'runner.run_status' }>): Outcome {
  const c = checkConnection(tx, m.runnerId, m.connectionId);
  if (!c.ok) return c.outcome;
  const known = tx.run(m.runId);
  if (known && known.epoch === m.epoch && known.runnerId === m.runnerId && m.seq <= known.lastSeq) {
    // Replay of a state change already applied: ack, change nothing.
    tx.emit({
      type: 'send',
      runnerId: m.runnerId,
      connectionId: m.connectionId,
      message: { type: 'ack', runId: m.runId, seq: m.seq },
    });
    return { duplicate: true };
  }
  if (
    known &&
    isTerminal(known.status) &&
    known.unconfirmedUntil != null &&
    known.epoch === m.epoch &&
    known.runnerId === m.runnerId &&
    m.status !== 'RUNNING'
  ) {
    // The old runner says its container ended: nothing of that life still runs.
    tx.mutRun(m.runId).unconfirmedUntil = null;
  }
  const claim = checkClaim(tx, m.runnerId, m.connectionId, m.runId, m.epoch);
  if (!claim.ok) return claim.outcome;
  if (claim.run.status === 'LEASED') {
    return reject('illegal_transition', `run ${m.runId} offer not accepted yet`, {
      runId: m.runId,
      from: 'LEASED',
      to: m.status,
    });
  }
  // Validate before touching anything, so an illegal report changes nothing.
  const from = claim.run.status === 'LOST' ? claim.run.lost!.from : claim.run.status;
  const plan = planReport(from, m.status);
  if (plan === null) {
    return reject(
      'illegal_transition',
      `runner can't move run ${m.runId} from ${from} to ${m.status}`,
      {
        runId: m.runId,
        from,
        to: m.status,
      }
    );
  }
  const run = tx.mutRun(m.runId);
  // The one rejection that commits a transition: the run was aborted just now
  // (state and effects must be kept, README decision 15).
  if (run.status === 'LOST' && !recover(tx, run, m.connectionId)) {
    // The runner just said its container ended: nothing of that life still runs.
    if (m.status !== 'RUNNING') run.unconfirmedUntil = null;
    return reject('run_terminal', `run ${m.runId} could not be recovered and was aborted`, {
      runId: m.runId,
    });
  }
  for (const to of plan) {
    // Recovery may have timed the run out already (TIMING_OUT): stop there.
    if (!canTransition(run.status, to)) break;
    applyReport(tx, run, to, m.statusMessage);
  }
  // A container that ended while the run was timing out: it timed out.
  if (run.status === 'TIMING_OUT' && plan.some(isTerminal)) {
    applyReport(tx, run, 'TIMED_OUT', m.statusMessage);
  }
  run.lastSeq = m.seq;
  tx.emit({
    type: 'send',
    runnerId: m.runnerId,
    connectionId: m.connectionId,
    message: { type: 'ack', runId: m.runId, seq: m.seq },
  });
  return {};
}

/**
 * The server decides what a runner's report means. Returns the transitions
 * to apply (possibly none), or null if the report is illegal from `from`.
 */
function planReport(from: RunStatus, reported: string): RunStatus[] | null {
  switch (from) {
    case 'STARTING':
      if (reported === 'RUNNING' || reported === 'FAILED') return [reported];
      if (reported === 'SUCCEEDED' || reported === 'TIMED_OUT') return ['RUNNING', reported];
      return null;
    case 'RUNNING':
      if (reported === 'RUNNING') return [];
      if (reported === 'SUCCEEDED' || reported === 'FAILED' || reported === 'TIMED_OUT')
        return [reported];
      return null;
    case 'ABORTING':
      // The user asked to stop: any end of the container is ABORTED.
      return reported === 'RUNNING' ? [] : ['ABORTED'];
    case 'TIMING_OUT':
      return reported === 'RUNNING' ? [] : ['TIMED_OUT'];
    default:
      return null;
  }
}

function applyReport(tx: Tx, run: RunRecord, to: RunStatus, statusMessage?: string): void {
  if (isTerminal(to)) {
    tx.finalize(run, to, {
      leaseEnd: tx.now,
      reason: 'finished',
      ...(statusMessage !== undefined ? { statusMessage } : {}),
    });
    return;
  }
  tx.setStatus(run, to);
}

function onDrained(tx: Tx, m: Extract<Message, { type: 'runner.drained' }>): Outcome {
  const c = checkConnection(tx, m.runnerId, m.connectionId);
  if (!c.ok) return c.outcome;
  if (c.runner.mode === 'drained') return {};
  if (c.runner.mode !== 'draining') {
    return reject('not_draining', `runner ${m.runnerId} was not asked to drain`, {
      runnerId: m.runnerId,
    });
  }
  const active = tx
    .activeIds()
    .map((id) => tx.run(id)!)
    .filter((r) => r.runnerId === m.runnerId && SLOT_USING_STATUSES.includes(r.status));
  if (active.length > 0) {
    return reject('leases_active', `runner ${m.runnerId} still holds ${active.length} lease(s)`, {
      runnerId: m.runnerId,
    });
  }
  c.runner.mode = 'drained';
  tx.emit({ type: 'runner_status_changed', runnerId: m.runnerId, status: 'drained' });
  return {};
}

function onQueueOpen(tx: Tx, m: Extract<Message, { type: 'runner.queue_open' }>): Outcome {
  const c = checkConnection(tx, m.runnerId, m.connectionId);
  if (!c.ok) return c.outcome;
  const claim = checkClaim(tx, m.runnerId, m.connectionId, m.runId, m.epoch);
  if (!claim.ok) return claim.outcome;
  // An offer isn't a lease: if it expired, another runner would get the run
  // but not its queue.
  if (claim.run.status === 'LEASED') {
    return reject('illegal_transition', `run ${m.runId} offer not accepted yet`, {
      runId: m.runId,
      runnerId: m.runnerId,
      from: 'LEASED',
    });
  }
  const owner = tx.queueOwner(m.queueName);
  if (owner !== undefined && owner !== m.runnerId) {
    // Answer on the wire as well, so a runner never waits on a silent refusal.
    tx.emit({
      type: 'send',
      runnerId: m.runnerId,
      connectionId: m.connectionId,
      message: {
        type: 'queue_refused',
        runId: m.runId,
        queueName: m.queueName,
        code: 'queue_owned_by_other_runner',
        message: 'this named queue is owned by another runner',
      },
    });
    return reject(
      'queue_owned_by_other_runner',
      `named local queue "${m.queueName}" is owned by runner ${owner}; open it from a run on that runner`,
      { runId: m.runId, runnerId: m.runnerId }
    );
  }
  if (owner === undefined) tx.setQueueOwner(m.queueName, m.runnerId);
  tx.emit({
    type: 'send',
    runnerId: m.runnerId,
    connectionId: m.connectionId,
    message: { type: 'queue_opened', runId: m.runId, queueName: m.queueName },
  });
  return {};
}

function onPing(tx: Tx, m: Extract<Message, { type: 'runner.ping' }>): Outcome {
  const c = checkConnection(tx, m.runnerId, m.connectionId);
  return c.ok ? {} : c.outcome;
}

function onDisconnected(tx: Tx, m: Extract<Message, { type: 'runner.disconnected' }>): Outcome {
  const r = tx.runner(m.runnerId);
  if (!r || r.connectionId !== m.connectionId) return {}; // an old socket closing
  tx.mutRunner(m.runnerId).connectionId = null;
  // An offer can't be accepted without a socket. Leases are left to their TTL.
  withdrawOffersTo(tx, m.runnerId, 'disconnected');
  return {};
}

/** The pending deadline a run timer wakes the host for, if the run still has one. */
function runTimerDeadline(run: RunRecord, kind: RunTimerKind): number | null {
  if (isTerminal(run.status)) return null;
  switch (kind) {
    // A QUEUED run's re-offer wake-up has no deadline, except while it is held:
    // then the wake stands for the hold, and an early firing is armed again.
    case 'offer':
      return run.status === 'LEASED'
        ? run.offerExpiresAt
        : run.status === 'QUEUED'
          ? (run.offerHoldUntil ?? null)
          : null;
    case 'lease':
      return run.status !== 'LOST' && run.lease !== null ? run.lease.expiresAt : null;
    case 'grace':
      return run.lost !== null ? run.lost.graceEndsAt : null;
    case 'run_timeout':
      return run.timeoutAt;
  }
}

function onTimer(tx: Tx, m: Extract<Message, { type: 'timer.fired' }>): Outcome {
  // Run deadlines were already applied by settleAll: a run timer is only a
  // wake-up. Late, duplicate and cancelled firings fall through as no-ops. An
  // early one (a host clock or setTimeout can be a millisecond ahead) must not
  // use up the wake-up, so it is armed again for the deadline it stands for.
  if (m.timer.kind !== 'offline') {
    const run = tx.run(m.timer.runId);
    const at = run ? runTimerDeadline(run, m.timer.kind) : null;
    if (at !== null && at > tx.now) tx.schedule(m.timer, at);
    return {};
  }
  const runnerId = m.timer.runnerId;
  const r = tx.runner(runnerId);
  if (!r || r.revoked || r.offline || r.offlineCheckAt === null) return {};
  const last = lastSignOfLife(r, has(tx.pings, runnerId) ? tx.pings[runnerId] : undefined);
  // The stored deadline is a lower bound: an earlier wake-up may already have
  // extended it from a ping this one wasn't told about.
  const deadline =
    last === null ? r.offlineCheckAt : Math.max(r.offlineCheckAt, last + tx.config.offlineAfterMs);
  const m2 = tx.mutRunner(runnerId);
  if (tx.now >= deadline) {
    m2.offline = true;
    m2.offlineCheckAt = null;
    tx.emit({ type: 'runner_status_changed', runnerId, status: 'offline' });
    tx.emit({ type: 'alert', kind: 'runner_offline', runnerId });
  } else {
    // Recent pings (auto-responses) defer the deadline.
    m2.offlineCheckAt = deadline;
    tx.schedule({ kind: 'offline', runnerId }, deadline);
  }
  return {};
}

function handle(tx: Tx, m: Message): Outcome {
  switch (m.type) {
    case 'api.create_run':
      return onCreateRun(tx, m);
    case 'api.resurrect_run':
      return onResurrect(tx, m);
    case 'api.metamorph':
      return onTransform(tx, m.runId, 'metamorph');
    case 'api.reboot':
      return onTransform(tx, m.runId, 'reboot');
    case 'api.abort':
      return onAbort(tx, m.runId);
    case 'api.set_status':
      return onSetStatus(tx, m);
    case 'api.drain':
      return onDrain(tx, m.runnerId);
    case 'api.resume':
      return onResume(tx, m.runnerId);
    case 'api.release_queue':
      if (tx.queueOwner(m.queueName) !== undefined) tx.setQueueOwner(m.queueName, null);
      return {};
    case 'host.runner_enrolled':
      return onEnrolled(tx, m.runnerId);
    case 'host.runner_removed':
      return onRemoved(tx, m.runnerId);
    case 'host.mark_unrecoverable':
      return onMarkUnrecoverable(tx, m.runId, m.reason);
    case 'host.prune_runs': {
      const doomed = new Set<string>();
      for (const run of tx.allRuns()) {
        if (
          isTerminal(run.status) &&
          run.finishedAt !== null &&
          run.finishedAt < m.finishedBefore &&
          // The old container may still run: keep the run to refuse a resurrect.
          (run.unconfirmedUntil == null ||
            (Number.isFinite(run.unconfirmedUntil) && run.unconfirmedUntil <= tx.now)) &&
          // Never a retry this very step asked for: its effect is still unapplied.
          !tx.freshRetries.has(run.id) &&
          // Keep a link in a live retry chain, or resurrecting the head would pass.
          !heldLiveRetry(tx, run) &&
          (!run.retryPending || m.includePendingRetries === true)
        ) {
          doomed.add(run.id);
        }
      }
      // A retry stays while the run it retries is kept: a resurrect of that run
      // would otherwise find its chain broken.
      for (let changed = true; changed; ) {
        changed = false;
        for (const id of [...doomed]) {
          const parent = tx.run(tx.run(id)!.retryOf ?? '');
          if (parent && !doomed.has(parent.id)) {
            doomed.delete(id);
            changed = true;
          }
        }
      }
      for (const id of doomed) tx.deleteRun(id);
      return {};
    }
    case 'runner.hello':
      return onHello(tx, m);
    case 'runner.ping':
      return onPing(tx, m);
    case 'runner.metrics':
      return onMetrics(tx, m);
    case 'runner.accept':
      return onAccept(tx, m);
    case 'runner.decline':
      return onDecline(tx, m);
    case 'runner.run_status':
      return onRunStatus(tx, m);
    case 'runner.metamorphed':
      return onTransformed(tx, m, 'metamorph');
    case 'runner.rebooted':
      return onTransformed(tx, m, 'reboot');
    case 'runner.drained':
      return onDrained(tx, m);
    case 'runner.queue_open':
      return onQueueOpen(tx, m);
    case 'runner.disconnected':
      return onDisconnected(tx, m);
    case 'timer.fired':
      return onTimer(tx, m);
  }
}

/**
 * Run the checks of `runner.queue_open` (connection, claim and epoch, the
 * offer-not-accepted rule, queue ownership) without changing any state.
 * A host that keeps a named queue itself calls this and answers
 * `queue_opened` with `hosted: true` only when it returns `{ ok: true }`;
 * otherwise it relays the rejection. It never steps the machine, so the
 * host's state stays as it was.
 */
export function checkQueueOpen(
  state: ProtocolState,
  message: Message,
  now: number,
  observed: Observations = {}
): { ok: true } | { ok: false; rejection: Rejection } {
  if (message.type !== 'runner.queue_open') {
    return {
      ok: false,
      rejection: { code: 'invalid_message', message: 'checkQueueOpen needs a runner.queue_open' },
    };
  }
  // step is pure: its new state is dropped, so nothing is claimed or sent.
  const r = step(state, message, now, observed);
  return r.rejection ? { ok: false, rejection: r.rejection } : { ok: true };
}

/**
 * Keep only usable observations: finite, not in the future, for a runner
 * ID that can be a record key.
 */
function sanePings(observed: Observations, now: number): Record<string, number> {
  const out: Record<string, number> = {};
  const pings = observed.lastPingAt;
  if (typeof pings !== 'object' || pings === null) return out;
  for (const [runnerId, at] of Object.entries(pings)) {
    if (runnerId === '__proto__') continue;
    if (typeof at === 'number' && Number.isFinite(at) && at <= now) out[runnerId] = at;
  }
  return out;
}

/**
 * An observed ping on the current socket, newer than the offline window,
 * proves an OFFLINE runner is back: the same transition a routed message
 * makes (flag, `online`, deadline re-armed from that ping).
 */
function reviveFromPings(tx: Tx): void {
  for (const [runnerId, at] of Object.entries(tx.pings)) {
    const r = tx.runner(runnerId);
    if (!r || r.revoked || !r.offline || r.connectionId === null) continue;
    if (tx.now - at >= tx.config.offlineAfterMs) continue;
    const m = tx.mutRunner(runnerId);
    m.offline = false;
    // Persist it as the sign of life, as a routed ping would (never backwards),
    // so the next step without the observation doesn't see a stale runner.
    m.lastSeenAt = Math.max(m.lastSeenAt ?? at, at);
    tx.emit({ type: 'runner_status_changed', runnerId, status: 'online' });
    m.offlineCheckAt = at + tx.config.offlineAfterMs;
    tx.schedule({ kind: 'offline', runnerId }, m.offlineCheckAt);
  }
}

// ── dispatch ───────────────────────────────────────────────────────────────

/**
 * Offer queued runs (FIFO) to eligible runners: repeatedly, the oldest queued
 * run that fits a runner with a free slot. Runs of one requirement class fit
 * the same runners, and usage only grows during a pass, so only the head of
 * each class is looked at, and a class that fits nothing is done for the pass.
 * Cost: O(classes) per offer when nothing is held. Held runs (every fitting
 * runner declined them, for at most offerTimeoutMs) at a class head are skipped
 * one by one while any runner has a free slot, so a pass is O(held runs) and a
 * wake cycle in which a runner declines all of them is O(held^2).
 */
function dispatch(tx: Tx): void {
  const classes = tx.queuedClasses();
  if (classes.length === 0) return;

  const usage = new Map<string, { slots: number; memoryMb: number }>();
  for (const id of tx.activeIds()) {
    const run = tx.run(id)!;
    if (run.runnerId !== null && SLOT_USING_STATUSES.includes(run.status)) {
      const u = usage.get(run.runnerId) ?? { slots: 0, memoryMb: 0 };
      u.slots += 1;
      u.memoryMb += run.memoryMb;
      usage.set(run.runnerId, u);
    }
  }
  const runners = tx.allRunners().filter((r) => {
    if (r.revoked || r.mode !== 'active' || r.connectionId === null || r.offline) return false;
    const last = lastSignOfLife(r, has(tx.pings, r.id) ? tx.pings[r.id] : undefined);
    return last !== null && tx.now - last < tx.config.unhealthyAfterMs;
  });
  if (runners.length === 0) return;
  const anyFree = () => runners.some((r) => (usage.get(r.id)?.slots ?? 0) < r.capacity.slots);
  const fitting = (q: RunRecord) =>
    runners.filter((r) => {
      const u = usage.get(r.id) ?? { slots: 0, memoryMb: 0 };
      return (
        u.slots < r.capacity.slots &&
        u.memoryMb + q.memoryMb <= r.capacity.memoryMb &&
        q.labels.every((l) => r.labels.includes(l)) &&
        (r.exclusiveLabels ?? []).every((l) => q.labels.includes(l))
      );
    });

  // Per class: how many runs at its head were skipped this pass (skipped runs: all declined, held).
  const skipped = new Map<string, number>(classes.map((c) => [c, 0]));
  for (;;) {
    if (!anyFree()) return;
    let best: { cls: string; q: RunRecord; fits: RunnerRecord[] } | null = null;
    for (const [cls, skip] of skipped) {
      const id = tx.queuedIn(cls)[skip];
      if (id === undefined) {
        skipped.delete(cls);
        continue;
      }
      const q = tx.run(id)!;
      if (best !== null && best.q.order < q.order) continue;
      const fits = fitting(q);
      if (fits.length === 0) {
        skipped.delete(cls); // fits nothing now, so nothing later in this pass
        continue;
      }
      best = { cls, q, fits };
    }
    if (best === null) return;
    const { cls, q, fits } = best;
    // A hold that has passed ends the declines: everyone is asked again.
    const holdOver = q.offerHoldUntil !== undefined && q.offerHoldUntil <= tx.now;
    const candidates = fits.filter((r) => holdOver || !q.declinedBy.includes(r.id));
    if (candidates.length === 0 && q.offerHoldUntil !== undefined) {
      skipped.set(cls, skipped.get(cls)! + 1); // held: nothing to change
      continue;
    }
    const run = tx.mutRun(q.id);
    if (holdOver) {
      run.declinedBy = [];
      delete run.offerHoldUntil;
    }
    if (candidates.length === 0) {
      // Every runner that fits has declined. Hold the run until its wake-up
      // (now + offerTimeoutMs): a runner that declines every offer is asked
      // once per offer timeout, not at round-trip speed (a start-over in the
      // same pass made the declines of N runs count like a binary counter).
      // The declines stay recorded during the hold, so a runner that connects
      // or frees a slot meanwhile and has not declined the run still gets it,
      // and the runs behind it are offered in this pass. When the wake fires
      // the hold is over and everyone is asked again.
      if (run.offerHoldUntil === undefined) {
        run.offerHoldUntil = tx.now + tx.config.offerTimeoutMs;
        tx.schedule({ kind: 'offer', runId: run.id }, run.offerHoldUntil);
      }
      skipped.set(cls, skipped.get(cls)! + 1);
      continue;
    }
    const free = (r: RunnerRecord) => r.capacity.slots - (usage.get(r.id)?.slots ?? 0);
    // Reserved runners first, packed (fewest free) so idle ones show up; then the others, most free first.
    const reserved = (r: RunnerRecord) => ((r.exclusiveLabels ?? []).length > 0 ? 1 : 0);
    candidates.sort(
      (a, b) =>
        reserved(b) - reserved(a) ||
        (reserved(a) ? free(a) - free(b) : free(b) - free(a)) ||
        (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    );
    const chosen = candidates[0]!;
    run.epoch += 1;
    delete run.lastMetamorphN;
    delete run.lastRebootN;
    delete run.lastMetamorphDone;
    delete run.lastRebootDone;
    run.runnerId = chosen.id;
    run.offerExpiresAt = tx.now + tx.config.offerTimeoutMs;
    tx.setStatus(run, 'LEASED');
    tx.schedule({ kind: 'offer', runId: run.id }, run.offerExpiresAt);
    tx.sendToRunner(chosen.id, {
      type: 'offer',
      runId: run.id,
      epoch: run.epoch,
      leaseTtlMs: tx.config.leaseTtlMs,
    });
    const u = usage.get(chosen.id) ?? { slots: 0, memoryMb: 0 };
    usage.set(chosen.id, { slots: u.slots + 1, memoryMb: u.memoryMb + run.memoryMb });
  }
}

// ── entry point ────────────────────────────────────────────────────────────

/**
 * The reducer: `(state, message, now) → { state, effects }`.
 *
 * - Pure: no I/O, no clock, no randomness. `now` is the server time in ms.
 * - Never throws. Malformed messages and illegal transitions come back as a
 *   typed `rejection`; an internal bug comes back as `internal_error` with
 *   the input state unchanged. Commit the returned state and apply the
 *   effects even when there is a rejection: due deadlines (and, for a report
 *   on an unrecoverable LOST run, its abort) still happened.
 * - Never mutates `state`. If nothing changed, the same object is returned.
 * - Deadlines that are due at `now` are applied before the message, so the
 *   result doesn't depend on whether the host's timer fired first. A
 *   message that fails validation returns the state unchanged, deadlines
 *   included; the next valid step applies them.
 */
export function step(
  state: ProtocolState,
  message: Message,
  now: number,
  observed: Observations = {}
): StepResult {
  try {
    const invalid = validateMessage(message);
    if (invalid !== null)
      return { state, effects: [], rejection: { code: 'invalid_message', message: invalid } };
    if (!Number.isSafeInteger(now) || now < 0 || now > MAX_NOW_MS) {
      return {
        state,
        effects: [],
        rejection: {
          code: 'invalid_message',
          message: `now must be an integer timestamp in 0..${MAX_NOW_MS} (ms)`,
        },
      };
    }
    const tx = new Tx(state, now, sanePings(observed, now));
    tx.stampLegacy();
    settleAll(tx);
    reviveFromPings(tx);
    const outcome = handle(tx, message);
    dispatch(tx);
    return { state: tx.finish(), effects: tx.effects, ...outcome };
  } catch (err) {
    return {
      state,
      effects: [],
      rejection: {
        code: 'internal_error',
        message: err instanceof Error ? err.message : String(err),
      },
    };
  }
}
