import { describe, expect, it } from 'vitest';
import { LEASE_TTL_MS, getRun } from '../src/index.js';
import { Sim } from './sim.js';

const CHEAP = { lostGraceMs: 0, runnerLeaseGraceMs: 0, stopTimeoutMs: 1 };
const resurrect = (sim: Sim, runId: string, extra: object = {}) =>
  sim.send({ type: 'api.resurrect_run', runId, ...extra } as never);
const drop = (sim: Sim, id: string) => {
  for (const s of Object.values(sim.state.runShards))
    if (s && id in s) delete (s as Record<string, unknown>)[id];
};
const held = (sim: Sim) =>
  Object.values(sim.state.runShards).reduce((n, s) => n + Object.keys(s ?? {}).length, 0);

/** run1 -> ids by lost retries; tail running and reporting. */
function liveChain(ids: string[]) {
  const sim = new Sim(CHEAP);
  sim.enroll('r1', { slots: 4 });
  sim.startRun('run1', 'r1', { maxRetriesOnLost: 10 });
  let prev = 'run1';
  ids.forEach((id, i) => {
    sim.advance(LEASE_TTL_MS + 2);
    sim.enroll(`r-${id}`, { slots: 4 });
    sim.send({
      type: 'api.create_run',
      runId: id,
      retryOf: prev,
      attempt: i + 1,
      maxRetriesOnLost: 10,
    } as never);
    const e = sim.run(id).epoch;
    sim.accept(id, `r-${id}`, e);
    sim.report(id, `r-${id}`, e, 1, 'RUNNING');
    prev = id;
  });
  const tail = ids[ids.length - 1];
  const e = sim.run(tail).epoch;
  for (let t = 0; t < 3_600_000; t += 60_000) {
    sim.advance(60_000);
    sim.metrics(`r-${tail}`, [{ runId: tail, epoch: e }]);
  }
  return sim;
}

/** run1 -> x1..xn by lost retries, xn finished; then a month passes. */
function finishedChain(n: number) {
  const sim = new Sim(CHEAP);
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
      maxRetriesOnLost: i < n ? 100 : 0,
    } as never);
    const e = sim.run(id).epoch;
    sim.accept(id, `r-${id}`, e);
    sim.report(id, `r-${id}`, e, 1, 'RUNNING');
    prev = id;
  }
  sim.report(`x${n}`, `r-x${n}`, sim.run(`x${n}`).epoch, 2, 'SUCCEEDED');
  sim.advance(30 * 24 * 3600_000);
  return sim;
}

describe('round-2 gaps', () => {
  it('N1: a pruned middle link resurrected without lineageId is refused while a grand-retry runs', () => {
    const sim = liveChain(['B', 'C', 'D']);
    for (const id of ['run1', 'B', 'C']) drop(sim, id);
    const before = sim.state;
    const r = resurrect(sim, 'B', { minEpoch: 50, minLife: 3, attempt: 1, retryOf: 'run1' });
    expect(r.rejection?.code).toBe('retry_exists');
    expect(sim.state).toBe(before);
  });

  it('N1b: a pruned retry resurrected under a held original takes the original lineage', () => {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 4 });
    sim.startRun('R', 'r1', {});
    sim.report('R', 'r1', sim.run('R').epoch, 2, 'SUCCEEDED');
    resurrect(sim, 'X', { minEpoch: 5, minLife: 2, attempt: 1, retryOf: 'R' });
    // Either refused (R.retryRunId does not name X) or stored with R's lineage, never its own.
    const x = getRun(sim.state, 'X');
    if (x) expect(x.lineageId).toBe('R');
  });

  it('N2: a finished chain longer than the cap is pruned once every window has closed', () => {
    const sim = finishedChain(70);
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now } as never);
    expect(held(sim)).toBeLessThan(71);
  });

  it('N3: a legacy run whose root was pruned still finds a stamped retry of its family', () => {
    const sim = liveChain(['A2', 'B2']);
    delete sim.run('run1').lineageId;
    delete sim.run('A2').lineageId;
    sim.run('A2').retryRunId = null;
    // A state saved before the field existed: the first step stamps it.
    delete (sim.state as { lineageStamped?: true }).lineageStamped;
    sim.send({ type: 'host.prune_runs', finishedBefore: 0 } as never);
    drop(sim, 'run1');
    expect(sim.run('B2').lineageId).toBe('run1');
    expect(resurrect(sim, 'A2').rejection?.code).toBe('retry_exists');
  });
});

