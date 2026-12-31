/**
 * Property test: random message sequences (including garbage, stale epochs,
 * stale connections and spurious timer firings) never produce an illegal
 * state, terminal states are left only by a resurrect, and the machine never throws or
 * mutates its input. Seeded, so a failure prints a reproducible seed.
 */
import { describe, expect, it } from 'vitest';
import {
  createState,
  step,
  timerKey,
  type Effect,
  type Message,
  type ProtocolState,
  type RunRecord,
  type TimerRef,
  getRun,
  listRuns,
  runShardKey,
  requirementClass,
} from '../src/index.js';

// Written out here on purpose, not imported from src: the test checks the
// machine against the protocol's lifecycle, not against itself.
const EDGES: Record<string, string[]> = {
  QUEUED: ['LEASED', 'ABORTED'],
  LEASED: ['QUEUED', 'STARTING', 'ABORTED'],
  STARTING: ['RUNNING', 'FAILED', 'ABORTING', 'TIMING_OUT', 'LOST'],
  RUNNING: ['SUCCEEDED', 'FAILED', 'ABORTING', 'TIMING_OUT', 'TIMED_OUT', 'LOST'],
  ABORTING: ['ABORTED'],
  TIMING_OUT: ['TIMED_OUT'],
  LOST: ['RUNNING', 'STARTING', 'FAILED', 'ABORTED'],
  SUCCEEDED: [],
  FAILED: [],
  ABORTED: [],
  TIMED_OUT: [],
};
// The one edge outside the lifecycle table: a resurrect brings a finished run back.
const RESURRECT_EDGES = new Set(
  ['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED_OUT'].map((s) => `${s}→QUEUED`)
);
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED_OUT']);
const SLOT_USING = new Set(['LEASED', 'STARTING', 'RUNNING', 'ABORTING', 'TIMING_OUT', 'LOST']);
const HOLDING = new Set(['STARTING', 'RUNNING', 'ABORTING', 'TIMING_OUT']);
const SERVER_TYPES = new Set([
  'offer',
  'lease_revoked',
  'abort',
  'ack',
  'queue_opened',
  'queue_refused',
  'drain',
  'resume',
  'metamorph',
  'reboot',
]);

function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function deepFreeze<T>(value: T): T {
  if (typeof value === 'object' && value !== null && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const v of Object.values(value)) deepFreeze(v);
  }
  return value;
}

const RUNS = ['a', 'b', 'c', 'd', 'e'];
const RUNNERS = ['r1', 'r2', 'r3'];
const CONNS = ['c1', 'c2', 'c3'];
const INSTANCES = ['i1', 'i2'];
const REPORTED = ['RUNNING', 'SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED_OUT'] as const;

/** Cheap assertion: the message is only built on failure (the fuzz loop is hot). */
function check(cond: boolean, msg: () => string): void {
  if (!cond) throw new Error(msg());
}

function checkRun(run: RunRecord, where: () => string): void {
  const s = run.status;
  const fail = (what: string) => () =>
    `${where()}: run ${run.id} (${s}) ${what}: ${JSON.stringify(run)}`;
  check(
    run.offerHoldUntil === undefined || s === 'QUEUED',
    fail('holds an offer while not queued')
  );
  if (s === 'QUEUED') {
    check(
      run.runnerId === null && run.offerExpiresAt === null && run.lease === null,
      fail('queued with a holder')
    );
  }
  if (s === 'LEASED') {
    check(run.runnerId !== null && run.offerExpiresAt !== null, fail('leased without an offer'));
    check(run.lease === null && run.epoch > 0, fail('leased with a lease or epoch 0'));
  }
  if (HOLDING.has(s)) {
    check(run.runnerId !== null && run.lease !== null, fail('holding without a lease'));
    check(run.lost === null && run.offerExpiresAt === null, fail('holding with lost/offer'));
  }
  if (s === 'LOST') {
    check(run.lost !== null && run.lease !== null, fail('lost without lost/lease'));
    check(run.lost.graceEndsAt > run.lost.at, fail('grace ends before it starts'));
  }
  if (TERMINAL.has(s)) {
    check(
      run.lease === null && run.lost === null && run.offerExpiresAt === null,
      fail('terminal with a lease')
    );
    check(run.finishedAt !== null, fail('terminal without finishedAt'));
  } else {
    check(run.finishedAt === null, fail('finishedAt before terminal'));
  }
}

