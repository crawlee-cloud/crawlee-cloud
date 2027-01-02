/**
 * The runner protocol v2 host: runs the pure state machine of
 * @crawlee-cloud/runner-protocol (`step`) inside the API and carries out
 * everything it decides.
 *
 *  - Steps are serialised: one message at a time, its effects applied before
 *    the next one starts. Database effects (run rows, tokens, webhooks) are
 *    applied before any frame goes out, so a runner never hears of a status
 *    (say, the `ack` of its RUNNING report) before the API's own run row
 *    says so: the run's token works from the first request its container makes.
 *  - The machine's state is plain JSON, kept in memory and written to
 *    `runner_v2_host` (key `state`) after every step that changed it, one
 *    write at a time, latest state wins. The host runs on one API instance
 *    at a time (the caller holds an advisory lock, see index.ts).
 *  - Timers: `schedule_timer` / `cancel_timer` become `setTimeout`s keyed by
 *    `timerKey()`; a wake-up step every WAKE_MS applies any deadline whose
 *    timer was lost (a restart), since every step applies what is due.
 *  - Sockets: the connection code (socket.ts) authenticates a runner, then
 *    hands its frames here; `send` and `close_socket` effects go back out on
 *    the connection the machine names. Pings are answered here and passed to
 *    the machine as observations, never written into the state.
 *  - Dispatch: READY runs of the `runs` table are taken (dispatch_protocol =
 *    'v2') only while connected v2 runners have free slots, so v1 runners
 *    keep everything else (see `feed`).
 */
import type { KeyObject } from 'node:crypto';
import type pg from 'pg';
import type { Redis } from 'ioredis';
import { nanoid } from 'nanoid';
import {
  createState,
  getRun,
  isTerminal,
  listRuns,
  MAX_TIMER_MS,
  offerAad,
  runnerHealth,
  SLOT_USING_STATUSES,
  step,
  timerKey,
  toApifyStatus,
  type Effect,
  type Message,
  type ProtocolState,
  type RunRecord,
  type ServerMessage,
  type StepResult,
  type TimerRef,
} from '@crawlee-cloud/runner-protocol';
import { sealJobSpec } from './crypto.js';
import type { JobSpec } from './job-spec.js';

export type HostDb = Pick<pg.Pool, 'query'>;

/** A signed-in runner connection, as the host sees it. */
export interface HostConnection {
  runnerId: string;
  connectionId: string;
  /** Raw X25519 public key job specs are sealed to. */
  encryptionKey: string;
  send(text: string): void;
  close(code: number, reason: string): void;
}

/** Why a spec could not be built. `permanent`: retrying the offer can't help, so the run fails. */
export class SpecError extends Error {
  constructor(
    message: string,
    readonly permanent: boolean
  ) {
    super(message);
  }
}

export interface HostDeps {
  db: HostDb;
  redis: Pick<Redis, 'pipeline' | 'rpush' | 'expire'>;
  signingKey: KeyObject;
  /** Builds the spec of one offer (job-spec.ts via index.ts); throws SpecError. */
  buildSpec: (runId: string, epoch: number, runnerId: string) => Promise<JobSpec>;
  log?: Pick<Console, 'info' | 'warn' | 'error'>;
  now?: () => number;
  /** Wake-up step interval (deadlines whose timer was lost). */
  wakeMs?: number;
  /** Dispatch / reconcile loop interval. */
  loopMs?: number;
  defaultMemoryMb?: number;
  /** Called after webhook deliveries were queued (index.ts sends them at once). */
  onWebhooksQueued?: () => void;
  /**
   * Called when a run ends FAILED in the machine (index.ts applies the
   * actor's retry policy, retry.ts). `infraFailure`: the machine ended it
   * without the runner's word (the LOST grace ran out).
   */
  onRunFailed?: (runId: string, opts: { infraFailure: boolean }) => Promise<void>;
}

