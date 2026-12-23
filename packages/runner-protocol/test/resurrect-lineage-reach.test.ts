import { describe, expect, it } from 'vitest';
import { LEASE_TTL_MS, getRun } from '../src/index.js';
import { Sim } from './sim.js';

const CHEAP = { lostGraceMs: 0, runnerLeaseGraceMs: 0, stopTimeoutMs: 1 };
const resurrect = (sim: Sim, runId: string, extra: object = {}) =>
  sim.send({ type: 'api.resurrect_run', runId, ...extra } as never);
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED-OUT']);

/** run1 -> ids by lost retries (each link lost after LEASE_TTL); the tail is running. */
function chain(ids: string[]) {
  const sim = new Sim(CHEAP);
  sim.enroll('r1', { slots: 4 });
  sim.startRun('run1', 'r1', { maxRetriesOnLost: 10 });
  let prev = 'run1';
  ids.forEach((id, i) => {
    sim.advance(LEASE_TTL_MS + 2);
    sim.enroll(`r-${id}`, { slots: 4 });
    const r = sim.send({
      type: 'api.create_run',
      runId: id,
      retryOf: prev,
      attempt: i + 1,
      maxRetriesOnLost: 10,
    } as never);
    expect(r.rejection).toBeUndefined();
    const e = sim.run(id).epoch;
    sim.accept(id, `r-${id}`, e);
    sim.report(id, `r-${id}`, e, 1, 'RUNNING');
    prev = id;
  });
  return sim;
}

describe('reachable by messages only', () => {
  it('N1: resurrect C, finish it, resurrect D, prune; a pruned resurrect of B (no lineageId) is refused while D runs', () => {
    const sim = chain(['B', 'C', 'D']);
    const eD = sim.run('D').epoch;
    sim.report('D', 'r-D', eD, 2, 'SUCCEEDED');
    sim.advance(60_000);
    expect(resurrect(sim, 'C').rejection).toBeUndefined();
    sim.send({ type: 'api.abort', runId: 'C' } as never);
    sim.advance(60_000);
    expect(TERMINAL.has(sim.run('C').status)).toBe(true);
    expect(sim.run('C').unconfirmedUntil ?? null).toBeNull();
    expect(resurrect(sim, 'D').rejection).toBeUndefined();
    expect(TERMINAL.has(sim.run('D').status)).toBe(false);
    sim.advance(60_000);
    sim.send({ type: 'host.prune_runs', finishedBefore: sim.now } as never);
    expect(['run1', 'B', 'C'].map((id) => getRun(sim.state, id) === undefined)).toEqual([
      true,
      true,
      true,
    ]);
    // The host brings back B (it knows attempt and original, not the new field).
    const r = resurrect(sim, 'B', { minEpoch: 50, minLife: 3, attempt: 1, retryOf: 'run1' });
    expect(r.rejection?.code).toBe('retry_exists');
  });

  it('N1b: a pruned retry X stamped with its own id lets its original R come back while X runs', () => {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 4 });
    sim.startRun('R', 'r1', {});
    sim.report('R', 'r1', sim.run('R').epoch, 2, 'SUCCEEDED');
    sim.advance(60_000);
    const x = resurrect(sim, 'X', { minEpoch: 5, minLife: 2, attempt: 1, retryOf: 'R' });
    if (x.rejection) return; // refusing X is safe
    expect(TERMINAL.has(sim.run('X').status)).toBe(false);
    expect(resurrect(sim, 'R').rejection?.code).toBe('retry_exists');
  });

  it('N1c: a named lineageId that disagrees with the held original is not stored', () => {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 4 });
    sim.startRun('R', 'r1', {});
    sim.report('R', 'r1', sim.run('R').epoch, 2, 'SUCCEEDED');
    sim.advance(60_000);
    const x = resurrect(sim, 'X', {
      minEpoch: 5,
      minLife: 2,
      attempt: 1,
      retryOf: 'R',
      lineageId: 'OTHER',
    });
    if (x.rejection) return;
    expect(sim.run('X').lineageId).toBe('R');
  });
});
