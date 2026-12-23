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
    // The whole chain is kept while C is live, and the head is refused.
    expect(getRun(sim.state, 'run1')).toBeDefined();
    expect(resurrect(sim, 'run1').rejection?.code).toBe('retry_exists');
    expect(resurrect(sim, 'B').rejection?.code).toBe('retry_exists');
    // Even if the head was pruned by an older machine: the pruned path looks at the held retries.
    drop(sim, 'run1');
    expect(resurrect(sim, 'run1', { minEpoch: 9, minLife: 1 }).rejection?.code).toBe(
      'retry_exists'
    );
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
    expect(sim.run('run1').unconfirmedUntil).toBeGreaterThanOrEqual(granted + 1_000 + 60_000);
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
    const until = sim.run('run1').unconfirmedUntil;
    expect(until).toBe(
      sim.now +
        Math.max(DEFAULT_CONFIG.lostGraceMs, DEFAULT_CONFIG.runnerLeaseGraceMs) +
        DEFAULT_CONFIG.stopTimeoutMs
    );
    expect(resurrect(sim, 'run1', { clearUnrecoverable: true }).rejection?.code).toBe(
      'previous_life_unconfirmed'
    );
    sim.advance(until - sim.now);
    expect(resurrect(sim, 'run1', { clearUnrecoverable: true }).rejection).toBeUndefined();
  });

  it('7b/D6: the runner reporting a terminal status for an unrecoverable LOST run closes the window', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const e = sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + 1);
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
    const r = sim.report('run1', 'r1', e, 2, 'FAILED');
    expect(r.rejection?.code).toBe('run_terminal');
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(sim.run('run1').unconfirmedUntil ?? null).toBeNull();
    expect(resurrect(sim, 'run1', { clearUnrecoverable: true }).rejection).toBeUndefined();
  });

  it('7c: the terminal report closes the window opened by an unrecoverable recover', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const e = sim.startRun('run1', 'r1');
    sim.advance(LEASE_TTL_MS + 1);
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
    sim.metrics('r1', [{ runId: 'run1', epoch: e }]);
    expect(sim.run('run1').unconfirmedUntil).not.toBeNull();
    sim.report('run1', 'r1', e, 2, 'FAILED');
    expect(sim.run('run1').unconfirmedUntil ?? null).toBeNull();
  });
});

/** Quick chain: run1 lost, then `n` lost retries x1..xn (the last one runs when `liveTail`). */
function chain(sim: Sim, n: number, liveTail: boolean) {
  sim.enroll('r1', { slots: 4 });
  sim.startRun('run1', 'r1', { maxRetriesOnLost: 100 });
  let prev = 'run1';
  for (let i = 1; i <= n; i++) {
    sim.advance(LEASE_TTL_MS + 2);
    const id = `x${i}`;
    sim.enroll(`r-${id}`);
    sim.send({
      type: 'api.create_run',
      runId: id,
      retryOf: prev,
      attempt: i,
      maxRetriesOnLost: i < n || liveTail ? 100 : 0,
    } as never);
    const e = sim.run(id).epoch;
    sim.accept(id, `r-${id}`, e);
    sim.report(id, `r-${id}`, e, 1, 'RUNNING');
    prev = id;
  }
  if (!liveTail) sim.advance(LEASE_TTL_MS + 10);
}

const CHEAP = { lostGraceMs: 0, runnerLeaseGraceMs: 0, stopTimeoutMs: 1 };