const STATE_KEY = 'state';
const DB_TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT']);
/** `close_socket` reasons after which the runner must stop for good (runner-v2: 4403 revoked). */
const REVOKING_CLOSES = new Set(['runner_revoked', 'key_revoked', 'runner_removed']);
const LOG_KEY_TTL_SECS = 86400;
/** A log line longer than this is cut (the v1 runner's lines come from Docker's own framing). */
const MAX_LOG_LINE = 16 * 1024;
const PRUNE_EVERY_MS = 60 * 60_000;
const PRUNE_AGE_MS = 24 * 60 * 60_000;

export class RunnerV2Host {
  state: ProtocolState;
  private chain: Promise<unknown> = Promise.resolve();
  private readonly conns = new Map<string, HostConnection>();
  private readonly timers = new Map<string, NodeJS.Timeout>();
  /** runnerId → server time of the last ping on its current socket (observations, never state). */
  private readonly lastPingAt: Record<string, number> = {};
  /** Unterminated tail of each run's log output. */
  private readonly logTails = new Map<string, string>();
  private logChain: Promise<void> = Promise.resolve();
  private writing: Promise<void> | null = null;
  private dirty = false;
  private intervals: NodeJS.Timeout[] = [];
  private lastPrune = 0;
  private feeding = false;
  private stopped = false;
  private readonly log: Pick<Console, 'info' | 'warn' | 'error'>;
  private readonly now: () => number;

  private constructor(
    private readonly deps: HostDeps,
    state: ProtocolState
  ) {
    this.state = state;
    this.log = deps.log ?? console;
    this.now = deps.now ?? Date.now;
  }

  /** Loads the persisted state (or starts an empty one); every socket recorded in it is gone. */
  static async load(deps: HostDeps): Promise<RunnerV2Host> {
    const r = await deps.db.query<{ value: ProtocolState }>(
      'SELECT value FROM runner_v2_host WHERE key = $1',
      [STATE_KEY]
    );
    const host = new RunnerV2Host(deps, r.rows[0]?.value ?? createState());
    for (const runner of Object.values(host.state.runners)) {
      if (runner.connectionId !== null) {
        await host.dispatch({
          type: 'runner.disconnected',
          runnerId: runner.id,
          connectionId: runner.connectionId,
        });
      }
    }
    await host.wake();
    return host;
  }

  /** Starts the wake-up, dispatch and reconcile loops. */
  start(): void {
    const wakeMs = this.deps.wakeMs ?? 15_000;
    const loopMs = this.deps.loopMs ?? 2_000;
    this.intervals.push(setInterval(() => void this.wake(), wakeMs));
    this.intervals.push(
      setInterval(() => {
        void this.feed().catch((e: unknown) =>
          this.log.warn(`[runner-v2] dispatch: ${errText(e)}`)
        );
        void this.reconcile().catch((e: unknown) =>
          this.log.warn(`[runner-v2] reconcile: ${errText(e)}`)
        );
      }, loopMs)
    );
  }

  /** Stops loops and timers, closes every socket and writes the state one last time. */
  async stop(): Promise<void> {
    this.stopped = true;
    for (const i of this.intervals) clearInterval(i);
    this.intervals = [];
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    for (const c of this.conns.values()) c.close(1012, 'API restarting');
    this.conns.clear();
    await this.chain.catch(() => {});
    await this.flush();
    await this.logChain;
  }

  // ── stepping ──────────────────────────────────────────────────────────

  /**
   * Steps one message and applies its effects. `beforeEffects` runs after the
   * step and before any effect (the hello's `welcome` must precede the frames
   * the hello itself causes). Never rejects.
   */
  dispatch(m: Message, beforeEffects?: (r: StepResult) => void): Promise<StepResult> {
    const run = async (): Promise<StepResult> => {
      const r = step(this.state, m, this.now(), { lastPingAt: { ...this.lastPingAt } });
      if (r.state !== this.state) {
        this.state = r.state;
        this.persist();
      }
      if (r.rejection?.code === 'internal_error') {
        this.log.error(`[runner-v2] internal error on ${m.type}: ${r.rejection.message}`);
      }
      beforeEffects?.(r);
      await this.apply(r.effects);
      return r;
    };
    const p = this.chain.then(run, run);
    this.chain = p.catch(() => {});
    return p.catch((e: unknown) => {
      this.log.error(`[runner-v2] applying ${m.type} failed: ${errText(e)}`);
      return { state: this.state, effects: [] };
    });
  }

