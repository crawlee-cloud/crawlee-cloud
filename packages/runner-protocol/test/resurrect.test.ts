import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CONFIG,
  LEASE_TTL_MS,
  getRun,
  step,
  validateMessage,
  webhookEventId,
  type ProtocolState,
} from '../src/index.js';
import { Sim } from './sim.js';

const TERMINALS = ['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED_OUT'] as const;

/** r1 runs `run1` to the given terminal status. Returns the epoch it ended at. */
function finish(sim: Sim, status: (typeof TERMINALS)[number], runId = 'run1'): number {
  const epoch = sim.startRun(runId, 'r1');
  if (status === 'ABORTED') {
    sim.send({ type: 'api.abort', runId });
    sim.report(runId, 'r1', epoch, 2, 'ABORTED');
  } else {
    sim.report(runId, 'r1', epoch, 2, status);
  }
  expect(sim.run(runId).status).toBe(status);
  return epoch;
}

const resurrect = (sim: Sim, extra: object = {}) =>
  sim.send({ type: 'api.resurrect_run', runId: 'run1', ...extra } as never);

describe('api.resurrect_run', () => {
  it.each(TERMINALS)('brings a %s run back as a new life and offers it again', (status) => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = finish(sim, status);
    const mark = sim.mark();

    const result = resurrect(sim);

    expect(result.rejection).toBeUndefined();
    // Resurrect bumps the epoch; the offer that follows bumps it again.
    const run = sim.run('run1');
    expect(run.status).toBe('LEASED');
    expect(run.epoch).toBe(epoch + 2);
    expect(run.life).toBe(1);
    expect(run).toMatchObject({ lastSeq: 0, finishedAt: null, lost: null, lease: null });
    expect(sim.of('run_status_changed', mark)[0]).toMatchObject({
      from: status,
      to: 'QUEUED',
      apifyStatus: 'READY',
    });
    expect(sim.of('emit_webhook', mark)).toEqual([
      {
        type: 'emit_webhook',
        eventId: 'run1:resurrected:1',
        eventType: 'ACTOR.RUN.RESURRECTED',
        runId: 'run1',
      },
    ]);
    expect(sim.of('emit_webhook', mark).some((e) => e.eventType === 'ACTOR.RUN.CREATED')).toBe(
      false
    );
    expect(sim.sent('r1', 'offer', mark)).toHaveLength(1);
    // A late message from the old life is stale.
    const late = sim.report('run1', 'r1', epoch, 3, 'SUCCEEDED');
    expect(late.rejection?.code).toBe('stale_epoch');
    expect(sim.run('run1').status).toBe('LEASED');
  });

  it('stays QUEUED when no runner can take it, with a fresh order', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = finish(sim, 'SUCCEEDED');
    sim.send({ type: 'api.create_run', runId: 'other', labels: ['gpu'] });
    const oldOrder = sim.run('run1').order;
    resurrect(sim, { labels: ['gpu'] });
    const run = sim.run('run1');
    expect(run).toMatchObject({ status: 'QUEUED', epoch: epoch + 1, labels: ['gpu'] });
    expect(run.order).toBeGreaterThan(oldOrder);
    expect(sim.run('other').order).toBeLessThan(run.order);
  });

  it('applies the optional settings, and clears the old life', () => {
    const sim = new Sim();
    sim.enroll('r1', { labels: ['x'] });
    const epoch = sim.startRun('run1', 'r1', { timeoutMs: 60_000, memoryMb: 128 });
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
    sim.report('run1', 'r1', epoch, 2, 'FAILED');
    expect(sim.run('run1').unrecoverable).toBe('cap');
    resurrect(sim, {
      timeoutMs: 5_000,
      memoryMb: 256,
      maxRetriesOnLost: 2,
      labels: ['x'],
      clearUnrecoverable: true,
    });
    const run = sim.run('run1');
    expect(run).toMatchObject({
      timeoutMs: 5_000,
      memoryMb: 256,
      maxRetriesOnLost: 2,
      labels: ['x'],
      unrecoverable: null,
      statusMessage: null,
      timeoutAt: null,
      stopDeadlineAt: null,
      declinedBy: [],
      retryRunId: null,
    });
  });

  it('refuses a run that is not finished and leaves it as it was', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    const before = sim.state;
    const result = resurrect(sim);
    expect(result.rejection).toMatchObject({ code: 'illegal_transition', from: 'RUNNING' });
    expect(result.effects).toEqual([]);
    expect(sim.state).toBe(before);
  });

  it('refuses a queued run', () => {
    const sim = new Sim();
    sim.send({ type: 'api.create_run', runId: 'run1' });
    const before = sim.state;
    expect(resurrect(sim).rejection?.code).toBe('illegal_transition');
    expect(sim.state).toBe(before);
  });

  it('refuses a run whose retry the host has yet to create', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = sim.startRun('run1', 'r1', { maxRetriesOnLost: 1 });
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    expect(sim.run('run1')).toMatchObject({ status: 'FAILED', retryPending: true });
    const before = sim.state;
    const result = resurrect(sim);
    expect(result.rejection?.code).toBe('illegal_transition');
    expect(sim.state).toBe(before);
    // Once the retry is linked and finished, and the old runner has been fenced, the original may be resurrected.
    sim.send({ type: 'api.create_run', runId: 'retry1', retryOf: 'run1', attempt: 1 });
    sim.send({ type: 'api.abort', runId: 'retry1' });
    sim.report('run1', 'r1', epoch, 2, 'FAILED');
    expect(resurrect(sim).rejection).toBeUndefined();
    expect(sim.run('run1')).toMatchObject({ life: 1, retryRunId: null });
  });

  it.each([{}, { minEpoch: 7 }, { minLife: 2 }])(
    'rejects an unknown run unless it has both minEpoch and minLife (%j)',
    (floors) => {
      const sim = new Sim();
      const result = resurrect(sim, floors);
      expect(result.rejection?.code).toBe('invalid_message');
      expect(getRun(sim.state, 'run1')).toBeUndefined();
      expect(result.effects).toEqual([]);
    }
  );

  it('recreates a pruned run at exactly minEpoch and minLife, with only a RESURRECTED event', () => {
    const sim = new Sim();
    const result = resurrect(sim, { minEpoch: 7, minLife: 3, memoryMb: 64 });
    expect(result.rejection).toBeUndefined();
    expect(sim.run('run1')).toMatchObject({ status: 'QUEUED', epoch: 7, life: 3, memoryMb: 64 });
    expect(sim.of('emit_webhook').map((e) => e.eventId)).toEqual(['run1:resurrected:3']);
    expect(sim.of('run_status_changed')).toEqual([]);
    // It is a queued run like any other: a runner takes it.
    sim.enroll('r1');
    expect(sim.run('run1')).toMatchObject({ status: 'LEASED', epoch: 8 });
  });

  it('rejects frames of an older epoch against a pruned and resurrected run', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.drain', runnerId: 'r1' });
    resurrect(sim, { minEpoch: 9, minLife: 2 });
    expect(sim.run('run1')).toMatchObject({ status: 'QUEUED', epoch: 9 });
    const status = sim.report('run1', 'r1', 4, 1, 'RUNNING');
    const accept = sim.accept('run1', 'r1', 4);
    const hello = sim.hello('r1', { leases: [{ runId: 'run1', epoch: 4 }] });
    expect(status.rejection?.code).toBe('stale_epoch');
    expect(accept.rejection?.code).toBe('stale_epoch');
    expect(hello.rejection).toBeUndefined();
    expect(sim.sent('r1', 'lease_revoked').length + sim.sent('r1', 'abort').length).toBeGreaterThan(
      0
    );
    expect(sim.run('run1')).toMatchObject({ status: 'QUEUED', epoch: 9, life: 2 });
  });

  it('takes the larger life: minLife raises it, a smaller one is ignored', () => {
    const sim = new Sim();
    sim.enroll('r1');
    finish(sim, 'FAILED');
    sim.send({ type: 'api.drain', runnerId: 'r1' });
    resurrect(sim, { minLife: 5 });
    expect(sim.run('run1').life).toBe(5);
    expect(sim.of('emit_webhook').pop()?.eventId).toBe('run1:resurrected:5');

    const sim2 = new Sim();
    sim2.enroll('r1');
    finish(sim2, 'FAILED');
    sim2.send({ type: 'api.drain', runnerId: 'r1' });
    resurrect(sim2, { minLife: 1 });
    expect(sim2.run('run1').life).toBe(1);
  });

  it('never lowers the epoch: a smaller minEpoch is ignored, a larger one is a floor', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = finish(sim, 'FAILED');
    sim.send({ type: 'api.drain', runnerId: 'r1' });
    resurrect(sim, { minEpoch: 0 });
    expect(sim.run('run1').epoch).toBe(epoch + 1);

    const sim2 = new Sim();
    sim2.enroll('r1');
    finish(sim2, 'FAILED');
    sim2.send({ type: 'api.drain', runnerId: 'r1' });
    resurrect(sim2, { minEpoch: 40 });
    // minEpoch is a floor for the new epoch itself.
    expect(sim2.run('run1').epoch).toBe(40);
  });

  it('numbers terminal and resurrected event ids per life', () => {
    expect(webhookEventId.terminal('r')).toBe('r:terminal');
    expect(webhookEventId.terminal('r', 0)).toBe('r:terminal');
    expect(webhookEventId.terminal('r', 1)).toBe('r:terminal:1');
    expect(webhookEventId.terminal('r', 2)).toBe('r:terminal:2');
    expect(webhookEventId.resurrected('r', 1)).toBe('r:resurrected:1');
    expect(webhookEventId.resurrected('r', 2)).toBe('r:resurrected:2');

    const sim = new Sim();
    sim.enroll('r1');
    let epoch = sim.startRun('run1', 'r1');
    sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');
    for (const life of [1, 2]) {
      resurrect(sim);
      epoch = sim.run('run1').epoch;
      sim.accept('run1', 'r1', epoch);
      sim.report('run1', 'r1', epoch, 1, 'RUNNING');
      sim.report('run1', 'r1', epoch, 2, 'FAILED');
      expect(sim.run('run1')).toMatchObject({ life, status: 'FAILED' });
    }
    expect(sim.of('emit_webhook').map((e) => e.eventId)).toEqual([
      'run1:created',
      'run1:terminal',
      'run1:resurrected:1',
      'run1:terminal:1',
      'run1:resurrected:2',
      'run1:terminal:2',
    ]);
  });

  it('treats a stored record without life as life 0', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    // The state as a version before resurrect stored it: no `life` field.
    const old: ProtocolState = JSON.parse(JSON.stringify(sim.state));
    for (const shard of Object.values(old.runShards))
      for (const r of Object.values(shard)) expect('life' in r).toBe(false);
    const epoch = getRun(old, 'run1').epoch;
    const done = step(
      old,
      {
        type: 'runner.run_status',
        runnerId: 'r1',
        connectionId: 'r1-c1',
        runId: 'run1',
        epoch,
        seq: 2,
        status: 'SUCCEEDED',
      },
      sim.now
    );
    expect(done.effects.filter((e) => e.type === 'emit_webhook')).toEqual([
      {
        type: 'emit_webhook',
        eventId: 'run1:terminal',
        eventType: 'ACTOR.RUN.SUCCEEDED',
        runId: 'run1',
      },
    ]);
    const again = step(done.state, { type: 'api.resurrect_run', runId: 'run1' }, sim.now);
    expect(getRun(again.state, 'run1')).toMatchObject({ life: 1, epoch: epoch + 2 });
  });

  it('keeps a resurrected run through host.prune_runs while it is unfinished', () => {
    const sim = new Sim();
    sim.enroll('r1');
    finish(sim, 'SUCCEEDED');
    resurrect(sim);
    sim.advance(10);
    sim.send({ type: 'host.prune_runs', finishedBefore: Number.MAX_SAFE_INTEGER });
    expect(getRun(sim.state, 'run1')).toBeDefined();
    // Finished again, it is pruned like any other.
    const epoch = sim.run('run1').epoch;
    sim.accept('run1', 'r1', epoch);
    sim.report('run1', 'r1', epoch, 1, 'RUNNING');
    sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');
    sim.advance(10);
    sim.send({ type: 'host.prune_runs', finishedBefore: Number.MAX_SAFE_INTEGER });
    expect(getRun(sim.state, 'run1')).toBeUndefined();
  });

  it('validates the message shape', () => {
    const ok = { type: 'api.resurrect_run', runId: 'a' };
    expect(validateMessage(ok)).toBeNull();
    expect(
      validateMessage({
        ...ok,
        timeoutMs: null,
        labels: ['x'],
        maxRetriesOnLost: 1,
        memoryMb: 1,
        minEpoch: 0,
        minLife: 1,
      })
    ).toBeNull();
    expect(validateMessage({ ...ok, minEpoch: 2 ** 52, minLife: 2 ** 52 })).toBeNull();
    for (const bad of [
      { minEpoch: 2 ** 52 + 1 },
      { minLife: 2 ** 52 + 1 },
      { minLife: 0 },
      { minLife: 1.5 },
      { minEpoch: -1 },
      { minEpoch: 1.5 },
      { minEpoch: '1' },
      { labels: 'x' },
      { memoryMb: -1 },
      { runId: '' },
    ])
      expect(validateMessage({ ...ok, ...bad }), JSON.stringify(bad)).not.toBeNull();
  });
});