describe('resurrect follow-ups: lineage (round 1)', () => {
  it('D8: a chain of exactly 64 retries is accepted', () => {
    const sim = new Sim(CHEAP);
    chain(sim, 64, false);
    expect(resurrect(sim).rejection).toBeUndefined();
  });

  it('D2: a 70-link chain with a live tail keeps what reaches the tail and prunes the oldest', () => {
    const sim = new Sim(CHEAP);
    chain(sim, 70, true);
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now + 1 } as never);
    expect(getRun(sim.state, 'run1')).toBeUndefined();
    expect(getRun(sim.state, 'x1')).toBeUndefined();
    expect(getRun(sim.state, 'x69')).toBeDefined();
    expect(getRun(sim.state, 'x10')).toBeDefined();
  });

  it('D1a: A->B->C finished, A resurrected: C is refused', () => {
    const sim = new Sim(CHEAP);
    chain(sim, 2, false);
    expect(resurrect(sim, 'run1').rejection).toBeUndefined();
    expect(resurrect(sim, 'x2').rejection?.code).toBe('retry_exists');
    expect(resurrect(sim, 'x1').rejection?.code).toBe('retry_exists');
  });

  it('D1b: A resurrected and lost again with a new retry: the old retry B is refused', () => {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 4 });
    sim.startRun('run1', 'r1', { maxRetriesOnLost: 1 });
    sim.advance(LEASE_TTL_MS + 2);
    sim.enroll('r2', { slots: 4 });
    sim.send({ type: 'api.create_run', runId: 'B', retryOf: 'run1', attempt: 1 } as never);
    const eb = sim.run('B').epoch;
    sim.accept('B', 'r2', eb);
    sim.report('B', 'r2', eb, 1, 'RUNNING');
    sim.report('B', 'r2', eb, 2, 'FAILED');
    sim.enroll('r3', { slots: 4 });
    expect(resurrect(sim, 'run1').rejection).toBeUndefined();
    const ra = sim.run('run1').runnerId;
    const ea = sim.run('run1').epoch;
    sim.accept('run1', ra, ea);
    sim.report('run1', ra, ea, 1, 'RUNNING');
    sim.run('run1').maxRetriesOnLost = 1;
    sim.advance(LEASE_TTL_MS + 2);
    expect(sim.run('run1')).toMatchObject({ status: 'FAILED', retryPending: true });
    sim.enroll('r4', { slots: 4 });
    sim.send({ type: 'api.create_run', runId: 'B2', retryOf: 'run1', attempt: 1 } as never);
    expect(sim.run('B2').status).toBe('LEASED');
    expect(resurrect(sim, 'B').rejection?.code).toBe('retry_exists');
  });

  it('D1c: an ancestor with a retry pending refuses its old retry', () => {
    const sim = new Sim(CHEAP);
    const { e2 } = lostWithRetry(sim);
    sim.report('retry1', 'r2', e2, 2, 'FAILED');
    sim.run('run1').retryPending = true;
    expect(resurrect(sim, 'retry1').rejection?.code).toBe('retry_exists');
  });

  it('D1: an ancestor with an open window refuses previous_life_unconfirmed', () => {
    const sim = new Sim({ lostGraceMs: 0, runnerLeaseGraceMs: 900_000 });
    const { e2 } = lostWithRetry(sim);
    sim.report('retry1', 'r2', e2, 2, 'FAILED');
    sim.run('run1').unconfirmedUntil = sim.now + 1000;
    expect(resurrect(sim, 'retry1').rejection?.code).toBe('previous_life_unconfirmed');
  });

  it('D3: prune keeps a finished retry while the run it retries is held', () => {
    const sim = new Sim({ lostGraceMs: 0, runnerLeaseGraceMs: 900_000 });
    const { e2 } = lostWithRetry(sim);
    sim.report('retry1', 'r2', e2, 2, 'SUCCEEDED');
    sim.run('run1').unconfirmedUntil = sim.now + 1000;
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now + 1 } as never);
    expect(getRun(sim.state, 'run1')).toBeDefined();
    expect(getRun(sim.state, 'retry1')).toBeDefined();
    sim.advance(1000);
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now + 1 } as never);
    expect(getRun(sim.state, 'run1')).toBeUndefined();
    expect(getRun(sim.state, 'retry1')).toBeUndefined();
  });
});