  /** A step that carries no news: it applies every deadline that is due. */
  wake(): Promise<StepResult> {
    const now = this.now();
    if (now - this.lastPrune >= PRUNE_EVERY_MS) {
      this.lastPrune = now;
      return this.dispatch({ type: 'host.prune_runs', finishedBefore: now - PRUNE_AGE_MS });
    }
    return this.dispatch({ type: 'host.prune_runs', finishedBefore: 0 });
  }

  private async apply(effects: Effect[]): Promise<void> {
    const sends: Extract<Effect, { type: 'send' }>[] = [];
    const closes: Extract<Effect, { type: 'close_socket' }>[] = [];
    for (const e of effects) {
      try {
        switch (e.type) {
          case 'send':
            sends.push(e);
            break;
          case 'close_socket':
            closes.push(e);
            break;
          case 'schedule_timer':
            this.setTimer(e.timer, e.at);
            break;
          case 'cancel_timer': {
            const k = timerKey(e.timer);
            clearTimeout(this.timers.get(k));
            this.timers.delete(k);
            break;
          }
          case 'run_status_changed':
            await this.onRunStatus(e);
            break;
          case 'emit_webhook':
            await this.onWebhook(e);
            break;
          case 'revoke_key':
            await this.deps.db.query(
              `UPDATE runner_v2_runners SET removed_at = NOW(), removed_reason = $2
               WHERE id = $1 AND removed_at IS NULL`,
              [e.runnerId, `key revoked: ${e.reason}`]
            );
            this.log.warn(`[runner-v2] runner ${e.runnerId} revoked: ${e.reason}`);
            break;
          case 'create_retry_run':
            // runs are created with maxRetriesOnLost 0, so the machine never asks
            this.log.warn(
              `[runner-v2] retry of ${e.fromRunId} requested; retries are not supported yet`
            );
            break;
          case 'runner_status_changed':
            this.log.info(`[runner-v2] runner ${e.runnerId}: ${e.status}`);
            break;
          case 'alert':
            this.log.warn(`[runner-v2] alert ${e.kind} for runner ${e.runnerId}`);
            break;
          case 'lease_started':
          case 'lease_ended':
          case 'run_restarted':
            break;
        }
      } catch (err) {
        this.log.error(`[runner-v2] effect ${e.type} failed: ${errText(err)}`);
      }
    }
    for (const s of sends) await this.deliver(s.runnerId, s.connectionId, s.message);
    for (const c of closes) {
      const conn = this.conns.get(c.connectionId);
      if (!conn || conn.runnerId !== c.runnerId) continue;
      this.conns.delete(c.connectionId);
      conn.close(
        REVOKING_CLOSES.has(c.reason) ? 4403 : c.reason === 'unknown_runner' ? 4401 : 4000,
        c.reason
      );
    }
  }

  private setTimer(timer: TimerRef, at: number): void {
    const k = timerKey(timer);
    clearTimeout(this.timers.get(k));
    if (this.stopped) return;
    const delay = Math.min(Math.max(at - this.now(), 0), MAX_TIMER_MS);
    this.timers.set(
      k,
      setTimeout(() => {
        this.timers.delete(k);
        void this.dispatch({ type: 'timer.fired', timer });
      }, delay)
    );
  }

  private async deliver(runnerId: string, connectionId: string, m: ServerMessage): Promise<void> {
    const conn = this.conns.get(connectionId);
    if (!conn || conn.runnerId !== runnerId) return; // dropped, as the protocol expects
    if (m.type !== 'offer') return conn.send(JSON.stringify(m));
    let spec: JobSpec;
    try {
      spec = await this.deps.buildSpec(m.runId, m.epoch, runnerId);
    } catch (err) {
      if (err instanceof SpecError && err.permanent) {
        void this.failRun(m.runId, err.message);
      } else {
        // the offer times out and the run is offered again
        this.log.warn(`[runner-v2] no job spec for run ${m.runId}: ${errText(err)}`);
      }
      return;
    }
    const jobSpec = sealJobSpec(
      JSON.stringify(spec),
      this.deps.signingKey,
      conn.encryptionKey,
      offerAad(m.runId, m.epoch)
    );
    conn.send(JSON.stringify({ ...m, jobSpec }));
  }

