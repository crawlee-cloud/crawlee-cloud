/**
 * Types for the runner protocol v2 server-side state machine.
 *
 * Everything here is plain JSON (no Map, Set, Date or class instances), so a
 * host can persist the state as-is and replay messages against it.
 */

// ── Run lifecycle ──────────────────────────────────────────────────────────

export type RunStatus =
  | 'QUEUED'
  | 'LEASED'
  | 'STARTING'
  | 'RUNNING'
  | 'ABORTING'
  | 'TIMING_OUT'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'ABORTED'
  | 'TIMED_OUT'
  | 'LOST';

export type TerminalRunStatus = 'SUCCEEDED' | 'FAILED' | 'ABORTED' | 'TIMED_OUT';

/** Run statuses as the Apify API returns them. */
export type ApifyRunStatus =
  | 'READY'
  | 'RUNNING'
  | 'SUCCEEDED'
  | 'FAILED'
  | 'TIMING-OUT'
  | 'TIMED-OUT'
  | 'ABORTING'
  | 'ABORTED';

/** Statuses a runner may propose for a run it holds. */
export type RunnerReportedStatus = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'ABORTED' | 'TIMED_OUT';

export interface ProtocolConfig {
  offerTimeoutMs: number;
  leaseTtlMs: number;
  lostGraceMs: number;
  /**
   * How long past its lease a runner may keep a container running without hearing
   * from the API. Must be at least the runner's RUNNER_LEASE_GRACE_SECS: it sets how
   * long a resurrect is held back after the machine ends a life on its own.
   */
  runnerLeaseGraceMs: number;
  unhealthyAfterMs: number;
  offlineAfterMs: number;
  keySwapWindowMs: number;
  /** How long `ABORTING` / `TIMING_OUT` may last before the run ends anyway. */
  stopTimeoutMs: number;
}

export interface RunLease {
  /** Server time the runner accepted the offer. */
  startedAt: number;
  /** Server time the lease lapses unless renewed. */
  expiresAt: number;
  /**
   * The expiry the runner was last granted, before a stop deadline shortened
   * `expiresAt`. Absent in older stored state (then `expiresAt` stands).
   */
  grantedUntil?: number;
}

export interface RunLost {
  /** When the lease lapsed (server-computed from the last renewal). */
  at: number;
  graceEndsAt: number;
  /** Status the run had when its lease lapsed; recovery returns to it. */
  from: 'STARTING' | 'RUNNING';
}