describe('api.resurrect_run: review findings', () => {
  const toWindowEnd = (sim: Sim) => sim.run('run1').unconfirmedUntil - sim.now;

  it('I1: refuses to resurrect a run the machine ended as LOST until the old runner confirmed or the window passed', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    expect(sim.run('run1').status).toBe('FAILED');
    const before = sim.state;
    const result = resurrect(sim);
    expect(result.rejection?.code).toBe('previous_life_unconfirmed');
    expect(sim.state).toBe(before);
    expect(result.effects).toEqual([]);
    sim.advance(toWindowEnd(sim) - 1);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    sim.advance(1);
    expect(resurrect(sim).rejection).toBeUndefined();
    expect(sim.run('run1').life).toBe(1);
  });

  it('I1: the old runner reporting a final status late confirms the old life', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');
    expect(resurrect(sim).rejection).toBeUndefined();
  });

  it('I1: refuses after a stop deadline ended the run, until confirmed or the window passed', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = sim.startRun('run1', 'r1');
    sim.send({ type: 'api.abort', runId: 'run1' });
    // The runner keeps renewing but never reports the end.
    while (sim.run('run1').status === 'ABORTING') {
      sim.metrics('r1', [{ runId: 'run1', epoch }]);
      sim.advance(5_000);
    }
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    sim.advance(toWindowEnd(sim));
    expect(resurrect(sim).rejection).toBeUndefined();
  });

  it('I2: a pruned run keeps its attempt and retryOf when the host passes them', () => {
    const sim = new Sim();
    const result = resurrect(sim, {
      minEpoch: 7,
      minLife: 3,
      attempt: 2,
      retryOf: 'orig',
      lineageId: 'orig',
    });
    expect(result.rejection).toBeUndefined();
    expect(sim.run('run1')).toMatchObject({ attempt: 2, retryOf: 'orig' });
    // Without them, the old defaults.
    const plain = new Sim();
    resurrect(plain, { minEpoch: 7, minLife: 3 });
    expect(plain.run('run1')).toMatchObject({ attempt: 0, retryOf: null });
  });

  it('I2: the retry budget of a pruned resurrected run counts from its attempt', () => {
    const sim = new Sim();
    sim.enroll('r1');
    resurrect(sim, {
      minEpoch: 7,
      minLife: 3,
      attempt: 1,
      retryOf: 'orig',
      lineageId: 'orig',
      maxRetriesOnLost: 1,
    });
    const run = sim.run('run1');
    const epoch = sim.accept('run1', 'r1', run.epoch).rejection ? -1 : run.epoch;
    sim.report('run1', 'r1', epoch, 1, 'RUNNING');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    // attempt 1 of 1: no further retry.
    expect(sim.run('run1')).toMatchObject({ status: 'FAILED', retryPending: false });
  });

  it('I3: refuses a run the host marked unrecoverable unless it clears that explicitly', () => {
    const sim = new Sim();
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'spending cap' });
    expect(sim.run('run1')).toMatchObject({ status: 'ABORTED', unrecoverable: 'spending cap' });
    const before = sim.state;
    const result = resurrect(sim);
    expect(result.rejection?.code).toBe('unrecoverable');
    expect(sim.state).toBe(before);
    expect(resurrect(sim, { clearUnrecoverable: false }).rejection?.code).toBe('unrecoverable');
    expect(resurrect(sim, { clearUnrecoverable: true }).rejection).toBeUndefined();
    expect(sim.run('run1').unrecoverable).toBeNull();
  });

  it('I3: refuses while the linked retry run is still live, allows once it is finished', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = sim.startRun('run1', 'r1', { maxRetriesOnLost: 1 });
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    sim.send({ type: 'api.create_run', runId: 'retry1', retryOf: 'run1', attempt: 1 });
    // The old runner confirmed, so only the retry stands in the way.
    sim.report('run1', 'r1', epoch, 2, 'FAILED');
    const before = sim.state;
    const result = resurrect(sim);
    expect(result.rejection?.code).toBe('retry_exists');
    expect(sim.state).toBe(before);
    expect(sim.run('run1').retryRunId).toBe('retry1');
    sim.send({ type: 'api.abort', runId: 'retry1' });
    expect(sim.run('retry1').status).not.toBe('RUNNING');
    expect(resurrect(sim).rejection).toBeUndefined();
    expect(sim.run('run1').retryRunId).toBeNull();
  });

  it('validates the new fields', () => {
    const ok = { type: 'api.resurrect_run', runId: 'a' };
    expect(
      validateMessage({ ...ok, attempt: 1, retryOf: 'x', clearUnrecoverable: true })
    ).toBeNull();
    for (const bad of [
      { attempt: -1 },
      { attempt: 1.5 },
      { retryOf: '' },
      { retryOf: 1 },
      { clearUnrecoverable: 'yes' },
    ])
      expect(validateMessage({ ...ok, ...bad }), JSON.stringify(bad)).not.toBeNull();
  });
});