  // ── effects on the runs table ─────────────────────────────────────────

  private async onRunStatus(e: Extract<Effect, { type: 'run_status_changed' }>): Promise<void> {
    const run = getRun(this.state, e.runId);
    if (e.apifyStatus === 'RUNNING') {
      await this.deps.db.query(
        `UPDATE runs SET status = 'RUNNING', started_at = COALESCE(started_at, to_timestamp($2 / 1000.0)),
                runner_id = $3, runner_provider = 'runner-v2', modified_at = NOW()
          WHERE id = $1 AND status = 'READY'`,
        [e.runId, e.at, run?.runnerId ?? null]
      );
      return;
    }
    if (!isTerminal(e.to)) return; // READY, ABORTING, TIMING-OUT: the row keeps its status
    await this.deps.db.query(
      `UPDATE runs SET status = $2, finished_at = to_timestamp($3 / 1000.0), exit_code = $4,
              status_message = COALESCE(status_message, $5), modified_at = NOW()
        WHERE id = $1 AND status IN ('READY', 'RUNNING')`,
      [
        e.runId,
        e.apifyStatus,
        e.at,
        e.to === 'SUCCEEDED' ? 0 : null,
        run?.statusMessage?.slice(0, 1000) ?? null,
      ]
    );
    // the container is gone (or its runner was given up on): its token must not outlive it
    await this.deps.db.query('DELETE FROM run_tokens WHERE run_id = $1', [e.runId]);
    this.flushLogTail(e.runId);
    await this.lifecycleLog(e.runId, `Run finished on runner protocol v2: ${e.apifyStatus}`);
    if (e.apifyStatus === 'FAILED' && this.deps.onRunFailed) {
      await this.deps.onRunFailed(e.runId, { infraFailure: run?.unconfirmedUntil != null });
    }
  }

  /**
   * Terminal webhooks, queued as PENDING webhook_deliveries rows exactly like
   * the API's READY-abort (routes/runs.ts queueAbortedWebhooks), for the
   * runner's retry processor to send. The event follows the run row's final
   * status, which can differ from the machine's (Actor.fail() wins over the
   * container's exit, as with the v1 runner). A run aborted while READY
   * already had its deliveries queued by the API.
   */
  private async onWebhook(e: Extract<Effect, { type: 'emit_webhook' }>): Promise<void> {
    if (e.eventType === 'ACTOR.RUN.CREATED' || e.eventType === 'ACTOR.RUN.RESURRECTED') return;
    const r = await this.deps.db.query<{
      status: string;
      started_at: Date | null;
      actor_id: string;
      user_id: string;
    }>('SELECT status, started_at, actor_id, user_id FROM runs WHERE id = $1', [e.runId]);
    const row = r.rows[0];
    if (!row || !DB_TERMINAL.has(row.status)) return;
    if (row.status === 'ABORTED' && row.started_at === null) return;
    const eventType = `ACTOR.RUN.${row.status.replace('-', '_')}`;
    const hooks = await this.deps.db.query<{ id: string }>(
      `SELECT id FROM webhooks
        WHERE is_enabled = true AND $1 = ANY(event_types)
          AND (actor_id IS NULL OR actor_id = $2)
          AND (run_id IS NULL OR run_id = $3)
          AND user_id = $4`,
      [eventType, row.actor_id, e.runId, row.user_id]
    );
    for (const h of hooks.rows) {
      await this.deps.db.query(
        `INSERT INTO webhook_deliveries (id, webhook_id, run_id, event_type, status, attempt_count, max_attempts, next_retry_at)
         VALUES ($1, $2, $3, $4, 'PENDING', 0, 5, NOW())`,
        [nanoid(), h.id, e.runId, eventType]
      );
    }
    if (hooks.rows.length > 0) this.deps.onWebhooksQueued?.();
  }