export interface RunRecord {
  id: string;
  status: RunStatus;
  /** FIFO position for dispatch. */
  order: number;
  createdAt: number;
  /**
   * Lease epoch, the fencing token. Incremented on every offer. Any runner
   * message for this run carrying another epoch is rejected.
   */
  epoch: number;
  /** Runner that holds (or was offered) the current epoch. */
  runnerId: string | null;
  /** Highest state-change sequence number applied. */
  lastSeq: number;
  memoryMb: number;
  labels: string[];
  /** Run timeout in ms, 1..MAX_TIMER_MS; null (or 0 on create, as in Apify) is no limit. */
  timeoutMs: number | null;
  /** Run timeout deadline: set at accept when the run has a timeout. */
  timeoutAt: number | null;
  maxRetriesOnLost: number;
  attempt: number;
  retryOf: string | null;
  /**
   * The lineage the run belongs to: the first run's id, shared by its retries
   * and every life. A resurrect is refused while another held run of the
   * lineage is going or inside its window. Absent in state saved before it
   * existed: the oldest held ancestor's id then stands in.
   */
  lineageId?: string;
  retryRunId: string | null;
  /**
   * Set when grace expiry emitted `create_retry_run`: the only state in which
   * an `api.create_run` with `retryOf` this run is accepted. Cleared by it.
   */
  retryPending: boolean;
  offerExpiresAt: number | null;
  /** Runners that declined or let an offer for this run expire. */
  declinedBy: string[];
  /**
   * Set when every fitting runner has declined a queued run: it is not offered
   * again before this time (its offer wake fires then), so a runner that
   * declines every offer is asked once per offer timeout, not at round-trip
   * speed. Absent means no hold (also a record stored before the field
   * existed); removed when the run leaves QUEUED.
   */
  offerHoldUntil?: number;
  lease: RunLease | null;
  lost: RunLost | null;
  /**
   * Set when the run starts stopping (`ABORTING` / `TIMING_OUT`): the lease
   * is never renewed past it, so the stop ends by then whatever the runner says.
   */
  stopDeadlineAt: number | null;
  /**
   * Set by the host when the run must not be recovered (for example a
   * spending cap stopped its lease renewal). Renewals are ignored, and a
   * reconnect aborts the run instead of recovering it.
   */
  unrecoverable: string | null;
  statusMessage: string | null;
  finishedAt: number | null;
  /** How many times the run was resurrected. Missing means 0 (a record stored before resurrect existed). */
  life?: number;
  /** Completed metamorphs. Missing means 0 (a record stored before metamorph existed). */
  transformCount?: number;
  /** Completed reboots. Missing means 0. */
  restartCount?: number;
  /**
   * The highest metamorph / reboot number issued in the current epoch. Missing means the completed count, so a
   * record stored before this field behaves as before. It is kept when a pending request is cleared, so an issued
   * `n` is never issued again within an epoch (the sealed spec's AAD names `n`); a new epoch starts it afresh,
   * which is safe because the AAD names the epoch too.
   */
  lastMetamorphN?: number;
  lastRebootN?: number;
  /**
   * The issued number of the last completed request, per kind and epoch. A repeat of it is a duplicate; missing
   * means the completed count (a record stored before this field). Reset with `lastMetamorphN` / `lastRebootN`.
   */
  lastMetamorphDone?: number;
  lastRebootDone?: number;
  /**
   * A metamorph or reboot the runner has been asked for and has not answered. `n` is the number issued
   * (the highest issued so far in this epoch + 1). At most one at a time; cleared when the run finishes or the
   * runner reconnects without the capability.
   */
  pendingTransform?: { kind: 'metamorph' | 'reboot'; n: number };
  /**
   * Set when the machine itself ended the run (the LOST grace ran out, or a
   * stop deadline passed) without hearing from the runner. Until then (or until
   * that runner is told to kill the container) the old container may still be
   * running, so `api.resurrect_run` is refused. Missing or null: nothing pending.
   */
  unconfirmedUntil?: number | null;
}

export type RunnerMode = 'active' | 'draining' | 'drained';

export interface RunnerCapacity {
  /** Total run slots. */
  slots: number;
  /** Total memory for runs, in MB. */
  memoryMb: number;
}

export interface KeySwap {
  at: number;
  from: string;
  to: string;
}

export interface RunnerRecord {
  id: string;
  revoked: boolean;
  mode: RunnerMode;
  /** Current connection, or null when disconnected. */
  connectionId: string | null;
  /** Process instance behind the current connection (from hello). */
  instanceId: string | null;
  capacity: RunnerCapacity;
  labels: string[];
  /**
   * Labels the runner is reserved for: it is offered only runs carrying all of them, and such runners are packed
   * (fewest free slots first). Optional so records persisted without it stay valid; absent means none.
   */
  exclusiveLabels?: string[];
  lastSeenAt: number | null;
  offline: boolean;
  /** Deadline for the OFFLINE check. */
  offlineCheckAt: number | null;
  /** Connection replacements between different instances (stolen-key detection). */
  swaps: KeySwap[];
  /**
   * What the current connection advertised in its hello, `true` values only (replaced at every hello). Optional
   * so records persisted without it stay valid; absent means none.
   */
  capabilities?: { metamorph?: true; reboot?: true };
}