describe('api.resurrect_run: round 2 (re-review probe scenarios)', () => {
  const RUNNER_GRACE = 900_000;
  const gone = (sim: Sim, runnerId = 'r1') =>
    sim.send({ type: 'runner.disconnected', runnerId, connectionId: sim.conn(runnerId) } as never);
  const untilOf = (sim: Sim, leaseEnd: number) =>
    leaseEnd +
    Math.max(sim.state.config.lostGraceMs, sim.state.config.runnerLeaseGraceMs) +
    sim.state.config.stopTimeoutMs;
  /** Advance to exactly `at` and check the refusal just before and the accept at it. */
  const edge = (sim: Sim, at: number) => {
    sim.advance(at - 1 - sim.now);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    sim.advance(1);
    expect(resurrect(sim).rejection).toBeUndefined();
  };

  it('config: runnerLeaseGraceMs defaults to 900s and must be a non-negative safe integer', () => {
    expect(DEFAULT_CONFIG.runnerLeaseGraceMs).toBe(RUNNER_GRACE);
    expect(() => new Sim({ runnerLeaseGraceMs: -1 })).toThrow(RangeError);
    expect(() => new Sim({ runnerLeaseGraceMs: 1.5 })).toThrow(RangeError);
    expect(() => new Sim({ runnerLeaseGraceMs: 0 })).not.toThrow();
  });

  it('D3: the window runs from the lease end plus the runner grace, not from the terminal', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    const leaseEnd = sim.now + LEASE_TTL_MS;
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    expect(sim.run('run1').status).toBe('FAILED');
    expect(sim.run('run1').unconfirmedUntil).toBe(untilOf(sim, leaseEnd));
    edge(sim, untilOf(sim, leaseEnd));
  });

  it('A/D1: aborting a LOST run keeps the window open from its lease end', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    const leaseEnd = sim.now + LEASE_TTL_MS;
    gone(sim);
    sim.advance(LEASE_TTL_MS + 1);
    expect(sim.run('run1').status).toBe('LOST');
    sim.send({ type: 'api.abort', runId: 'run1' });
    expect(sim.run('run1').status).toBe('ABORTED');
    edge(sim, untilOf(sim, leaseEnd));
  });

  it('B: an aborting run whose runner vanished is held until its lease end plus the grace', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    const leaseEnd = sim.now + LEASE_TTL_MS;
    gone(sim);
    sim.send({ type: 'api.abort', runId: 'run1' });
    sim.advance(LEASE_TTL_MS + 1);
    expect(sim.run('run1').status).toBe('ABORTED');
    edge(sim, untilOf(sim, leaseEnd));
  });

  /** A LEASED run whose runner went silent (offline) before accepting. */
  const silentOffer = () => {
    const sim = new Sim({ offerTimeoutMs: 600_000, offlineAfterMs: 30_000 });
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.advance(31_000);
    expect(sim.state.runners['r1']?.offline).toBe(true);
    expect(sim.run('run1').status).toBe('LEASED');
    return sim;
  };

  it('D5: aborting a LEASED run whose runner is unreachable holds the window; a live runner does not', () => {
    const sim = silentOffer();
    const t = sim.now;
    sim.send({ type: 'api.abort', runId: 'run1' });
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    edge(sim, untilOf(sim, t));

    const live = new Sim();
    live.enroll('r1');
    live.send({ type: 'api.create_run', runId: 'run1' });
    live.send({ type: 'api.abort', runId: 'run1' });
    expect(resurrect(live).rejection).toBeUndefined();
  });

  it('D5: marking a LEASED run unrecoverable while its runner is unreachable holds the window', () => {
    const sim = silentOffer();
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(resurrect(sim, { clearUnrecoverable: true }).rejection?.code).toBe(
      'previous_life_unconfirmed'
    );
  });

  it('F: removing the runner while its run is LOST does not open the window early', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    const leaseEnd = sim.now + LEASE_TTL_MS;
    sim.advance(LEASE_TTL_MS + 1);
    sim.send({ type: 'host.runner_removed', runnerId: 'r1' });
    sim.advance(DEFAULT_CONFIG.lostGraceMs);
    expect(sim.run('run1').status).toBe('FAILED');
    edge(sim, untilOf(sim, leaseEnd));
  });

  it('security A: a kill sent on a late claim extends the window by the stop timeout instead of clearing it', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
    expect(sim.sent('r1', 'lease_revoked').pop()).toMatchObject({ runId: 'run1', epoch });
    const killedAt = sim.now;
    expect(sim.run('run1').unconfirmedUntil).toBeGreaterThanOrEqual(
      killedAt + DEFAULT_CONFIG.stopTimeoutMs
    );
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    sim.advance(DEFAULT_CONFIG.stopTimeoutMs);
    expect(resurrect(sim).rejection).toBeUndefined();
  });

  it('security A: a terminal status from the old runner for that epoch clears the window', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    sim.report('run1', 'r1', epoch, 2, 'FAILED');
    expect(sim.run('run1').unconfirmedUntil).toBeNull();
    expect(resurrect(sim).rejection).toBeUndefined();
  });

  it('security B: retry_exists walks the retry chain (two consecutive lost retries)', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 4 });
    const e1 = sim.startRun('run1', 'r1', { maxRetriesOnLost: 2 });
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    sim.enroll('r2', { slots: 4 });
    sim.send({
      type: 'api.create_run',
      runId: 'retry1',
      retryOf: 'run1',
      attempt: 1,
      maxRetriesOnLost: 2,
    });
    const e2 = sim.run('retry1').epoch;
    sim.accept('retry1', 'r2', e2);
    sim.report('retry1', 'r2', e2, 1, 'RUNNING');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    expect(sim.run('retry1')).toMatchObject({ status: 'FAILED', retryPending: true });
    // Old runner is done with run1 (final status), so only the chain matters.
    sim.report('run1', 'r1', e1, 2, 'FAILED');
    // retry1 is finished but its own retry is not yet created.
    expect(resurrect(sim).rejection?.code).toBe('retry_exists');
    sim.send({ type: 'api.create_run', runId: 'retry2', retryOf: 'retry1', attempt: 2 });
    expect(sim.run('retry2').status).toBe('LEASED');
    const before = sim.state;
    expect(resurrect(sim).rejection?.code).toBe('retry_exists');
    expect(sim.state).toBe(before);
    sim.send({ type: 'api.abort', runId: 'retry2' });
    // retry1 was lost too: its own window is still open.
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    sim.advance(sim.run('retry1').unconfirmedUntil - sim.now);
    expect(resurrect(sim).rejection).toBeUndefined();
  });

  it('D4: host.prune_runs keeps a run whose window is still open, and prunes it after', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    const until = sim.run('run1').unconfirmedUntil;
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now + 1 });
    expect(getRun(sim.state, 'run1')).toBeDefined();
    sim.advance(until - sim.now);
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now + 1 });
    expect(getRun(sim.state, 'run1')).toBeUndefined();
  });

  it('D7: retryOf equal to the run itself is refused', () => {
    const sim = new Sim();
    const result = resurrect(sim, { minEpoch: 7, minLife: 3, attempt: 1, retryOf: 'run1' });
    expect(result.rejection?.code).toBe('invalid_message');
    expect(getRun(sim.state, 'run1')).toBeUndefined();
  });
});