function runSequence(seed: number, steps: number, edges: Set<string>, seen: Set<string>): void {
  const rnd = mulberry32(seed);
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const chance = (p: number) => rnd() < p;

  let state: ProtocolState = createState(chance(0.5) ? {} : { lostGraceMs: 60_000 });
  let now = 1_000_000;
  const timers = new Map<string, { timer: TimerRef; at: number }>();
  // Terminal events seen, by event id: one per life.
  const terminalEvents = new Map<string, number>();
  // Written out here, not imported: the id format is part of the contract.
  const terminalId = (id: string, life: number) =>
    life === 0 ? `${id}:terminal` : `${id}:terminal:${life}`;
  // Highest epoch and life ever seen per run id, kept across prunes (a real host
  // never reuses an id, so a create of a pruned id starts them afresh).
  const highEpoch = new Map<string, number>();
  const lastLife = new Map<string, number>();
  const resurrectedEvents = new Map<string, number>();
  const leaseStarted = new Map<string, number>();
  const leaseEnded = new Map<string, number>();
  // Highest restartCount / transformCount per run: they never go down while the record lives.
  const highRestart = new Map<string, number>();
  const highTransform = new Map<string, number>();
  // Highest issued n per run, epoch and kind: it only grows, so an issued number is never issued twice.
  const highIssued = new Map<string, number>();
  // The retry family of every run id, tracked here from what happened when the run was
  // created (a retry joins the family its original had; a new run starts its own or the
  // one it named), never read back from the machine. Kept across prunes.
  const family = new Map<string, string>();
  // Attempt and original of each run as created: what a host passes for a pruned run.
  const origin = new Map<string, { attempt: number; retryOf: string | null }>();
  // The family a new run (created, or recreated after a prune) belongs to, by history.
  const familyOf = (m: { runId: string; retryOf?: string; lineageId?: string }): string =>
    m.retryOf !== undefined && getRun(state, m.retryOf) !== undefined
      ? (family.get(m.retryOf) ?? m.retryOf)
      : (m.lineageId ?? m.runId);
  /** A copy of the state as an older version saved it: no lineage on runs whose family is derivable. */
  const legacy = (st: ProtocolState): ProtocolState => {
    const copy: ProtocolState = JSON.parse(JSON.stringify(st));
    delete copy.lineageStamped;
    const held = (id: string) => copy.runShards[runShardKey(id, copy.runShardCount)]?.[id];
    for (const shard of Object.values(copy.runShards)) {
      for (const run of Object.values(shard)) {
        // Only where the old rule gives the true family: the chain up is held and its root names no other family.
        let root = run;
        const seenIds = new Set([run.id]);
        let complete = true;
        while (root.retryOf != null) {
          const parent = held(root.retryOf);
          if (!parent || seenIds.has(parent.id)) {
            complete = false;
            break;
          }
          seenIds.add(parent.id);
          root = parent;
        }
        if (
          complete &&
          family.get(root.id) === root.id &&
          family.get(run.id) === root.id &&
          chance(0.7)
        )
          delete run.lineageId;
      }
    }
    return copy;
  };

  const epochFor = (runId: string): number => {
    const e = getRun(state, runId)?.epoch ?? 0;
    return chance(0.75) ? e : Math.max(0, e + pick([-2, -1, 1]));
  };
  const runnerFields = () => {
    const runnerId = pick(RUNNERS);
    const current = state.runners[runnerId]?.connectionId;
    return {
      runnerId,
      connectionId: current && chance(0.85) ? current : `${runnerId}-${pick(CONNS)}`,
    };
  };
  /** A message as a well-behaved holder of `runId` would send it. */
  const holder = (runId: string) => {
    const run = getRun(state, runId);
    const runnerId = run?.runnerId;
    const connectionId = runnerId ? state.runners[runnerId]?.connectionId : null;
    if (!run || !runnerId || !connectionId) return null;
    return { runnerId, connectionId, runId, epoch: run.epoch, seq: run.lastSeq + 1 };
  };
  const claims = () =>
    RUNS.filter(() => chance(0.3)).map((runId) => ({ runId, epoch: epochFor(runId) }));

  // A host that kept its records passes epoch + 1 and life + 1 for a pruned run.
  const resurrectFloors = (runId: string) => {
    if (!getRun(state, runId) && highEpoch.has(runId))
      return { minEpoch: highEpoch.get(runId) + 1, minLife: lastLife.get(runId) + 1 };
    return {
      ...(chance(0.5) ? { minEpoch: Math.floor(rnd() * 8) } : {}),
      ...(chance(0.5) ? { minLife: 1 + Math.floor(rnd() * 4) } : {}),
    };
  };

  /** Another held run of the same family as `id`, live or unconfirmed, or null. */
  const familyLive = (id: string, at: number): string | null => {
    const mine = family.get(id);
    for (const r of allHeld(state)) {
      if (r.id !== id && mine !== undefined && family.get(r.id) === mine && isLiveRun(r, at))
        return r.id;
    }
    return null;
  };

  const randomMessage = (): unknown => {
    const r = rnd();
    if (r < 0.03) return pick([null, 42, 'x', [], { type: 'nope' }, { type: 'api.abort' }]);
    const runId = pick(RUNS);
    const h = chance(0.45) ? holder(runId) : null;
    if (h) {
      switch (
        pick([
          'accept',
          'status',
          'status',
          'metrics',
          'queue',
          'transformed',
          'transformed',
        ] as const)
      ) {
        case 'accept':
          return {
            type: 'runner.accept',
            runnerId: h.runnerId,
            connectionId: h.connectionId,
            runId,
            epoch: h.epoch,
          };
        case 'status':
          return {
            type: 'runner.run_status',
            ...h,
            status: pick([...REPORTED, 'RUNNING', 'RUNNING', 'RUNNING']),
          };
        case 'transformed': {
          const run = getRun(state, runId);
          const n =
            (run.pendingTransform?.n ??
              (chance(0.5) ? (run.transformCount ?? 0) : (run.restartCount ?? 0))) +
            pick([0, 0, 0, -1, 1]);
          return {
            type:
              run.pendingTransform && chance(0.9)
                ? run.pendingTransform.kind === 'metamorph'
                  ? 'runner.metamorphed'
                  : 'runner.rebooted'
                : pick(['runner.metamorphed', 'runner.rebooted']),
            runnerId: h.runnerId,
            connectionId: h.connectionId,
            runId,
            epoch: h.epoch,
            n: Math.max(1, n),
          };
        }
        case 'metrics':
          return {
            type: 'runner.metrics',
            runnerId: h.runnerId,
            connectionId: h.connectionId,
            leases: [{ runId, epoch: h.epoch }],
          };
        case 'queue':
          return {
            type: 'runner.queue_open',
            runnerId: h.runnerId,
            connectionId: h.connectionId,
            runId,
            epoch: h.epoch,
            queueName: pick(['q1', 'q2']),
          };
      }
    }
    switch (
      pick([
        'create',
        'create',
        'retry',
        'retry',
        'resurrect',
        'resurrect',
        'abort',
        'transform',
        'transform',
        'transform',
        'set_status',
        'drain',
        'resume',
        'enroll',
        'remove',
        'unrecoverable',
        'prune',
        'hello',
        'hello',
        'ping',
        'metrics',
        'metrics',
        'accept',
        'accept',
        'decline',
        'status',
        'status',
        'status',
        'drained',
        'queue',
        'release',
        'disconnect',
        'timer',
      ] as const)
    ) {
      case 'create':
        return {
          type: 'api.create_run',
          runId,
          memoryMb: pick([0, 512, 2048]),
          labels: chance(0.2) ? ['browser'] : [],
          timeoutMs: chance(0.3) ? pick([10_000, 120_000]) : null,
          maxRetriesOnLost: pick([0, 1, 1, 2]),
          ...(chance(0.1) ? { lineageId: pick(RUNS) } : {}),
        };
      case 'retry': {
        // The host creating the retry the machine asked for.
        const pending = listRuns(state).filter((r) => r.retryPending);
        if (pending.length === 0) return { type: 'api.create_run', runId };
        const original = pick(pending);
        const free = RUNS.filter((id) => getRun(state, id) === undefined);
        return {
          type: 'api.create_run',
          runId: free.length > 0 ? pick(free) : runId,
          retryOf: original.id,
          attempt: original.attempt + 1,
          maxRetriesOnLost: pick([0, 1, 1, 2]),
          ...(chance(0.2) ? { lineageId: family.get(original.id) } : {}),
        };
      }
      case 'resurrect': {
        // A host that kept its records recreates a pruned run with what it knows.
        const o = getRun(state, runId) === undefined ? origin.get(runId) : undefined;
        const passPair = chance(0.8);
        const known = o
          ? {
              ...(passPair
                ? { attempt: o.attempt, ...(o.retryOf !== null ? { retryOf: o.retryOf } : {}) }
                : {}),
              // With and without the family it knows (never a wrong one: the machine can't tell).
              // A host that names no original has to name the family when it isn't the run's own.
              ...(chance(0.5) ||
              (family.get(runId) !== runId && (!passPair || o.retryOf === null || chance(0.75)))
                ? { lineageId: family.get(runId) }
                : {}),
            }
          : {
              ...(chance(0.2) ? { attempt: pick([0, 1, 2]), retryOf: pick(RUNS) } : {}),
              ...(chance(0.3) ? { lineageId: pick(RUNS) } : {}),
            };
        return {
          type: 'api.resurrect_run',
          runId,
          ...resurrectFloors(runId),
          ...(chance(0.2) ? { memoryMb: pick([0, 512, 2048]) } : {}),
          ...(chance(0.2) ? { labels: chance(0.5) ? ['browser'] : [] } : {}),
          ...(chance(0.2) ? { timeoutMs: pick([null, 10_000]) } : {}),
          ...(chance(0.4) ? { clearUnrecoverable: chance(0.5) } : {}),
          ...known,
        };
      }
      case 'abort':
        return { type: 'api.abort', runId };
      case 'transform': {
        // Runs are rarely RUNNING in this mix: aim at one most of the time.
        const running = RUNS.filter((id) => getRun(state, id)?.status === 'RUNNING');
        return {
          type: pick(['api.metamorph', 'api.reboot']),
          runId: running.length > 0 && chance(0.8) ? pick(running) : runId,
        };
      }
      case 'set_status':
        return {
          type: 'api.set_status',
          runId,
          status: pick(['ABORTED', 'SUCCEEDED', 'RUNNING', 'TIMED-OUT']),
        };
      case 'drain':
        return { type: 'api.drain', runnerId: pick(RUNNERS) };
      case 'resume':
        return { type: 'api.resume', runnerId: pick(RUNNERS) };
      case 'enroll':
        return { type: 'host.runner_enrolled', runnerId: pick(RUNNERS) };
      case 'remove':
        // Mostly an enrollment: with removal as common as that, the fleet
        // stays small and the other invariants see far fewer offers.
        return {
          type: chance(0.2) ? 'host.runner_removed' : 'host.runner_enrolled',
          runnerId: pick(RUNNERS),
        };
      case 'unrecoverable':
        return { type: 'host.mark_unrecoverable', runId, reason: 'cap' };
      case 'prune':
        // Everything finished so far (the fuzz clock only moves forward).
        return { type: 'host.prune_runs', finishedBefore: Number.MAX_SAFE_INTEGER };
      case 'hello': {
        const runnerId = pick(RUNNERS);
        const labels = chance(0.3) ? ['browser'] : [];
        return {
          type: 'runner.hello',
          runnerId,
          connectionId: `${runnerId}-${pick(CONNS)}`,
          instanceId: pick(INSTANCES),
          capacity: { slots: pick([0, 1, 2, 3]), memoryMb: pick([1024, 4096]) },
          labels,
          // A subset of `labels`; left out half of the time.
          ...(chance(0.5) ? { exclusiveLabels: labels.filter(() => chance(0.8)) } : {}),
          // Most runners can do both; the rest sometimes one, sometimes neither.
          capabilities: chance(0.7)
            ? { metamorph: true, reboot: true }
            : chance(0.5)
              ? { [pick(['metamorph', 'reboot'])]: true }
              : {},
          leases: claims(),
        };
      }
      case 'ping':
        return { type: 'runner.ping', ...runnerFields() };
      case 'metrics':
        return { type: 'runner.metrics', ...runnerFields(), leases: claims() };
      case 'accept':
        return { type: 'runner.accept', ...runnerFields(), runId, epoch: epochFor(runId) };
      case 'decline':
        return { type: 'runner.decline', ...runnerFields(), runId, epoch: epochFor(runId) };
      case 'status':
        return {
          type: 'runner.run_status',
          ...runnerFields(),
          runId,
          epoch: epochFor(runId),
          seq: Math.floor(rnd() * 6),
          status: pick(REPORTED),
          reportedAt: Math.floor(rnd() * 1e12),
        };
      case 'drained':
        return { type: 'runner.drained', ...runnerFields() };
      case 'queue':
        return {
          type: 'runner.queue_open',
          ...runnerFields(),
          runId,
          epoch: epochFor(runId),
          queueName: pick(['q1', 'q2']),
        };
      case 'release':
        return { type: 'api.release_queue', queueName: pick(['q1', 'q2']) };
      case 'disconnect':
        return { type: 'runner.disconnected', ...runnerFields() };
      case 'timer':
        // Spurious / duplicate firing.
        return chance(0.5)
          ? {
              type: 'timer.fired',
              timer: { kind: pick(['offer', 'lease', 'grace', 'run_timeout']), runId },
            }
          : { type: 'timer.fired', timer: { kind: 'offline', runnerId: pick(RUNNERS) } };
    }
  };

  const apply = (message: unknown) => {
    const prev = deepFreeze(state);
    const observed = chance(0.3)
      ? {
          lastPingAt: Object.fromEntries(
            RUNNERS.filter(() => chance(0.5)).map((r) => [r, now - Math.floor(rnd() * 200_000)])
          ),
        }
      : undefined;
    let result;
    try {
      result = step(prev, message as Message, now, observed);
    } catch (err) {
      throw new Error(`seed ${seed}: step threw on ${JSON.stringify(message)}: ${String(err)}`);
    }
    const where = () => `seed ${seed} at ${now} after ${JSON.stringify(message)}`;
    check(
      result.rejection?.code !== 'internal_error',
      () => `${where()}: ${result.rejection?.message}`
    );
    const next = result.state;
    // Plain JSON in, plain JSON out (checked on a sample: it's the slow part).
    if (chance(0.1)) expect(JSON.parse(JSON.stringify(next)), where()).toEqual(next);

    // Every run sits in its own shard, and no shard is empty.
    for (const [key, shard] of Object.entries(next.runShards)) {
      check(Object.keys(shard).length > 0, () => `${where()}: empty shard ${key}`);
      for (const id of Object.keys(shard)) {
        check(
          runShardKey(id, next.runShardCount) === key,
          () => `${where()}: run ${id} in shard ${key}`
        );
      }
    }
    // The indexes are exactly what the statuses say, in order, no duplicates.
    const derive = (pick: (st: string) => boolean) =>
      listRuns(next)
        .filter((r) => pick(r.status))
        .sort((a, b) => a.order - b.order)
        .map((r) => r.id);
    const queuedByClass: Record<string, string[]> = {};
    for (const id of derive((st) => st === 'QUEUED')) {
      const cls = requirementClass(getRun(next, id));
      (queuedByClass[cls] ??= []).push(id);
    }
    const sortedEntries = (o: Record<string, string[]>) =>
      JSON.stringify(Object.entries(o).sort(([a], [b]) => (a < b ? -1 : 1)));
    check(
      sortedEntries(next.queued) === sortedEntries(queuedByClass),
      () => `${where()}: queued index ${JSON.stringify(next.queued)}`
    );
    check(
      JSON.stringify(next.active) ===
        JSON.stringify(derive((st) => st !== 'QUEUED' && !TERMINAL.has(st))),
      () => `${where()}: active index ${JSON.stringify(next.active)}`
    );

    const pruned: string[] = [];
    const lifeBefore = new Map(listRuns(prev).map((r) => [r.id, r.life ?? 0] as const));
    const endedNow = new Set(
      (result.effects as Effect[])
        .filter((e) => e.type === 'run_status_changed' && TERMINAL.has(e.to))
        .map((e) => (e as Extract<Effect, { type: 'run_status_changed' }>).runId)
    );
    for (const [id, before] of listRuns(prev).map((r) => [r.id, r] as const)) {
      const after = getRun(next, id);
      if (after === undefined && message.type === 'host.prune_runs') {
        // Only finished runs (before or in this step) not waiting for a retry.
        check(
          (TERMINAL.has(before.status) || endedNow.has(id)) && !before.retryPending,
          () => `${where()}: pruned ${id} (${before.status}, retryPending ${before.retryPending})`
        );
        // Never a run whose held retry chain (64 links) is live or inside its window.
        const live = liveBelow(prev, before, now);
        check(
          live === null || getRun(next, live) === undefined,
          () => `${where()}: pruned ${id} while its retry ${live} is live or unconfirmed`
        );
        pruned.push(id);
        continue;
      }
      check(after !== undefined, () => `${where()}: run ${id} vanished`);
      check(after.epoch >= before.epoch, () => `${where()}: epoch of ${id} decreased`);
      const resurrect =
        (message as { type?: unknown; runId?: unknown } | null)?.type === 'api.resurrect_run' &&
        (message as { runId?: unknown }).runId === id;
      const resurrected =
        resurrect && result.rejection === undefined && TERMINAL.has(before.status);
      if (resurrected) {
        check(
          (after.status === 'QUEUED' || after.status === 'LEASED') && after.epoch > before.epoch,
          () => `${where()}: resurrect of ${id} left ${after.status} at epoch ${after.epoch}`
        );
        check(
          (after.life ?? 0) >= (before.life ?? 0) + 1 && after.finishedAt === null,
          () => `${where()}: resurrect of ${id} life ${after.life}`
        );
        const clear = (message as { clearUnrecoverable?: unknown }).clearUnrecoverable === true;
        check(
          before.unrecoverable === null || clear,
          () => `${where()}: resurrect of ${id} dropped unrecoverable without clearUnrecoverable`
        );
        check(
          before.unconfirmedUntil == null || before.unconfirmedUntil <= now,
          () => `${where()}: resurrect of ${id} inside the unconfirmed window`
        );
        const retry = before.retryRunId === null ? undefined : getRun(next, before.retryRunId);
        check(
          retry === undefined || TERMINAL.has(retry.status),
          () => `${where()}: resurrect of ${id} with a live retry ${before.retryRunId}`
        );
        // No other run of its lineage (retryOf up, retryRunId down) may be going or inside a window.
        const bad = lineageLive(prev, before, now) ?? familyLive(id, now);
        check(bad === null, () => `${where()}: resurrect of ${id} with ${bad} live in its lineage`);
        seen.add('resurrect');
      } else if (resurrect && result.rejection !== undefined && TERMINAL.has(before.status)) {
        // A saved record without a lineage is stamped by the first step; nothing else changes.
        check(
          after === before ||
            (before.lineageId === undefined &&
              JSON.stringify({ ...after, lineageId: undefined }) === JSON.stringify(before)),
          () => `${where()}: refused resurrect changed ${id}`
        );
      }
      if (TERMINAL.has(before.status) && !resurrected) {
        check(
          after.status === before.status,
          () => `${where()}: terminal ${id} left ${before.status}`
        );
        check(
          after.finishedAt === before.finishedAt,
          () => `${where()}: finishedAt of ${id} changed`
        );
      }
    }
    for (const run of listRuns(next)) {
      checkRun(run, where);
      const created =
        !getRun(prev, run.id) && (message as { type?: unknown } | null)?.type === 'api.create_run';
      // A record that comes back after a prune starts its counters afresh (the host keeps its stats).
      if (
        !getRun(prev, run.id) &&
        (message as { type?: unknown; runId?: unknown } | null)?.type === 'api.resurrect_run' &&
        (message as { runId?: unknown }).runId === run.id
      ) {
        // A pruned run came back: nothing of its family may be live (family by history, not by the machine's record).
        const lineage = family.get(run.id) ?? familyOf(message as { runId: string });
        const msg = message as { retryOf?: string; attempt?: number; lineageId?: string };
        // A pruned retry whose original is gone cannot be placed without a lineageId.
        check(
          msg.lineageId !== undefined ||
            (msg.retryOf !== undefined
              ? getRun(prev, msg.retryOf) !== undefined
              : (msg.attempt ?? 0) === 0),
          () => `${where()}: pruned retry ${run.id} accepted with no lineageId and no held original`
        );
        const other = allHeld(prev).find(
          (r) => r.id !== run.id && family.get(r.id) === lineage && isLiveRun(r, now)
        );
        check(
          other === undefined,
          () =>
            `${where()}: pruned resurrect of ${run.id} with ${other?.id} live in family ${lineage}`
        );
        if (!family.has(run.id)) {
          family.set(run.id, lineage);
          origin.set(run.id, {
            attempt: run.attempt,
            retryOf: (message as { retryOf?: string }).retryOf ?? null,
          });
        }
        if (origin.get(run.id)?.retryOf != null) seen.add('pruned resurrect of a retry');
      }
      if (!getRun(prev, run.id)) {
        highRestart.delete(run.id);
        highTransform.delete(run.id);
        for (const k of [...highIssued.keys()])
          if (k.startsWith(`${run.id}:`)) highIssued.delete(k);
      }
      check(
        (run.restartCount ?? 0) >= (highRestart.get(run.id) ?? 0) &&
          (run.transformCount ?? 0) >= (highTransform.get(run.id) ?? 0),
        () => `${where()}: a transform counter of ${run.id} went down`
      );
      const prevRun = getRun(prev, run.id);
      if (prevRun) {
        const dT = (run.transformCount ?? 0) - (prevRun.transformCount ?? 0);
        const dR = (run.restartCount ?? 0) - (prevRun.restartCount ?? 0);
        const mt = (message as { type?: string; runId?: string; n?: number } | null) ?? {};
        const answered =
          mt.runId === run.id &&
          prevRun.pendingTransform !== undefined &&
          prevRun.pendingTransform.n === mt.n &&
          ((mt.type === 'runner.metamorphed' && prevRun.pendingTransform.kind === 'metamorph') ||
            (mt.type === 'runner.rebooted' && prevRun.pendingTransform.kind === 'reboot'));
        // A counter moves by at most 1, and only by completing the matching pending request.
        check(
          dT >= 0 && dT <= 1 && dR >= 0 && dR <= 1 && dT + dR <= 1,
          () => `${where()}: ${run.id} counters moved by ${dT}/${dR}`
        );
        if (dT + dR > 0) {
          check(
            answered &&
              (dT === 1) === (prevRun.pendingTransform?.kind === 'metamorph') &&
              run.pendingTransform === undefined &&
              run.epoch === prevRun.epoch,
            () => `${where()}: ${run.id} counter moved without a matching answer`
          );
          // An answer counts only on a run that is RUNNING after the step (recovery into a stop does not count).
          check(
            run.status === 'RUNNING',
            () => `${where()}: ${run.id} counted a transform answer in ${run.status}`
          );
        }
        // A new epoch (offer or resurrect) starts the transform bookkeeping afresh.
        if (run.epoch > prevRun.epoch) {
          check(
            run.pendingTransform === undefined &&
              run.lastMetamorphN === undefined &&
              run.lastRebootN === undefined &&
              run.lastMetamorphDone === undefined &&
              run.lastRebootDone === undefined,
            () => `${where()}: ${run.id} kept transform state across an epoch change`
          );
        }
        // Exactly one run_restarted per restartCount increment.
        const restarted = (result.effects as Effect[]).filter(
          (e) => e.type === 'run_restarted' && e.runId === run.id
        );
        check(
          restarted.length === dR,
          () => `${where()}: ${restarted.length} run_restarted for a restartCount step of ${dR}`
        );
      }
      if (run.pendingTransform) {
        const count =
          run.pendingTransform.kind === 'metamorph'
            ? (run.transformCount ?? 0)
            : (run.restartCount ?? 0);
        const t = run.pendingTransform;
        const lastIssued = (t.kind === 'metamorph' ? run.lastMetamorphN : run.lastRebootN) ?? count;
        check(
          t.n === lastIssued && lastIssued >= count + 1,
          () => `${where()}: pending ${t.kind} n ${t.n} is not the last issued ${lastIssued}`
        );
        const key = `${run.id}:${run.epoch}:${t.kind}`;
        const isNew =
          !prevRun?.pendingTransform ||
          prevRun.pendingTransform.kind !== t.kind ||
          prevRun.pendingTransform.n !== t.n ||
          prevRun.epoch !== run.epoch;
        if (isNew) {
          check(
            t.n > (highIssued.get(key) ?? 0),
            () => `${where()}: ${t.kind} n ${t.n} of ${run.id} was issued before`
          );
        }
        highIssued.set(key, Math.max(highIssued.get(key) ?? 0, t.n));
      }
      check(
        run.pendingTransform === undefined ||
          run.status === 'RUNNING' ||
          run.status === 'LOST' ||
          run.status === 'ABORTING' ||
          run.status === 'TIMING_OUT',
        () => `${where()}: ${run.status} run ${run.id} has a pending transform`
      );
      if (run.pendingTransform) seen.add('pending transform');
      if ((run.restartCount ?? 0) > 0) seen.add('reboot done');
      if ((run.transformCount ?? 0) > 0) seen.add('metamorph done');
      highRestart.set(run.id, Math.max(highRestart.get(run.id) ?? 0, run.restartCount ?? 0));
      highTransform.set(run.id, Math.max(highTransform.get(run.id) ?? 0, run.transformCount ?? 0));
      if (created) {
        const m = message as { retryOf?: string; attempt?: number };
        // A real host never reuses an id: when the fuzz does, what it knew of pruned runs
        // (their family, original and attempt) may name the old run, so forget it.
        if (family.has(run.id)) {
          for (const k of [...family.keys()]) {
            if (getRun(next, k) === undefined) {
              family.delete(k);
              origin.delete(k);
            }
          }
        }
        family.set(run.id, familyOf(message as { runId: string }));
        origin.set(run.id, { attempt: m.attempt ?? 0, retryOf: m.retryOf ?? null });
        if (m.retryOf !== undefined) seen.add('retry created');
        highEpoch.delete(run.id);
        lastLife.delete(run.id);
        for (const k of [...terminalEvents.keys()])
          if (k.startsWith(`${run.id}:terminal`)) terminalEvents.delete(k);
        for (const k of [...resurrectedEvents.keys()])
          if (k.startsWith(`${run.id}:resurrected`)) resurrectedEvents.delete(k);
      }
      check(
        run.epoch >= (highEpoch.get(run.id) ?? 0),
        () => `${where()}: epoch of ${run.id} fell to ${run.epoch} after ${highEpoch.get(run.id)}`
      );
      check(
        (run.life ?? 0) >= (lastLife.get(run.id) ?? 0),
        () => `${where()}: life of ${run.id} fell to ${run.life} after ${lastLife.get(run.id)}`
      );
      if (
        !getRun(prev, run.id) &&
        !created &&
        (message as { type?: unknown } | null)?.type === 'api.resurrect_run'
      )
        seen.add('pruned resurrect');
      highEpoch.set(run.id, Math.max(highEpoch.get(run.id) ?? 0, run.epoch));
      lastLife.set(run.id, Math.max(lastLife.get(run.id) ?? 0, run.life ?? 0));
    }
    // A new offer goes only to a runner whose exclusive labels are all on the
    // run. Checked on the effect, not on standing offers: a later hello on the
    // same socket may change the labels without withdrawing the offer.
    for (const e of result.effects as Effect[]) {
      if (e.type !== 'send' || e.message.type !== 'offer') continue;
      const exclusive = next.runners[e.runnerId]!.exclusiveLabels ?? [];
      const labels = getRun(next, e.message.runId).labels;
      check(
        exclusive.every((l) => labels.includes(l)),
        () => `${where()}: run [${labels.join()}] offered to ${e.runnerId} [${exclusive.join()}]`
      );
      if (exclusive.length > 0) seen.add('exclusive offer');
    }
    // Every active run that isn't LOST names a runner that exists.
    for (const id of next.active) {
      const run = getRun(next, id);
      check(
        run.status === 'LOST' || Object.hasOwn(next.runners, run.runnerId),
        () => `${where()}: ${run.status} run ${id} names missing runner ${run.runnerId}`
      );
    }
    if (result.rejection?.code === 'runner_busy') seen.add('removal refused');
    if (Object.keys(next.runners).length < Object.keys(prev.runners).length) seen.add('removal');
    for (const r of Object.values(next.runners)) {
      // A live runner always has an armed offline deadline.
      if (r.connectionId !== null && !r.offline && !r.revoked) {
        check(
          r.offlineCheckAt !== null,
          () => `${where()}: runner ${r.id} has no offline deadline`
        );
      }
    }
    for (const e of result.effects as Effect[]) {
      if (e.type === 'run_status_changed') {
        check(
          EDGES[e.from].includes(e.to) ||
            ((message as { type?: unknown } | null)?.type === 'api.resurrect_run' &&
              RESURRECT_EDGES.has(`${e.from}→${e.to}`)),
          () => `${where()}: illegal ${e.from} → ${e.to}`
        );
        edges.add(`${e.from}→${e.to}`);
      }
      if (e.type === 'emit_webhook' && e.eventType === 'ACTOR.RUN.RESURRECTED') {
        const life = getRun(next, e.runId).life ?? 0;
        check(life >= 1, () => `${where()}: resurrected event at life ${life}`);
        check(
          e.eventId === `${e.runId}:resurrected:${life}`,
          () => `${where()}: unstable resurrect id ${e.eventId}`
        );
        resurrectedEvents.set(e.eventId, (resurrectedEvents.get(e.eventId) ?? 0) + 1);
        check(
          resurrectedEvents.get(e.eventId) === 1,
          () => `${where()}: second resurrected event ${e.eventId}`
        );
        // A new life starts a new lease.
        leaseStarted.delete(e.runId);
        leaseEnded.delete(e.runId);
      } else if (e.type === 'emit_webhook' && e.eventType !== 'ACTOR.RUN.CREATED') {
        const life = getRun(next, e.runId).life ?? 0;
        terminalEvents.set(e.eventId, (terminalEvents.get(e.eventId) ?? 0) + 1);
        check(
          terminalEvents.get(e.eventId) === 1,
          () => `${where()}: second terminal event ${e.eventId}`
        );
        check(
          e.eventId === terminalId(e.runId, life),
          () => `${where()}: unstable event id ${e.eventId} at life ${life}`
        );
      }
      if (e.type === 'lease_started') {
        leaseStarted.set(e.runId, (leaseStarted.get(e.runId) ?? 0) + 1);
        check(
          leaseStarted.get(e.runId) === 1,
          () => `${where()}: second lease start for ${e.runId}`
        );
        check(e.at === now, () => `${where()}: lease start is not server time`);
      }
      if (e.type === 'lease_ended') {
        leaseEnded.set(e.runId, (leaseEnded.get(e.runId) ?? 0) + 1);
        check(leaseEnded.get(e.runId) === 1, () => `${where()}: second lease end for ${e.runId}`);
        check(
          e.at >= e.startedAt && e.at <= now,
          () => `${where()}: lease end outside server bounds`
        );
      }
      if (e.type === 'run_restarted') {
        check(
          e.restartCount === getRun(next, e.runId).restartCount,
          () => `${where()}: run_restarted count ${e.restartCount} is not the record's`
        );
      }
      if (e.type === 'send') {
        // The server vocabulary is closed (nothing can touch the allowlist).
        check(
          SERVER_TYPES.has(e.message.type),
          () => `${where()}: unknown server message ${e.message.type}`
        );
      }
      if (e.type === 'schedule_timer') timers.set(timerKey(e.timer), { timer: e.timer, at: e.at });
      if (e.type === 'cancel_timer') timers.delete(timerKey(e.timer));
    }
    // A pruned run ended with exactly one terminal webhook. The counters stay:
    // a later resurrect must never repeat an event id.
    for (const id of pruned) {
      const key = terminalId(id, lifeBefore.get(id) ?? 0);
      check(
        terminalEvents.get(key) === 1,
        () => `${where()}: pruned ${id} with ${terminalEvents.get(key) ?? 0} terminal events`
      );
      leaseStarted.delete(id);
      leaseEnded.delete(id);
    }
    // Capacity: a runner that got an offer in this step is not overbooked.
    const offeredTo = new Set(
      (result.effects as Effect[]).flatMap((e) =>
        e.type === 'send' && e.message.type === 'offer' ? [e.runnerId] : []
      )
    );
    for (const runnerId of offeredTo) {
      const r = next.runners[runnerId]!;
      const used = listRuns(next).filter(
        (run) => run.runnerId === runnerId && SLOT_USING.has(run.status)
      );
      let memory = 0;
      for (const run of used) memory += Number(run.memoryMb);
      check(
        used.length <= r.capacity.slots && memory <= r.capacity.memoryMb,
        () =>
          `${where()}: runner ${runnerId} overbooked (${used.length}/${r.capacity.slots} slots, ${memory}/${r.capacity.memoryMb} MB)`
      );
    }
    // A stopping run has a stop deadline and its lease never runs past it;
    // no other run has one.
    for (const run of listRuns(next)) {
      const stopping = run.status === 'ABORTING' || run.status === 'TIMING_OUT';
      check(
        stopping
          ? run.stopDeadlineAt !== null &&
              (run.lease === null || run.lease.expiresAt <= run.stopDeadlineAt)
          : run.stopDeadlineAt === null,
        () =>
          `${where()}: ${run.id} is ${run.status} with stopDeadlineAt ${run.stopDeadlineAt}, lease ${run.lease?.expiresAt}`
      );
    }
    // A held QUEUED run has its offer wake pending, not after the hold.
    for (const run of listRuns(next)) {
      if (run.status !== 'QUEUED' || run.offerHoldUntil === undefined) continue;
      if (run.offerHoldUntil <= now) continue;
      const t = timers.get(timerKey({ kind: 'offer', runId: run.id }));
      check(
        t !== undefined && t.at <= run.offerHoldUntil,
        () => `${where()}: held run ${run.id} has no offer wake by ${run.offerHoldUntil}`
      );
    }
    // No run timer is left pending once a run is terminal.
    for (const run of listRuns(next)) {
      if (!TERMINAL.has(run.status)) continue;
      for (const kind of ['offer', 'lease', 'grace', 'run_timeout'] as const) {
        check(
          !timers.has(timerKey({ kind, runId: run.id })),
          () => `${where()}: ${kind} timer still pending for terminal run ${run.id}`
        );
      }
    }
    state = next;
  };

  for (let i = 0; i < steps; i++) {
    if (chance(0.02)) {
      state = deepFreeze(legacy(state));
      seen.add('legacy state');
    }
    // Advance the clock, firing due timers the way a host would.
    if (chance(0.4)) {
      const target = now + Math.floor(rnd() * pick([5_000, 30_000, 60_000, 400_000]));
      for (;;) {
        const due = [...timers.values()]
          .filter((t) => t.at <= target)
          .sort((x, y) => x.at - y.at)[0];
        if (!due) break;
        timers.delete(timerKey(due.timer));
        now = Math.max(now, due.at);
        apply({ type: 'timer.fired', timer: due.timer });
      }
      now = target;
    }
    apply(randomMessage());
  }

  // Terminal webhook iff terminal status, for every run.
  for (const run of listRuns(state)) {
    expect(
      terminalEvents.get(terminalId(run.id, run.life ?? 0)) ?? 0,
      `seed ${seed}: run ${run.id}`
    ).toBe(TERMINAL.has(run.status) ? 1 : 0);
  }
}