  /** Fails a run the host cannot give a spec (image not pinned or not allowed, no owner). */
  async failRun(runId: string, message: string): Promise<void> {
    try {
      await this.deps.db.query(
        `UPDATE runs SET status = 'FAILED', status_message = $2, finished_at = NOW(), modified_at = NOW()
          WHERE id = $1 AND status IN ('READY', 'RUNNING')`,
        [runId, message.slice(0, 1000)]
      );
      await this.lifecycleLog(runId, `Run failed: ${message}`, 'ERROR');
    } catch (err) {
      this.log.error(`[runner-v2] failing run ${runId}: ${errText(err)}`);
    }
    // the machine ends it too (ABORTED there; the row keeps FAILED)
    await this.dispatch({ type: 'api.abort', runId });
  }

  // ── dispatch and reconcile ────────────────────────────────────────────

  /** Free slots and the largest free memory over runners that can take an offer now. */
  freeCapacity(): { slots: number; maxMemoryMb: number } {
    const now = this.now();
    const used = new Map<string, { slots: number; memoryMb: number }>();
    for (const id of this.state.active) {
      const run = getRun(this.state, id);
      if (!run?.runnerId || !SLOT_USING_STATUSES.includes(run.status)) continue;
      const u = used.get(run.runnerId) ?? { slots: 0, memoryMb: 0 };
      used.set(run.runnerId, { slots: u.slots + 1, memoryMb: u.memoryMb + run.memoryMb });
    }
    let slots = 0;
    let maxMemoryMb = 0;
    for (const r of Object.values(this.state.runners)) {
      if (r.connectionId === null || r.mode !== 'active') continue;
      if (runnerHealth(r, now, this.state.config, this.lastPingAt[r.id]) !== 'ONLINE') continue;
      const u = used.get(r.id) ?? { slots: 0, memoryMb: 0 };
      const free = r.capacity.slots - u.slots;
      if (free <= 0) continue;
      slots += free;
      maxMemoryMb = Math.max(maxMemoryMb, r.capacity.memoryMb - u.memoryMb);
    }
    return { slots, maxMemoryMb };
  }

  /**
   * Takes READY runs for v2 runners: as many as connected runners have free
   * slots, minus what the machine already has queued, and only runs whose
   * memory fits one of them. With no v2 runner online nothing is taken, so a
   * mixed install keeps running everything else on v1 runners. The claim is
   * the v1 runner's race-free pattern (FOR UPDATE SKIP LOCKED, re-checked
   * status), and v1 runners skip rows whose dispatch_protocol is set.
   */
  async feed(): Promise<number> {
    if (this.feeding || this.stopped) return 0;
    this.feeding = true;
    try {
      const { slots, maxMemoryMb } = this.freeCapacity();
      const queued = Object.values(this.state.queued).reduce((n, ids) => n + ids.length, 0);
      const want = Math.min(slots - queued, 20);
      if (want <= 0) return 0;
      const claimed = await this.deps.db.query<{
        id: string;
        memory_mbytes: number | null;
        timeout_secs: number | null;
      }>(
        `UPDATE runs SET dispatch_protocol = 'v2', modified_at = NOW()
          WHERE id IN (
            SELECT id FROM runs
             WHERE status = 'READY' AND dispatch_protocol IS NULL
               AND (run_after IS NULL OR run_after <= NOW())
               AND COALESCE(memory_mbytes, $2) <= $3
             ORDER BY created_at ASC
             LIMIT $1
             FOR UPDATE SKIP LOCKED
          ) AND status = 'READY'
        RETURNING id, memory_mbytes, timeout_secs`,
        [want, this.deps.defaultMemoryMb ?? 1024, maxMemoryMb]
      );
      for (const row of claimed.rows) await this.enqueueRun(row);
      return claimed.rows.length;
    } finally {
      this.feeding = false;
    }
  }