describe('api.resurrect_run: round 3 (persisted state without newer config keys)', () => {
  /** A state saved before `runnerLeaseGraceMs` existed. */
  const legacy = (sim: Sim, ...keys: (keyof ProtocolState['config'])[]) => {
    const config = { ...sim.state.config } as Record<string, unknown>;
    for (const k of keys) delete config[k];
    sim.state = { ...sim.state, config: config as ProtocolState['config'] };
  };

  it('a config lacking runnerLeaseGraceMs still holds the window after LOST grace expiry', () => {
    const sim = new Sim();
    sim.enroll('r1');
    legacy(sim, 'runnerLeaseGraceMs');
    sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    expect(sim.run('run1').status).toBe('FAILED');
    expect(Number.isFinite(sim.run('run1').unconfirmedUntil)).toBe(true);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
  });

  it('a config lacking every numeric key still computes finite windows', () => {
    const sim = new Sim();
    sim.enroll('r1');
    legacy(
      sim,
      ...(Object.keys(DEFAULT_CONFIG).filter(
        (k) => k !== 'leaseTtlMs'
      ) as (keyof ProtocolState['config'])[])
    );
    sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    expect(Number.isFinite(sim.run('run1').unconfirmedUntil)).toBe(true);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
  });

  it.each([NaN, Infinity])('a non-finite stored unconfirmedUntil (%s) refuses', (bad) => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    sim.run('run1').unconfirmedUntil = bad;
    sim.advance(10 * 24 * 3600_000);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
  });

  it('prune keeps a run whose window is non-finite', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    sim.run('run1').unconfirmedUntil = NaN;
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now + 1 } as never);
    expect(getRun(sim.state, 'run1')).toBeDefined();
  });
});