const isLiveRun = (r: RunRecord, now: number) =>
  !TERMINAL.has(r.status) ||
  r.retryPending ||
  (r.unconfirmedUntil != null &&
    !(Number.isFinite(r.unconfirmedUntil) && r.unconfirmedUntil <= now));

/** First live or unconfirmed run in the retry chain below `run` (64 links), or null. */
function liveBelow(state: ProtocolState, run: RunRecord, now: number): string | null {
  let next = run.retryRunId;
  const seen = new Set<string>([run.id]);
  for (let i = 0; next != null && i < 64 && !seen.has(next); i++) {
    seen.add(next);
    const r = getRun(state, next);
    if (!r) return null;
    if (isLiveRun(r, now)) return r.id;
    next = r.retryRunId;
  }
  return null;
}

function allHeld(state: ProtocolState): RunRecord[] {
  return Object.values(state.runShards).flatMap((shard) => Object.values(shard ?? {}));
}

/** A run, other than `run`, in its lineage that is live or unconfirmed, or null. */
function lineageLive(state: ProtocolState, run: RunRecord, now: number): string | null {
  const down = liveBelow(state, run, now);
  if (down !== null) return down;
  const seen = new Set<string>([run.id]);
  let up = run.retryOf;
  for (let i = 0; up != null && i < 64 && !seen.has(up); i++) {
    seen.add(up);
    const a = getRun(state, up);
    if (!a) return null;
    if (isLiveRun(a, now)) return a.id;
    const below = liveBelow(state, a, now);
    if (below !== null && !seen.has(below)) return below;
    up = a.retryOf;
  }
  return null;
}

describe('fuzz: random message sequences', () => {
  it('never reach an illegal state; terminal states are left only by a resurrect; every lifecycle edge is exercised', () => {
    const edges = new Set<string>();
    const seen = new Set<string>();
    for (let seed = 1; seed <= 1000; seed++) runSequence(seed, 250, edges, seen);
    expect([...seen].sort()).toEqual([
      'exclusive offer',
      'legacy state',
      'metamorph done',
      'pending transform',
      'pruned resurrect',
      'pruned resurrect of a retry',
      'reboot done',
      'removal',
      'removal refused',
      'resurrect',
      'retry created',
    ]);
    // The generator is not vacuous: across the seeds it walks every edge of
    // the lifecycle, so the invariants above were checked on all of them.
    const all = [
      ...Object.entries(EDGES).flatMap(([from, tos]) => tos.map((to) => `${from}→${to}`)),
      ...RESURRECT_EDGES,
    ];
    expect([...all].filter((e) => !edges.has(e))).toEqual([]);
    // About 2 s alone, but CI runs every package's coverage suite in
    // parallel; the default 5 s timeout is too tight under that load.
  }, 60_000);
});