export interface ProtocolState {
  version: 1;
  config: ProtocolConfig;
  /**
   * Runs, split into shards by `runShardKey(runId, runShardCount)`, so a
   * step that writes a run copies one shard rather than every run. Read them
   * with `getRun` and `listRuns`.
   */
  runShards: Record<string, Record<string, RunRecord>>;
  /** Fixed when the state is created; never change it on a persisted state. */
  runShardCount: number;
  /**
   * Indexes over the runs, kept by the machine so a step doesn't scan every run:
   * IDs of `QUEUED` runs grouped by requirement class (`requirementClass`:
   * memory and labels), and IDs of the other unfinished runs (`LEASED`
   * through `LOST`), each list in `order` (FIFO). Derived data: hosts persist them
   * with the rest of the state but must never edit the runs behind the
   * machine's back, or a run missing from its index is never dispatched or
   * settled.
   */
  queued: Record<string, string[]>;
  active: string[];
  runners: Record<string, RunnerRecord>;
  /** Named local queue → owning runner. */
  namedQueues: Record<string, string>;
  nextOrder: number;
  /**
   * Set once every held run has a `lineageId`. A state saved before the field
   * existed lacks it: the first step stamps each held record from its retry
   * chain, before a prune can remove its ancestors.
   */
  lineageStamped?: true;
}

// ── Timers ─────────────────────────────────────────────────────────────────

export type RunTimerKind = 'offer' | 'lease' | 'grace' | 'run_timeout';

export type TimerRef =
  | { kind: RunTimerKind; runId: string }
  | { kind: 'offline'; runnerId: string };

// ── Messages (input) ───────────────────────────────────────────────────────

export interface LeaseClaim {
  runId: string;
  epoch: number;
}

export interface CreateRunMessage {
  type: 'api.create_run';
  runId: string;
  memoryMb?: number;
  labels?: string[];
  timeoutMs?: number | null;
  maxRetriesOnLost?: number;
  /** Set when the host creates this run as a retry of a lost run. */
  retryOf?: string;
  attempt?: number;
  /** A new run starts its own lineage (default: its id); a retry takes its original's. The host may name one for a run it recreates. A retry's `lineageId`, if given, must equal its held original's lineage (else `invalid_message`). */
  lineageId?: string;
}

/**
 * Bring a finished run back as a new life, at a higher epoch. `minEpoch` is a
 * floor the host sets to its highest known epoch for the run + 1, and `minLife`
 * the host's last known life + 1 (at least 1). Both are required when the
 * machine no longer holds the run (it was pruned): the run then restarts at
 * exactly that epoch and life. For a known run the result is epoch
 * `max(epoch, minEpoch - 1) + 1` and life `max(life + 1, minLife ?? 0)`. Both
 * are at most 2^52, so epoch + 2 stays a safe integer.
 *
 * Refused (nothing changes) while: the previous life was ended by the machine
 * without the runner's word and neither the runner has been fenced since nor
 * `leaseEnd + max(lostGraceMs, runnerLeaseGraceMs) + stopTimeoutMs` has passed (a kill extends it) (`previous_life_unconfirmed`; retry
 * later); the run is marked unrecoverable and `clearUnrecoverable` is not true
 * (`unrecoverable`); any other run the machine holds with the same `lineageId` (or in its retry links, up or down) is unfinished or has a retry pending, or has a missing or over-long link (`retry_exists`); or is inside its own window (`previous_life_unconfirmed`). A live or retry-pending run wins: if any such run exists the answer is `retry_exists`, even when another run is inside a window.
 */
export interface ResurrectRunMessage {
  type: 'api.resurrect_run';
  runId: string;
  timeoutMs?: number | null;
  labels?: string[];
  maxRetriesOnLost?: number;
  memoryMb?: number;
  minEpoch?: number;
  minLife?: number;
  /** Only used for a pruned run (the machine holds no record): its retry attempt and original. */
  attempt?: number;
  retryOf?: string;
  /**
   * Only used for a pruned run: the lineage it belongs to. If `retryOf` names a run the machine
   * holds, that run's lineage is used and a different `lineageId` is `invalid_message`. If the
   * run is a retry (`retryOf` set or `attempt` > 0) and its original is no longer held,
   * `lineageId` is required (`invalid_message` without it). Only a run with no `retryOf` and
   * attempt 0 defaults to its own id. Host obligations for a pruned run: pass the run's true
   * `attempt`/`retryOf` pair, and the true `lineageId` if it was created with a named lineage or
   * is a retry. The machine refuses only what the records it still holds can prove: it scans the
   * given lineage, the run's own id and `retryOf` as family names, and refuses while any held
   * member is live, has a retry pending or is inside its window.
   */
  lineageId?: string;
  /** Required to resurrect a run the host marked unrecoverable; the mark is then cleared. */
  clearUnrecoverable?: boolean;
}

