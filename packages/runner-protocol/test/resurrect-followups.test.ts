import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, LEASE_TTL_MS, getRun } from '../src/index.js';
import { Sim } from './sim.js';

const resurrect = (sim: Sim, runId = 'run1', extra: object = {}) =>
  sim.send({ type: 'api.resurrect_run', runId, ...extra } as never);

/** run1 lost on r1 with a retry `retry1` created and running on r2. */
function lostWithRetry(sim: Sim) {
  sim.enroll('r1', { slots: 4 });
  const e1 = sim.startRun('run1', 'r1', { maxRetriesOnLost: 1 });
  sim.advance(LEASE_TTL_MS + sim.state.config.lostGraceMs + 1);
  expect(sim.run('run1')).toMatchObject({ status: 'FAILED', retryPending: true });
  sim.enroll('r2', { slots: 4 });
  sim.send({ type: 'api.create_run', runId: 'retry1', retryOf: 'run1', attempt: 1 } as never);
  const e2 = sim.run('retry1').epoch;
  sim.accept('retry1', 'r2', e2);
  sim.report('retry1', 'r2', e2, 1, 'RUNNING');
  // The old runner confirms run1 is gone.
  sim.report('run1', 'r1', e1, 2, 'FAILED');
  return { e1, e2 };
}

/** Drop a run from the state, as if it had been pruned or lost. */
function drop(sim: Sim, id: string) {
  for (const shard of Object.values(sim.state.runShards)) {
    if (shard && id in shard) delete shard[id];
  }
}

