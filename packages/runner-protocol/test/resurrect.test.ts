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
    sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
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
  const window = (sim: Sim) => sim.state.config.leaseTtlMs + sim.state.config.stopTimeoutMs;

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
    // The window runs from the terminal (grace end), not from now.
    sim.advance(window(sim) - 2);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    sim.advance(10);
    expect(resurrect(sim).rejection).toBeUndefined();
    expect(sim.run('run1').life).toBe(1);
  });

  it('I1: the old runner reconnecting with its claim (fenced with a kill) confirms the old life', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const epoch = sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
    expect(sim.sent('r1', 'lease_revoked').pop()).toMatchObject({ runId: 'run1', epoch });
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
    sim.advance(window(sim) + 5_000);
    expect(resurrect(sim).rejection).toBeUndefined();
  });

  it('I2: a pruned run keeps its attempt and retryOf when the host passes them', () => {
    const sim = new Sim();
    const result = resurrect(sim, { minEpoch: 7, minLife: 3, attempt: 2, retryOf: 'orig' });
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
    resurrect(sim, { minEpoch: 7, minLife: 3, attempt: 1, retryOf: 'orig', maxRetriesOnLost: 1 });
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
    sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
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