/** Ask the runner holding a RUNNING run to replace its container with another Actor's (keeps the epoch). */
export interface MetamorphMessage {
  type: 'api.metamorph';
  runId: string;
}

/** Ask the runner holding a RUNNING run to restart its container (keeps the epoch). */
export interface RebootMessage {
  type: 'api.reboot';
  runId: string;
}

export interface AbortRunMessage {
  type: 'api.abort';
  runId: string;
}

/** `PUT /actor-runs/:id` with a status: server-checked, only aborting is allowed. */
export interface SetStatusMessage {
  type: 'api.set_status';
  runId: string;
  status: string;
}

export interface DrainMessage {
  type: 'api.drain';
  runnerId: string;
}

export interface ResumeMessage {
  type: 'api.resume';
  runnerId: string;
}

export interface ReleaseQueueMessage {
  type: 'api.release_queue';
  queueName: string;
}

/** The host enrolled (or re-enrolled) a runner key. Clears a revocation. */
export interface RunnerEnrolledMessage {
  type: 'host.runner_enrolled';
  runnerId: string;
}

/**
 * The host is about to delete a runner's machine: forget the runner. Refused
 * (`runner_busy`) while it is offered or holds a run, so once accepted no lease
 * can land on it. A `LOST` run does not count; it keeps its `runnerId` and
 * resolves as usual. An unknown runner is a no-op.
 */
export interface RunnerRemovedMessage {
  type: 'host.runner_removed';
  runnerId: string;
}

/**
 * Drop finished runs from the state. The machine never forgets a run by
 * itself, so without this the state (and what the host persists) grows with
 * history; steps themselves don't scan finished runs. A long-lived host
 * should send it regularly (it keeps its own run history elsewhere). Runs that finished
 * at or after `finishedBefore`, unfinished runs, and runs still waiting for
 * a retry (`retryPending`) are kept. A runner message about a pruned run is
 * `unknown_run` (kill), as it would be `run_terminal` before.
 */
export interface PruneRunsMessage {
  type: 'host.prune_runs';
  finishedBefore: number;
  /**
   * Also drop runs still waiting for a retry, so a retry the host never
   * minted (a lost `create_retry_run` effect) can't pin its run forever.
   * The retry can't be linked afterwards (`invalid_retry`).
   */
  includePendingRetries?: boolean;
}

export interface MarkUnrecoverableMessage {
  type: 'host.mark_unrecoverable';
  runId: string;
  reason: string;
}

/** Sent by the host after the runner signed the nonce (auth is the host's job). */
export interface RunnerHelloMessage {
  type: 'runner.hello';
  runnerId: string;
  connectionId: string;
  /** Random per runner process; tells a reconnect from a second machine. */
  instanceId: string;
  capacity: RunnerCapacity;
  labels: string[];
  /**
   * Set by the host, on every hello (absent means none). Each must be in `labels`. See `RunnerRecord`.
   * The runner never supplies it: a host must set it itself and strip any runner-sent value before calling `step`,
   * or a runner could reserve itself for runs of its choice. A change on the same connection withdraws offers that
   * no longer fit; leases already running continue.
   */
  exclusiveLabels?: string[];
  leases: LeaseClaim[];
  /**
   * What this runner can do beyond the base protocol. Hosts that do not know the field ignore it. Only the literal
   * `true` counts: `proxyGateway: true` means the runner runs the per-run proxy gateway, upstream mode included.
   */
  capabilities?: RunnerCapabilities;
}

export interface RunnerCapabilities {
  proxyGateway?: boolean;
  /** The gateway also serves `apify` mode (the account's own Apify Proxy). The control plane maps it to its own runner label. */
  apifyProxy?: boolean;
  /** The runner can run another Actor in a `RUNNING` run when told to (`metamorph`). */
  metamorph?: boolean;
  /** The runner can restart a `RUNNING` run's container when told to (`reboot`). */
  reboot?: boolean;
}