describe('round-3 rulings', () => {
  function finishedRun(id: string) {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 4 });
    sim.startRun(id, 'r1', {});
    sim.report(id, 'r1', sim.run(id).epoch, 2, 'SUCCEEDED');
    sim.advance(60_000);
    return sim;
  }

  it('a pruned resurrect of B under held A joins A, so A is then refused retry_exists while B runs', () => {
    const sim = finishedRun('A');
    expect(
      resurrect(sim, 'B', { minEpoch: 5, minLife: 2, attempt: 1, retryOf: 'A' }).rejection
    ).toBeUndefined();
    expect(sim.run('B').lineageId).toBe('A');
    expect(resurrect(sim, 'A').rejection?.code).toBe('retry_exists');
  });

  it('a pruned retry whose original is gone needs lineageId (invalid_message); a lineage root and a fresh run do not', () => {
    const sim = new Sim(CHEAP);
    const before = sim.state;
    const noId = resurrect(sim, 'B', { minEpoch: 5, minLife: 2, attempt: 1, retryOf: 'gone' });
    expect(noId.rejection?.code).toBe('invalid_message');
    expect(noId.rejection?.message).toContain('lineageId is required');
    expect(resurrect(sim, 'B', { minEpoch: 5, minLife: 2, attempt: 2 }).rejection?.code).toBe(
      'invalid_message'
    );
    expect(sim.state).toBe(before);
    expect(
      resurrect(sim, 'B', {
        minEpoch: 5,
        minLife: 2,
        attempt: 1,
        retryOf: 'gone',
        lineageId: 'gone',
      }).rejection
    ).toBeUndefined();
    expect(sim.run('B').lineageId).toBe('gone');
    expect(resurrect(sim, 'F', { minEpoch: 5, minLife: 2 }).rejection).toBeUndefined();
    expect(sim.run('F').lineageId).toBe('F');
  });

  it('a lineageId that differs from the held original is invalid_message on a pruned resurrect and on create_run', () => {
    const sim = finishedRun('R');
    const before = sim.state;
    const r = resurrect(sim, 'X', {
      minEpoch: 5,
      minLife: 2,
      attempt: 1,
      retryOf: 'R',
      lineageId: 'OTHER',
    });
    expect(r.rejection?.code).toBe('invalid_message');
    expect(sim.state).toBe(before);
    expect(
      resurrect(sim, 'X', { minEpoch: 5, minLife: 2, attempt: 1, retryOf: 'R', lineageId: 'R' })
        .rejection
    ).toBeUndefined();

    const lost = new Sim(CHEAP);
    lost.enroll('r1', { slots: 4 });
    lost.startRun('L', 'r1', { maxRetriesOnLost: 1 });
    lost.advance(LEASE_TTL_MS + 2);
    expect(lost.run('L').retryPending).toBe(true);
    const bad = lost.send({
      type: 'api.create_run',
      runId: 'L2',
      retryOf: 'L',
      attempt: 1,
      lineageId: 'OTHER',
    } as never);
    expect(bad.rejection?.code).toBe('invalid_message');
    expect(getRun(lost.state, 'L2')).toBeUndefined();
    const ok = lost.send({
      type: 'api.create_run',
      runId: 'L2',
      retryOf: 'L',
      attempt: 1,
      lineageId: 'L',
    } as never);
    expect(ok.rejection).toBeUndefined();
    expect(lost.run('L2').lineageId).toBe('L');
  });

  it('N2: a chain past the cap with a live tail keeps what it needs and refuses resurrects', () => {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 4 });
    sim.startRun('run1', 'r1', { maxRetriesOnLost: 100 });
    let prev = 'run1';
    for (let i = 1; i <= 70; i++) {
      sim.advance(LEASE_TTL_MS + 2);
      const id = `x${i}`;
      sim.enroll(`r-${id}`);
      sim.send({
        type: 'api.create_run',
        runId: id,
        retryOf: prev,
        attempt: i,
        maxRetriesOnLost: 100,
      } as never);
      const e = sim.run(id).epoch;
      sim.accept(id, `r-${id}`, e);
      sim.report(id, `r-${id}`, e, 1, 'RUNNING');
      prev = id;
    }
    const e = sim.run('x70').epoch;
    for (let t = 0; t < 3_600_000; t += 60_000) {
      sim.advance(60_000);
      sim.metrics('r-x70', [{ runId: 'x70', epoch: e }]);
    }
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now } as never);
    // Everything above the live tail stays: the root of the chain is still held and refused.
    expect(getRun(sim.state, 'run1')).toBeDefined();
    expect(getRun(sim.state, 'x70')).toBeDefined();
    expect(resurrect(sim, 'run1').rejection?.code).toBe('retry_exists');
    expect(resurrect(sim, 'x1').rejection?.code).toBe('retry_exists');
  });

  it('N2: a finished chain past the cap is dropped entirely once all is closed', () => {
    const sim = finishedChain(70);
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now } as never);
    expect(held(sim)).toBe(0);
  });

  it('N4: a live member wins over an open window, in either check', () => {
    // B (finished, window open) is held; C, a second lineage member, is live.
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 4 });
    sim.startRun('A', 'r1', {});
    sim.report('A', 'r1', sim.run('A').epoch, 2, 'SUCCEEDED');
    sim.advance(60_000);
    expect(
      resurrect(sim, 'B', { minEpoch: 5, minLife: 2, attempt: 1, retryOf: 'A' }).rejection
    ).toBeUndefined();
    // Give the finished A an open window as well as a live retry B.
    sim.run('A').unconfirmedUntil = sim.now + 1_000_000;
    expect(resurrect(sim, 'A').rejection?.code).toBe('retry_exists');
    // Window alone, nothing live: previous_life_unconfirmed.
    sim.send({ type: 'api.abort', runId: 'B' } as never);
    sim.advance(10);
    sim.run('B').unconfirmedUntil = null;
    expect(resurrect(sim, 'A').rejection?.code).toBe('previous_life_unconfirmed');
  });

  it('N4: an open window on a linked run does not hide a live member found by the lineage scan', () => {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 4 });
    for (const id of ['X', 'Z']) {
      sim.startRun(id, 'r1', {});
      sim.report(id, 'r1', sim.run(id).epoch, 2, 'SUCCEEDED');
    }
    sim.startRun('Y', 'r1', {});
    sim.advance(10);
    // Z retries X (X has an open window); Y is live in the same lineage with no link.
    for (const id of ['X', 'Z', 'Y']) sim.run(id).lineageId = 'L';
    sim.run('Z').retryOf = 'X';
    sim.run('X').unconfirmedUntil = sim.now + 1_000_000;
    expect(resurrect(sim, 'Z').rejection?.code).toBe('retry_exists');
  });
});
