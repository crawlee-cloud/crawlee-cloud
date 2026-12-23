import { describe, expect, it } from 'vitest';
import { LEASE_TTL_MS, getRun } from '../src/index.js';
import { Sim } from './sim.js';

const CHEAP = { lostGraceMs: 0, runnerLeaseGraceMs: 0, stopTimeoutMs: 1 };
const resurrect = (sim: Sim, runId: string, extra: object = {}) =>
  sim.send({ type: 'api.resurrect_run', runId, ...extra } as never);
const TERMINAL = new Set(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED_OUT']);

function chain(ids: string[]) {
  const sim = new Sim(CHEAP);
  sim.enroll('r1', { slots: 8 });
  sim.startRun('run1', 'r1', { maxRetriesOnLost: 20 });
  let prev = 'run1';
  ids.forEach((id, i) => {
    sim.advance(LEASE_TTL_MS + 2);
    sim.enroll(`r-${id}`, { slots: 8 });
    const r = sim.send({
      type: 'api.create_run',
      runId: id,
      retryOf: prev,
      attempt: i + 1,
      maxRetriesOnLost: 20,
    } as never);
    expect(r.rejection).toBeUndefined();
    const e = sim.run(id).epoch;
    sim.accept(id, `r-${id}`, e);
    sim.report(id, `r-${id}`, e, 1, 'RUNNING');
    prev = id;
  });
  return sim;
}
/** Resurrect `id` (known) and abort it so it ends with a closed window. */
function bounce(sim: Sim, id: string) {
  expect(resurrect(sim, id).rejection).toBeUndefined();
  sim.send({ type: 'api.abort', runId: id } as never);
  sim.advance(60_000);
  expect(TERMINAL.has(sim.run(id).status)).toBe(true);
}
/** The N1 setup at configurable depth: chain run1->B->C->D->E, tail succeeds, bounce `mid`, resurrect `live`, prune. */
function setup(mid: string, live: string) {
  const sim = chain(['B', 'C', 'D', 'E']);
  sim.report('E', 'r-E', sim.run('E').epoch, 2, 'SUCCEEDED');
  sim.advance(60_000);
  bounce(sim, mid);
  expect(resurrect(sim, live).rejection).toBeUndefined();
  sim.advance(60_000);
  sim.send({ type: 'host.prune_runs', finishedBefore: sim.now } as never);
  return sim;
}

describe('resurrect of a pruned run: held records contradict the host', () => {
  it('a pruned root resurrected with another family lineageId (host error) while its family runs', () => {
    const sim = setup('B', 'E');
    expect(getRun(sim.state, 'run1')).toBeUndefined();
    const r = resurrect(sim, 'run1', { minEpoch: 99, minLife: 9, lineageId: 'OTHER' });
    expect(r.rejection?.code).toBe('retry_exists');
  });

  it('a missing lineageId on a pruned retry is invalid_message, never previous_life_unconfirmed', () => {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 8 });
    sim.send({ type: 'api.create_run', runId: 'R', lineageId: 'X', maxRetriesOnLost: 0 } as never);
    const e = sim.run('R').epoch;
    sim.accept('R', 'r1', e);
    sim.report('R', 'r1', e, 1, 'RUNNING');
    sim.advance(LEASE_TTL_MS + 2);
    sim.run('R').unconfirmedUntil = sim.now + 1_000_000;
    expect(TERMINAL.has(sim.run('R').status)).toBe(true);
    const r = resurrect(sim, 'GONE', { minEpoch: 9, minLife: 9, attempt: 1, retryOf: 'X' });
    expect(r.rejection?.code).toBe('invalid_message');
  });

  it('a missing lineageId on a pruned retry whose family runs is retry_exists', () => {
    const sim = new Sim(CHEAP);
    sim.enroll('r1', { slots: 8 });
    sim.send({ type: 'api.create_run', runId: 'R', lineageId: 'X', maxRetriesOnLost: 0 } as never);
    const e = sim.run('R').epoch;
    sim.accept('R', 'r1', e);
    sim.report('R', 'r1', e, 1, 'RUNNING');
    const r = resurrect(sim, 'GONE', { minEpoch: 9, minLife: 9, attempt: 1, retryOf: 'X' });
    expect(r.rejection?.code).toBe('retry_exists');
  });
});