/** For hosts that route pings through the machine. Hosts that answer pings with an auto-response pass observed pings instead. */
export interface RunnerPingMessage {
  type: 'runner.ping';
  runnerId: string;
  connectionId: string;
}

export interface RunnerMetricsMessage {
  type: 'runner.metrics';
  runnerId: string;
  connectionId: string;
  capacity?: RunnerCapacity;
  leases: LeaseClaim[];
}

export interface RunnerAcceptMessage {
  type: 'runner.accept';
  runnerId: string;
  connectionId: string;
  runId: string;
  epoch: number;
}

export interface RunnerDeclineMessage {
  type: 'runner.decline';
  runnerId: string;
  connectionId: string;
  runId: string;
  epoch: number;
}

export interface RunnerRunStatusMessage {
  type: 'runner.run_status';
  runnerId: string;
  connectionId: string;
  runId: string;
  epoch: number;
  seq: number;
  status: RunnerReportedStatus;
  statusMessage?: string;
  /** Runner clock. Recorded nowhere: lease bounds use server time only. */
  reportedAt?: number;
}

/** The runner swapped the run's container for the metamorph request `n`. */
export interface RunnerMetamorphedMessage {
  type: 'runner.metamorphed';
  runnerId: string;
  connectionId: string;
  runId: string;
  epoch: number;
  n: number;
}

/** The runner restarted the run's container for the reboot request `n`. */
export interface RunnerRebootedMessage {
  type: 'runner.rebooted';
  runnerId: string;
  connectionId: string;
  runId: string;
  epoch: number;
  n: number;
}

export interface RunnerDrainedMessage {
  type: 'runner.drained';
  runnerId: string;
  connectionId: string;
}

export interface RunnerQueueOpenMessage {
  type: 'runner.queue_open';
  runnerId: string;
  connectionId: string;
  runId: string;
  epoch: number;
  queueName: string;
}

export interface RunnerDisconnectedMessage {
  type: 'runner.disconnected';
  runnerId: string;
  connectionId: string;
}

export interface TimerFiredMessage {
  type: 'timer.fired';
  timer: TimerRef;
}

export type Message =
  | CreateRunMessage
  | ResurrectRunMessage
  | MetamorphMessage
  | RebootMessage
  | AbortRunMessage
  | SetStatusMessage
  | DrainMessage
  | ResumeMessage
  | ReleaseQueueMessage
  | RunnerEnrolledMessage
  | RunnerRemovedMessage
  | MarkUnrecoverableMessage
  | PruneRunsMessage
  | RunnerHelloMessage
  | RunnerPingMessage
  | RunnerMetricsMessage
  | RunnerAcceptMessage
  | RunnerDeclineMessage
  | RunnerRunStatusMessage
  | RunnerMetamorphedMessage
  | RunnerRebootedMessage
  | RunnerDrainedMessage
  | RunnerQueueOpenMessage
  | RunnerDisconnectedMessage
  | TimerFiredMessage;

export type MessageType = Message['type'];

/**
 * Facts the host observed outside the machine. An edge host may answer pings
 * with an auto-response and reads the last ping time when it wakes; it passes
 * it here instead of writing it into the state.
 */
export interface Observations {
  /** runnerId → server time of the last ping seen on its current socket. */
  lastPingAt?: Record<string, number>;
}

// ── Effects (output) ───────────────────────────────────────────────────────

/** A job spec sealed to one runner (see the runner-v2 README, "Job spec envelope"). All fields base64. */
export interface SealedJobSpec {
  v: 1;
  /** Ephemeral X25519 public key (32 bytes). */
  epk: string;
  /** AES-GCM nonce (12 bytes). */
  iv: string;
  /** Ciphertext with the 16-byte tag appended. */
  ct: string;
}