  private async enqueueRun(row: {
    id: string;
    memory_mbytes: number | null;
    timeout_secs: number | null;
  }): Promise<void> {
    const memoryMb = row.memory_mbytes ?? this.deps.defaultMemoryMb ?? 1024;
    const timeoutMs =
      row.timeout_secs && row.timeout_secs > 0
        ? Math.min(row.timeout_secs * 1000, MAX_TIMER_MS)
        : null;
    const known = getRun(this.state, row.id);
    const r = await this.dispatch(
      known
        ? { type: 'api.resurrect_run', runId: row.id, memoryMb, timeoutMs }
        : { type: 'api.create_run', runId: row.id, memoryMb, timeoutMs, maxRetriesOnLost: 0 }
    );
    if (r.rejection) {
      // not taken after all (e.g. a resurrect inside its previous life's window): hand it back
      this.log.warn(
        `[runner-v2] run ${row.id} not queued (${r.rejection.code}): ${r.rejection.message}`
      );
      await this.deps.db.query(
        `UPDATE runs SET dispatch_protocol = NULL WHERE id = $1 AND status = 'READY'`,
        [row.id]
      );
    }
  }

  /**
   * Brings the machine and the runs table back in line, for what reaches the
   * table without the host: an abort (of a READY or RUNNING run), Actor.fail(),
   * a deleted run, a removed runner. A run the table holds as RUNNING that
   * the machine lost (its state was reset) is failed.
   */
  async reconcile(): Promise<void> {
    if (this.stopped) return;
    const live = listRuns(this.state).filter((r) => !isTerminal(r.status));
    if (live.length > 0) {
      const rows = await this.deps.db.query<{ id: string; status: string }>(
        'SELECT id, status FROM runs WHERE id = ANY($1)',
        [live.map((r) => r.id)]
      );
      const status = new Map(rows.rows.map((r) => [r.id, r.status]));
      for (const run of live) {
        const s = status.get(run.id);
        if (s === undefined || DB_TERMINAL.has(s)) {
          await this.dispatch({ type: 'api.abort', runId: run.id });
        }
      }
    }
    const taken = await this.deps.db.query<{ id: string; status: string }>(
      `SELECT id, status FROM runs
        WHERE dispatch_protocol = 'v2' AND status IN ('READY', 'RUNNING')`
    );
    for (const row of taken.rows) {
      const run = getRun(this.state, row.id);
      if (run && !isTerminal(run.status)) continue;
      if (row.status === 'READY') {
        await this.deps.db.query(
          `UPDATE runs SET dispatch_protocol = NULL WHERE id = $1 AND status = 'READY'`,
          [row.id]
        );
      } else if (!run) {
        await this.failRunRow(row.id, 'the runner protocol v2 host lost track of this run');
      } else {
        await this.onRunStatus({
          type: 'run_status_changed',
          runId: run.id,
          from: run.status,
          to: run.status,
          at: run.finishedAt ?? this.now(),
          apifyStatus: toApifyStatus(run.status),
        });
      }
    }
    const runnerIds = Object.keys(this.state.runners);
    if (runnerIds.length > 0) {
      const removed = await this.deps.db.query<{ id: string }>(
        'SELECT id FROM runner_v2_runners WHERE removed_at IS NOT NULL AND id = ANY($1)',
        [runnerIds]
      );
      for (const { id } of removed.rows) await this.removeRunner(id);
    }
  }

  private async failRunRow(runId: string, message: string): Promise<void> {
    await this.deps.db.query(
      `UPDATE runs SET status = 'FAILED', status_message = $2, finished_at = NOW(), modified_at = NOW()
        WHERE id = $1 AND status IN ('READY', 'RUNNING')`,
      [runId, message]
    );
    await this.deps.db.query('DELETE FROM run_tokens WHERE run_id = $1', [runId]);
  }

  /** Forgets a runner; refused (`runner_busy`) while it is offered or holds a run. */
  async removeRunner(runnerId: string): Promise<StepResult> {
    return this.dispatch({ type: 'host.runner_removed', runnerId });
  }

  /** Runs of the machine that name this runner and are not finished. */
  activeRunsOf(runnerId: string): RunRecord[] {
    return this.state.active
      .map((id) => getRun(this.state, id))
      .filter((r): r is RunRecord => !!r && r.runnerId === runnerId);
  }

  // ── connections ───────────────────────────────────────────────────────

  attach(conn: HostConnection): void {
    this.conns.set(conn.connectionId, conn);
  }

