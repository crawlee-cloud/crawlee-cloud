import { describe, expect, it } from 'vitest';
import { DEFAULT_CONFIG, LEASE_TTL_MS, OFFER_TIMEOUT_MS, validateMessage } from '../src/index.js';
import { Sim } from './sim.js';

const remove = (sim: Sim, runnerId: string) => sim.send({ type: 'host.runner_removed', runnerId });

/** r1 holds a run that lapsed into LOST. Returns the run's epoch. */
function lostRun(sim: Sim, extra: { maxRetriesOnLost?: number } = {}): number {
  sim.enroll('r1');
  const epoch = sim.startRun('run1', 'r1', extra);
  sim.advance(LEASE_TTL_MS);
  expect(sim.run('run1').status).toBe('LOST');
  return epoch;
}

describe('host.runner_removed', () => {
  it('removes a drained runner and closes its socket', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.drain', runnerId: 'r1' });
    sim.send({ type: 'runner.drained', runnerId: 'r1', connectionId: 'r1-c1' });
    expect(sim.state.runners.r1?.mode).toBe('drained');
    const before = sim.state;

    const result = remove(sim, 'r1');

    expect(result.rejection).toBeUndefined();
    expect(sim.state.runners.r1).toBeUndefined();
    expect(result.effects).toEqual([
      { type: 'cancel_timer', timer: { kind: 'offline', runnerId: 'r1' } },
      { type: 'close_socket', runnerId: 'r1', connectionId: 'r1-c1', reason: 'runner_removed' },
    ]);
    // The input state is never mutated.
    expect(before.runners.r1).toBeDefined();
    expect(sim.timers.size).toBe(0);
  });

  it('rejects removal while the runner holds a lease (runner_busy)', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    const before = sim.state;

    const result = remove(sim, 'r1');

    expect(result.rejection).toMatchObject({ code: 'runner_busy', runnerId: 'r1' });
    expect(result.effects).toEqual([]);
    expect(sim.state).toBe(before);
  });

  it('rejects removal while the runner is stopping a run', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    sim.send({ type: 'api.abort', runId: 'run1' });
    expect(sim.run('run1').status).toBe('ABORTING');

    expect(remove(sim, 'r1').rejection?.code).toBe('runner_busy');
    expect(sim.state.runners.r1).toBeDefined();
  });

  it('rejects removal while an offer is outstanding', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    const before = sim.state;

    const result = remove(sim, 'r1');

    expect(result.rejection?.code).toBe('runner_busy');
    expect(result.effects).toEqual([]);
    expect(sim.state).toBe(before);
    expect(sim.run('run1')).toMatchObject({ status: 'LEASED', runnerId: 'r1' });
  });

  it('withdraws an offer already due and offers the run to another runner', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.enroll('r2');
    sim.now += OFFER_TIMEOUT_MS; // due, but its timer has not fired

    const result = remove(sim, 'r1');

    expect(result.rejection).toBeUndefined();
    expect(sim.state.runners.r1).toBeUndefined();
    expect(sim.run('run1')).toMatchObject({ status: 'LEASED', runnerId: 'r2', epoch: 2 });
  });

  it('leaves a queued run offered to the remaining runners', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    sim.enroll('r2', { slots: 1 });
    sim.startRun('run1', 'r1');
    sim.startRun('run2', 'r2');
    sim.send({ type: 'api.create_run', runId: 'run3' });
    sim.report('run1', 'r1', 1, 2, 'SUCCEEDED');
    // The freed slot on r1 took run3; declining puts it back in the queue.
    sim.send({
      type: 'runner.decline',
      runnerId: 'r1',
      connectionId: 'r1-c1',
      runId: 'run3',
      epoch: 1,
    });
    expect(sim.run('run3').status).toBe('QUEUED');

    expect(remove(sim, 'r1').rejection).toBeUndefined();
    expect(sim.run('run3')).toMatchObject({ status: 'QUEUED', runnerId: null });
    sim.report('run2', 'r2', 1, 2, 'SUCCEEDED');
    expect(sim.run('run3')).toMatchObject({ status: 'LEASED', runnerId: 'r2' });
  });

  it("allows removal when the runner's only run is LOST", () => {
    const sim = new Sim();
    lostRun(sim);

    const result = remove(sim, 'r1');

    expect(result.rejection).toBeUndefined();
    expect(sim.state.runners.r1).toBeUndefined();
    expect(sim.run('run1')).toMatchObject({ status: 'LOST', runnerId: 'r1' });
    expect(sim.state.active).toContain('run1');
  });

  it('a LOST run of a removed runner still fails and is retried', () => {
    const sim = new Sim();
    lostRun(sim, { maxRetriesOnLost: 1 });
    remove(sim, 'r1');
    const mark = sim.mark();

    sim.advance(DEFAULT_CONFIG.lostGraceMs);
    sim.enroll('r2');

    expect(sim.run('run1').status).toBe('FAILED');
    expect(sim.of('lease_ended', mark)).toMatchObject([{ runId: 'run1', runnerId: 'r1' }]);
    expect(sim.of('create_retry_run', mark)).toMatchObject([{ fromRunId: 'run1', attempt: 1 }]);
    const retry = sim.send({
      type: 'api.create_run',
      runId: 'run2',
      retryOf: 'run1',
      attempt: 1,
    });
    expect(retry.rejection).toBeUndefined();
    expect(sim.run('run2')).toMatchObject({ status: 'LEASED', runnerId: 'r2' });
  });

  it('a late result from a removed runner is rejected, and the run still resolves', () => {
    const sim = new Sim();
    const epoch = lostRun(sim);
    remove(sim, 'r1');

    const late = sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED', 'r1-c1');

    expect(late.rejection?.code).toBe('unknown_runner');
    sim.advance(DEFAULT_CONFIG.lostGraceMs);
    expect(sim.run('run1').status).toBe('FAILED');
  });

  it('a runner enrolled again under the same ID can still finish its LOST run', () => {
    const sim = new Sim();
    const epoch = lostRun(sim);
    remove(sim, 'r1');
    sim.enroll('r1', { conn: 'r1-c2' });

    const late = sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');

    expect(late.rejection).toBeUndefined();
    expect(sim.run('run1').status).toBe('SUCCEEDED');
  });

  it('a late offline timer of a removed runner is a no-op', () => {
    const sim = new Sim();
    sim.enroll('r1');
    remove(sim, 'r1');
    sim.now += DEFAULT_CONFIG.offlineAfterMs;
    const before = sim.state;

    const result = sim.send({ type: 'timer.fired', timer: { kind: 'offline', runnerId: 'r1' } });

    expect(result.rejection).toBeUndefined();
    expect(result.effects).toEqual([]);
    expect(sim.state).toBe(before);
  });

  it('emits no close_socket for a disconnected, offline runner', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'r1-c1' });
    sim.advance(DEFAULT_CONFIG.offlineAfterMs);
    expect(sim.state.runners.r1).toMatchObject({ offline: true, connectionId: null });

    const result = remove(sim, 'r1');

    expect(result.rejection).toBeUndefined();
    expect(sim.state.runners.r1).toBeUndefined();
    expect(result.effects.map((e) => e.type)).toEqual(['cancel_timer']);
  });

  it('closes the socket of an offline runner that was never disconnected', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.advance(DEFAULT_CONFIG.offlineAfterMs);
    expect(sim.state.runners.r1).toMatchObject({ offline: true, connectionId: 'r1-c1' });

    const result = remove(sim, 'r1');

    expect(result.rejection).toBeUndefined();
    expect(result.effects).toContainEqual({
      type: 'close_socket',
      runnerId: 'r1',
      connectionId: 'r1-c1',
      reason: 'runner_removed',
    });
  });

  it('aborting a LOST run of a removed runner resolves it', () => {
    const sim = new Sim();
    lostRun(sim);
    remove(sim, 'r1');
    const mark = sim.mark();

    const result = sim.send({ type: 'api.abort', runId: 'run1' });

    expect(result.rejection).toBeUndefined();
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(sim.of('lease_ended', mark)).toMatchObject([{ runId: 'run1', runnerId: 'r1' }]);
    expect(sim.of('send', mark)).toEqual([]);
  });

  it('removal of an unknown runner is a no-op', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const before = sim.state;

    const result = remove(sim, 'nobody');

    expect(result.rejection).toBeUndefined();
    expect(result.effects).toEqual([]);
    expect(sim.state).toBe(before);
  });

  it('a hello after removal is rejected unknown_runner', () => {
    const sim = new Sim();
    sim.enroll('r1');
    remove(sim, 'r1');

    const result = sim.hello('r1', { conn: 'r1-c2' });

    expect(result.rejection?.code).toBe('unknown_runner');
    expect(sim.state.runners.r1).toBeUndefined();
  });

  it('validate accepts host.runner_removed and rejects a missing runnerId', () => {
    expect(validateMessage({ type: 'host.runner_removed', runnerId: 'r1' })).toBeNull();
    expect(validateMessage({ type: 'host.runner_removed' })).toMatch(/runnerId/);
  });
});