describe('resurrect follow-ups', () => {
  it('1: a retry whose own window is open refuses previous_life_unconfirmed, then accepts', () => {
    const sim = new Sim({ lostGraceMs: 0, runnerLeaseGraceMs: 900_000 });
    lostWithRetry(sim);
    sim.advance(LEASE_TTL_MS + 1);
    const retry = sim.run('retry1');
    expect(retry.status).toBe('FAILED');
    expect(retry.retryPending).toBeFalsy();
    expect(sim.run('run1').unconfirmedUntil ?? null).toBeNull();
    const until = retry.unconfirmedUntil;
    expect(until).toBeGreaterThan(sim.now);
    const before = sim.state;
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    expect(sim.state).toBe(before);
    sim.advance(until - sim.now - 1);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
    sim.advance(1);
    expect(resurrect(sim).rejection).toBeUndefined();
  });

  it('1b: a non-finite window on a retry counts as open', () => {
    const sim = new Sim({ lostGraceMs: 0, runnerLeaseGraceMs: 900_000 });
    lostWithRetry(sim);
    sim.advance(LEASE_TTL_MS + 1);
    sim.run('retry1').unconfirmedUntil = NaN;
    sim.advance(10 * 24 * 3600_000);
    expect(resurrect(sim).rejection?.code).toBe('previous_life_unconfirmed');
  });

  it('2: prune keeps a finished retry while its own retry is live; a missing link refuses', () => {
    const sim = new Sim({ lostGraceMs: 0, runnerLeaseGraceMs: 0, stopTimeoutMs: 1 });
    sim.enroll('r1', { slots: 4 });
    sim.startRun('run1', 'r1', { maxRetriesOnLost: 5 });
    let prev = 'run1';
    for (const id of ['B', 'C']) {
      sim.advance(LEASE_TTL_MS + 2);
      sim.enroll(`r-${id}`, { slots: 4 });
      sim.send({
        type: 'api.create_run',
        runId: id,
        retryOf: prev,
        attempt: id === 'B' ? 1 : 2,
        maxRetriesOnLost: 5,
      } as never);
      const e = sim.run(id).epoch;
      sim.accept(id, `r-${id}`, e);
      sim.report(id, `r-${id}`, e, 1, 'RUNNING');
      prev = id;
    }
    // run1 and B were lost and are long finished; C runs.
    const eC = sim.run('C').epoch;
    for (let t = 0; t < 3_600_000; t += 60_000) {
      sim.advance(60_000);
      sim.metrics('r-C', [{ runId: 'C', epoch: eC }]);
    }
    expect(sim.run('B').status).toBe('FAILED');
    expect(sim.run('C').status).toBe('RUNNING');
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now + 1 } as never);
    expect(getRun(sim.state, 'B')).toBeDefined();
    expect(getRun(sim.state, 'run1')).toBeUndefined();
    expect(resurrect(sim, 'B').rejection?.code).toBe('retry_exists');
  });

  it('2b: a missing link in the retry chain refuses retry_exists', () => {
    const sim = new Sim({ lostGraceMs: 0, runnerLeaseGraceMs: 0, stopTimeoutMs: 1 });
    lostWithRetry(sim);
    sim.report('retry1', 'r2', sim.run('retry1').epoch, 2, 'FAILED');
    drop(sim, 'retry1');
    const before = sim.state;
    expect(resurrect(sim).rejection?.code).toBe('retry_exists');
    expect(sim.state).toBe(before);
  });

  it('3: a chain of 65 retries is refused retry_exists', () => {
    const sim = new Sim({ lostGraceMs: 0, runnerLeaseGraceMs: 0, stopTimeoutMs: 1 });
    sim.enroll('r1', { slots: 4 });
    sim.startRun('run1', 'r1', { maxRetriesOnLost: 100 });
    let prev = 'run1';
    for (let i = 1; i <= 65; i++) {
      sim.advance(LEASE_TTL_MS + 2);
      const id = `x${i}`;
      sim.enroll(`r-${id}`);
      sim.send({
        type: 'api.create_run',
        runId: id,
        retryOf: prev,
        attempt: i,
        maxRetriesOnLost: i < 65 ? 100 : 0,
      } as never);
      const e = sim.run(id).epoch;
      sim.accept(id, `r-${id}`, e);
      sim.report(id, `r-${id}`, e, 1, 'RUNNING');
      prev = id;
    }
    sim.advance(LEASE_TTL_MS + 10);
    expect(sim.run('x65')).toMatchObject({ status: 'FAILED', retryPending: false });
    expect(resurrect(sim).rejection?.code).toBe('retry_exists');
  });

  it('4: while A (resurrected) is not terminal, its finished retry B is refused', () => {
    const sim = new Sim();
    const { e2 } = lostWithRetry(sim);
    sim.report('retry1', 'r2', e2, 2, 'FAILED');
    expect(resurrect(sim, 'run1').rejection).toBeUndefined();
    expect(sim.run('run1').status).not.toBe('FAILED');
    const before = sim.state;
    expect(resurrect(sim, 'retry1').rejection?.code).toBe('retry_exists');
    expect(sim.state).toBe(before);
  });

  it('5: renewing near the stop deadline keeps the hold past the granted expiry', () => {
    const sim = new Sim({ stopTimeoutMs: 60_000, lostGraceMs: 0, runnerLeaseGraceMs: 1_000 });
    sim.enroll('r1');
    const e = sim.startRun('run1', 'r1');
    sim.send({ type: 'api.abort', runId: 'run1' });
    sim.advance(58_000);
    sim.metrics('r1', [{ runId: 'run1', epoch: e }]);
    const granted = sim.now + LEASE_TTL_MS;
    sim.advance(60_000);
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(sim.run('run1').unconfirmedUntil).toBeGreaterThanOrEqual(
      granted + 1_000 + 60_000
    );
  });

  it('6: a stored lease without grantedUntil computes the old window', () => {
    const sim = new Sim({ stopTimeoutMs: 60_000, lostGraceMs: 0, runnerLeaseGraceMs: 1_000 });
    sim.enroll('r1');
    const e = sim.startRun('run1', 'r1');
    sim.send({ type: 'api.abort', runId: 'run1' });
    sim.advance(58_000);
    sim.metrics('r1', [{ runId: 'run1', epoch: e }]);
    delete sim.run('run1').lease.grantedUntil;
    const deadline = sim.run('run1').stopDeadlineAt;
    sim.advance(60_000);
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(sim.run('run1').unconfirmedUntil).toBe(deadline + 1_000 + 60_000);
  });

  it('7: an unrecoverable recover holds the window until the report or its end', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const e = sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + 1);
    expect(sim.run('run1').status).toBe('LOST');
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
    sim.metrics('r1', [{ runId: 'run1', epoch: e }]);
    expect(sim.run('run1')).toMatchObject({ status: 'ABORTED' });
    expect(sim.run('run1').unconfirmedUntil).toBe(sim.now + DEFAULT_CONFIG.stopTimeoutMs);
    expect(resurrect(sim, 'run1', { clearUnrecoverable: true }).rejection?.code).toBe(
      'previous_life_unconfirmed'
    );
    sim.advance(DEFAULT_CONFIG.stopTimeoutMs);
    expect(resurrect(sim, 'run1', { clearUnrecoverable: true }).rejection).toBeUndefined();
  });
});