  /** The socket closed: forget it, and tell the machine if it was this runner's current one. */
  detach(conn: HostConnection): void {
    if (this.conns.get(conn.connectionId) === conn) this.conns.delete(conn.connectionId);
    if (this.state.runners[conn.runnerId]?.connectionId === conn.connectionId) {
      delete this.lastPingAt[conn.runnerId];
    }
    void this.dispatch({
      type: 'runner.disconnected',
      runnerId: conn.runnerId,
      connectionId: conn.connectionId,
    });
  }

  observePing(runnerId: string): void {
    this.lastPingAt[runnerId] = this.now();
  }

  /** A `log` frame: the output of a run this runner holds at this epoch, into the run's Redis log. */
  onLog(runnerId: string, frame: { runId?: unknown; epoch?: unknown; data?: unknown }): void {
    if (typeof frame.runId !== 'string' || typeof frame.data !== 'string') return;
    const run = getRun(this.state, frame.runId);
    if (!run || run.runnerId !== runnerId || run.epoch !== frame.epoch) return;
    const text = (this.logTails.get(run.id) ?? '') + frame.data;
    const lines = text.split('\n');
    let tail = lines.pop() ?? '';
    if (tail.length > MAX_LOG_LINE) {
      lines.push(tail);
      tail = '';
    }
    if (tail) this.logTails.set(run.id, tail);
    else this.logTails.delete(run.id);
    this.writeLogLines(run.id, lines);
  }

  private flushLogTail(runId: string): void {
    const tail = this.logTails.get(runId);
    this.logTails.delete(runId);
    if (tail) this.writeLogLines(runId, [tail]);
  }

  /** Same format and limits as the v1 runner's log writer (createLogLineWriter). */
  private writeLogLines(runId: string, lines: string[]): void {
    const entries = lines
      .map((l) => l.replace(/\r$/, ''))
      .filter((l) => l.length > 0)
      .map((l) =>
        JSON.stringify({
          timestamp: new Date(this.now()).toISOString(),
          level: 'INFO',
          message: l.slice(0, MAX_LOG_LINE),
        })
      );
    if (entries.length === 0) return;
    const key = `logs:${runId}`;
    this.logChain = this.logChain
      .then(async () => {
        const pipe = this.deps.redis.pipeline();
        for (const entry of entries) {
          pipe.rpush(key, entry);
          pipe.publish(key, entry);
        }
        pipe.ltrim(key, -1000, -1);
        pipe.expire(key, LOG_KEY_TTL_SECS);
        await pipe.exec();
      })
      .catch((err: unknown) => {
        this.log.warn(`[runner-v2] dropped log lines of ${runId}: ${errText(err)}`);
      });
  }

  private async lifecycleLog(runId: string, message: string, level = 'INFO'): Promise<void> {
    const entry = JSON.stringify({ timestamp: new Date(this.now()).toISOString(), level, message });
    await this.logChain;
    try {
      await this.deps.redis.rpush(`logs:${runId}`, entry);
      await this.deps.redis.expire(`logs:${runId}`, LOG_KEY_TTL_SECS);
    } catch (err) {
      this.log.warn(`[runner-v2] lifecycle log of ${runId}: ${errText(err)}`);
    }
  }

  // ── persistence ───────────────────────────────────────────────────────

  private persist(): void {
    this.dirty = true;
    if (this.writing) return;
    this.writing = (async () => {
      while (this.dirty) {
        this.dirty = false;
        try {
          await this.deps.db.query(
            `INSERT INTO runner_v2_host (key, value, updated_at) VALUES ($1, $2, NOW())
             ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = NOW()`,
            [STATE_KEY, JSON.stringify(this.state)]
          );
        } catch (err) {
          this.log.error(`[runner-v2] could not save the host state: ${errText(err)}`);
          if (this.stopped) break;
          await new Promise((r) => setTimeout(r, 1000));
          this.dirty = true;
        }
      }
      this.writing = null;
    })();
  }

  /** Resolves once the latest state is written. */
  async flush(): Promise<void> {
    while (this.writing) await this.writing;
  }
}

function errText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
