/**
 * A tiny test host: keeps the state, a timer table driven by the machine's
 * schedule/cancel effects, and a fake clock. Mirrors what a real host does,
 * minus persistence and sockets.
 */
import {
  createState,
  getRun,
  step,
  timerKey,
  type Effect,
  type Message,
  type Observations,
  type ProtocolConfig,
  type ProtocolState,
  type RunRecord,
  type ServerMessage,
  type StepResult,
  type TimerRef,
} from '../src/index.js';

export class Sim {
  state: ProtocolState;
  now = 1_000_000;
  effects: Effect[] = [];
  timers = new Map<string, { timer: TimerRef; at: number }>();

  constructor(config: Partial<ProtocolConfig> = {}) {
    this.state = createState(config);
  }

  send(message: Message, observed?: Observations): StepResult {
    const result = step(this.state, message, this.now, observed);
    this.state = result.state;
    for (const e of result.effects) {
      if (e.type === 'schedule_timer')
        this.timers.set(timerKey(e.timer), { timer: e.timer, at: e.at });
      if (e.type === 'cancel_timer') this.timers.delete(timerKey(e.timer));
    }
    this.effects.push(...result.effects);
    return result;
  }

  /** Move the clock forward, firing due timers in order. */
  advance(ms: number, observed?: (now: number) => Observations): void {
    const target = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()]
        .filter(([, t]) => t.at <= target)
        .sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = Math.max(this.now, due[1].at);
      this.send({ type: 'timer.fired', timer: due[1].timer }, observed?.(this.now));
    }
    this.now = target;
  }

  enroll(
    runnerId: string,
    opts: {
      slots?: number;
      memoryMb?: number;
      labels?: string[];
      conn?: string;
      instance?: string;
      capabilities?: Record<string, unknown>;
    } = {}
  ): StepResult {
    this.send({ type: 'host.runner_enrolled', runnerId });
    return this.hello(runnerId, opts);
  }

  hello(
    runnerId: string,
    opts: {
      slots?: number;
      memoryMb?: number;
      labels?: string[];
      conn?: string;
      instance?: string;
      leases?: { runId: string; epoch: number }[];
      /** Defaults to a runner that can metamorph and reboot; pass `{}` for one that cannot. */
      capabilities?: Record<string, unknown>;
    } = {}
  ): StepResult {
    return this.send({
      type: 'runner.hello',
      runnerId,
      connectionId: opts.conn ?? `${runnerId}-c1`,
      instanceId: opts.instance ?? `${runnerId}-i1`,
      capacity: { slots: opts.slots ?? 2, memoryMb: opts.memoryMb ?? 8192 },
      labels: opts.labels ?? [],
      capabilities: (opts.capabilities ?? { metamorph: true, reboot: true }),
      leases: opts.leases ?? [],
    });
  }

  conn(runnerId: string): string {
    const c = this.state.runners[runnerId]?.connectionId;
    if (!c) throw new Error(`runner ${runnerId} has no connection`);
    return c;
  }

  run(id: string): RunRecord {
    const r = getRun(this.state, id);
    if (!r) throw new Error(`no run ${id}`);
    return r;
  }

  /** Create a run and have `runnerId` accept and start it. Returns the epoch. */
  startRun(
    runId: string,
    runnerId: string,
    extra: Partial<Extract<Message, { type: 'api.create_run' }>> = {}
  ) {
    const created = this.send({ type: 'api.create_run', runId, ...extra });
    if (created.rejection) throw new Error(`create of ${runId}: ${created.rejection.code}`);
    const run = this.run(runId);
    if (run.status !== 'LEASED' || run.runnerId !== runnerId) {
      throw new Error(`run ${runId} offered to ${run.runnerId}, status ${run.status}`);
    }
    const epoch = run.epoch;
    const accepted = this.accept(runId, runnerId, epoch);
    if (accepted.rejection) throw new Error(`accept of ${runId}: ${accepted.rejection.code}`);
    const reported = this.report(runId, runnerId, epoch, 1, 'RUNNING');
    if (reported.rejection) throw new Error(`RUNNING of ${runId}: ${reported.rejection.code}`);
    // A run that times out on accept (a timeout shorter than the steps to
    // RUNNING) isn't RUNNING: use the single-step helpers for that.
    const status = this.run(runId).status;
    if (status !== 'RUNNING') throw new Error(`run ${runId} is ${status}, not RUNNING`);
    return epoch;
  }

  accept(runId: string, runnerId: string, epoch: number, conn = this.conn(runnerId)) {
    return this.send({ type: 'runner.accept', runnerId, connectionId: conn, runId, epoch });
  }

  report(
    runId: string,
    runnerId: string,
    epoch: number,
    seq: number,
    status: 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'ABORTED' | 'TIMED_OUT',
    conn = this.conn(runnerId),
    reportedAt?: number
  ) {
    return this.send({
      type: 'runner.run_status',
      runnerId,
      connectionId: conn,
      runId,
      epoch,
      seq,
      status,
      ...(reportedAt !== undefined ? { reportedAt } : {}),
    });
  }

  metrics(
    runnerId: string,
    leases: { runId: string; epoch: number }[],
    conn = this.conn(runnerId)
  ) {
    return this.send({ type: 'runner.metrics', runnerId, connectionId: conn, leases });
  }

  /** Effects of a given type, optionally since an index. */
  of<T extends Effect['type']>(type: T, since = 0): Extract<Effect, { type: T }>[] {
    return this.effects
      .slice(since)
      .filter((e): e is Extract<Effect, { type: T }> => e.type === type);
  }

  sent<T extends ServerMessage['type']>(
    runnerId: string,
    type: T,
    since = 0
  ): Extract<ServerMessage, { type: T }>[] {
    return this.of('send', since)
      .filter((e) => e.runnerId === runnerId && e.message.type === type)
      .map((e) => e.message as Extract<ServerMessage, { type: T }>);
  }

  mark(): number {
    return this.effects.length;
  }
}