/** Messages the control plane sends to a runner. */
export type ServerMessage =
  | { type: 'offer'; runId: string; epoch: number; leaseTtlMs: number; jobSpec?: SealedJobSpec }
  | { type: 'lease_revoked'; runId: string; epoch: number; reason: string }
  | { type: 'abort'; runId: string; epoch: number; reason: 'user' | 'timeout' }
  | {
      type: 'metamorph';
      runId: string;
      epoch: number;
      /** The request number: the run's metamorph count + 1. The runner echoes it in `runner.metamorphed`. */
      n: number;
      /** Sealed with AAD `<runId>\n<epoch>\nmetamorph:<n>` (the host attaches it, as for an offer). */
      jobSpec?: SealedJobSpec;
    }
  | { type: 'reboot'; runId: string; epoch: number; n: number }
  | { type: 'ack'; runId: string; seq: number }
  | {
      type: 'queue_opened';
      runId: string;
      queueName: string;
      /** Set by a host that keeps the named queue itself; then `queueId` is the storage ID to use. */
      hosted?: true;
      queueId?: string;
    }
  | { type: 'queue_refused'; runId: string; queueName: string; code: string; message: string }
  | { type: 'drain' }
  | { type: 'resume' }
  | { type: 'welcome'; features?: string[] };

export type ServerMessageType = ServerMessage['type'];

export type WebhookEventType =
  | 'ACTOR.RUN.CREATED'
  | 'ACTOR.RUN.RESURRECTED'
  | 'ACTOR.RUN.SUCCEEDED'
  | 'ACTOR.RUN.FAILED'
  | 'ACTOR.RUN.ABORTED'
  | 'ACTOR.RUN.TIMED_OUT';

export type RunnerStatusChange =
  | 'online'
  | 'offline'
  | 'draining'
  | 'drained'
  | 'active'
  | 'revoked';

export type Effect =
  | { type: 'send'; runnerId: string; connectionId: string; message: ServerMessage }
  | { type: 'close_socket'; runnerId: string; connectionId: string; reason: string }
  | { type: 'schedule_timer'; timer: TimerRef; at: number }
  | { type: 'cancel_timer'; timer: TimerRef }
  | {
      type: 'run_status_changed';
      runId: string;
      from: RunStatus;
      to: RunStatus;
      at: number;
      apifyStatus: ApifyRunStatus;
    }
  | { type: 'emit_webhook'; eventId: string; eventType: WebhookEventType; runId: string }
  | { type: 'lease_started'; runId: string; runnerId: string; epoch: number; at: number }
  | {
      type: 'lease_ended';
      runId: string;
      runnerId: string;
      epoch: number;
      startedAt: number;
      at: number;
      reason: string;
    }
  | { type: 'run_restarted'; runId: string; restartCount: number }
  | { type: 'create_retry_run'; fromRunId: string; attempt: number }
  | { type: 'runner_status_changed'; runnerId: string; status: RunnerStatusChange }
  | { type: 'alert'; kind: 'runner_offline' | 'key_revoked'; runnerId: string }
  | { type: 'revoke_key'; runnerId: string; reason: string };

export type EffectType = Effect['type'];

// ── Rejections ─────────────────────────────────────────────────────────────

export type RejectionCode =
  | 'invalid_message'
  | 'unknown_run'
  | 'unknown_runner'
  | 'duplicate_run'
  | 'invalid_retry'
  | 'runner_revoked'
  | 'stale_connection'
  | 'stale_epoch'
  | 'not_lease_holder'
  | 'stale_transform'
  | 'not_supported'
  | 'run_terminal'
  | 'illegal_transition'
  | 'previous_life_unconfirmed'
  | 'unrecoverable'
  | 'retry_exists'
  | 'offer_not_pending'
  | 'not_draining'
  | 'leases_active'
  | 'runner_busy'
  | 'queue_owned_by_other_runner'
  | 'internal_error';

export interface Rejection {
  code: RejectionCode;
  message: string;
  runId?: string;
  runnerId?: string;
  from?: RunStatus;
  to?: string;
}

export interface StepResult {
  state: ProtocolState;
  effects: Effect[];
  /**
   * Set when the message was refused. Effects may still be present (e.g. kill
   * a stale container), and so may state changes (due deadlines; the abort of
   * an unrecoverable LOST run): always commit `state` and apply `effects`.
   */
  rejection?: Rejection;
  /** Set when the message was an already-applied state change (replay); acked, nothing else. */
  duplicate?: true;
}
