import { describe, expect, it } from 'vitest';
import { createState, step, type ProtocolState } from '../src/index.js';
import { Sim } from './sim.js';

const ids = (n: number) => Array.from({ length: n }, (_, i) => `run${String(i).padStart(3, '0')}`);

/** Declines every pending offer of `runnerId` until none is left; returns how many. */
function declineAll(sim: Sim, runnerId: string, cap = 5000): number {
  let declines = 0;
  for (;;) {
    const offered = Object.values(allRuns(sim)).filter(
      (r) => r.status === 'LEASED' && r.runnerId === runnerId
    );
    if (offered.length === 0) return declines;
    if (declines >= cap) throw new Error('decline loop did not terminate');
    const r = offered[0];
    declines++;
    sim.send({
      type: 'runner.decline',
      runnerId,
      connectionId: sim.conn(runnerId),
      runId: r.id,
      epoch: r.epoch,
    });
  }
}

function allRuns(sim: Sim) {
  const out: Record<string, ReturnType<Sim['run']>> = {};
  for (const shard of Object.values(sim.state.runShards)) {
    for (const [id, run] of Object.entries(shard)) out[id] = run;
  }
  return out;
}

describe('a run every fitting runner declined waits for its wake', () => {
  for (const slots of [1, 4]) {
    it(`slots=${slots}, N=12, one decliner: constant declines per cycle`, () => {
      const sim = new Sim();
      sim.enroll('r', { slots });
      for (const id of ids(12)) sim.send({ type: 'api.create_run', runId: id });
      const first = declineAll(sim, 'r');
      expect(first).toBeLessThanOrEqual(24);
      for (const id of ids(12)) expect(sim.run(id).status).toBe('QUEUED');
      sim.advance(sim.state.config.offerTimeoutMs);
      const second = declineAll(sim, 'r');
      expect(second).toBeGreaterThan(0);
      expect(second).toBeLessThanOrEqual(12);
    });
  }

  for (const decliderSlots of [1, 4]) {
    it(`decliner (slots=${decliderSlots}) + accepter: all runs go to the accepter in order`, () => {
      const sim = new Sim();
      sim.enroll('a-decliner', { slots: decliderSlots });
      sim.enroll('z-accepter', { slots: 1 });
      let declines = 0;
      const accepted: string[] = [];
      for (const id of ids(12)) sim.send({ type: 'api.create_run', runId: id });
      for (let guard = 0; guard < 500; guard++) {
        declines += declineAll(sim, 'a-decliner');
        const mine = Object.values(allRuns(sim)).find(
          (r) => r.status === 'LEASED' && r.runnerId === 'z-accepter'
        );
        if (!mine) break;
        accepted.push(mine.id);
        sim.accept(mine.id, 'z-accepter', mine.epoch);
        sim.report(mine.id, 'z-accepter', mine.epoch, 1, 'RUNNING');
        sim.report(mine.id, 'z-accepter', mine.epoch, 2, 'SUCCEEDED');
      }
      // The first offers (made before the decliner's declines) may go to the
      // accepter out of order; every run after that is taken in order.
      expect([...accepted].sort()).toEqual(ids(12));
      expect(accepted.slice(1)).toEqual(accepted.slice(1).sort());
      expect(declines).toBeLessThanOrEqual(12);
    });
  }

  it('a held run does not block a later run in its class', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    sim.send({ type: 'api.create_run', runId: 'run000' });
    sim.send({ type: 'api.create_run', runId: 'run001' });
    // r1 holds run000 and declines it; run001 is offered to r1 and declined too.
    const r0 = sim.run('run000');
    sim.send({
      type: 'runner.decline',
      runnerId: 'r1',
      connectionId: 'r1-c1',
      runId: 'run000',
      epoch: r0.epoch,
    });
    // run000 is now held (only r1 fits); run001 is LEASED to r1.
    expect(sim.run('run000').status).toBe('QUEUED');
    expect(sim.run('run001')).toMatchObject({ status: 'LEASED', runnerId: 'r1' });
    sim.send({
      type: 'runner.decline',
      runnerId: 'r1',
      connectionId: 'r1-c1',
      runId: 'run001',
      epoch: sim.run('run001').epoch,
    });
    expect(sim.run('run001').status).toBe('QUEUED');
    // Both are held (r1 is the only runner and declined them): run002 is not blocked.
    sim.send({ type: 'api.create_run', runId: 'run002' });
    expect(sim.run('run002')).toMatchObject({ status: 'LEASED', runnerId: 'r1' });
    // A runner that joins during the hold and declined nothing gets the oldest held run.
    sim.enroll('r2', { slots: 1 });
    expect(sim.run('run000')).toMatchObject({ status: 'LEASED', runnerId: 'r2' });
  });

  it('a held run does not block another class', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    sim.enroll('r2', { slots: 1, labels: ['gpu'] });
    sim.send({ type: 'api.create_run', runId: 'run000', labels: ['gpu'] });
    expect(sim.run('run000')).toMatchObject({ runnerId: 'r2' });
    sim.send({
      type: 'runner.decline',
      runnerId: 'r2',
      connectionId: 'r2-c1',
      runId: 'run000',
      epoch: sim.run('run000').epoch,
    });
    expect(sim.run('run000').status).toBe('QUEUED');
    sim.send({ type: 'api.create_run', runId: 'run001' });
    expect(sim.run('run001').status).toBe('LEASED');
  });

  it('offers again once the hold passes, to the same runner', () => {
    const sim = new Sim();
    sim.enroll('r', { slots: 1 });
    sim.send({ type: 'api.create_run', runId: 'run000' });
    const epoch = sim.run('run000').epoch;
    sim.send({
      type: 'runner.decline',
      runnerId: 'r',
      connectionId: 'r-c1',
      runId: 'run000',
      epoch,
    });
    expect(sim.run('run000').status).toBe('QUEUED');
    sim.send({ type: 'runner.ping', runnerId: 'r', connectionId: 'r-c1' });
    expect(sim.run('run000').status).toBe('QUEUED');
    sim.advance(sim.state.config.offerTimeoutMs - 1);
    sim.send({ type: 'runner.ping', runnerId: 'r', connectionId: 'r-c1' });
    expect(sim.run('run000').status).toBe('QUEUED');
    sim.advance(1);
    expect(sim.run('run000')).toMatchObject({ status: 'LEASED', runnerId: 'r', epoch: epoch + 1 });
    expect(sim.run('run000').offerHoldUntil).toBeUndefined();
  });

  it('an aborted held run leaves no hold; a requeued run starts with none', () => {
    const sim = new Sim();
    sim.enroll('r', { slots: 1 });
    sim.send({ type: 'api.create_run', runId: 'run000' });
    sim.send({
      type: 'runner.decline',
      runnerId: 'r',
      connectionId: 'r-c1',
      runId: 'run000',
      epoch: sim.run('run000').epoch,
    });
    expect(sim.run('run000').offerHoldUntil).toBeGreaterThan(sim.now);
    sim.send({ type: 'api.abort', runId: 'run000' });
    expect(sim.run('run000').status).toBe('ABORTED');
    expect(sim.run('run000').offerHoldUntil).toBeUndefined();

    // A run that was held, then offered, accepted, lost and requeued: no hold.
    sim.send({ type: 'api.create_run', runId: 'run001', maxRetriesOnLost: 0 });
    sim.send({
      type: 'runner.decline',
      runnerId: 'r',
      connectionId: 'r-c1',
      runId: 'run001',
      epoch: sim.run('run001').epoch,
    });
    sim.advance(sim.state.config.offerTimeoutMs);
    const run = sim.run('run001');
    expect(run.status).toBe('LEASED');
    expect(run.offerHoldUntil).toBeUndefined();
    // Offer expires unanswered: all declined again, a fresh hold, no stale one.
    sim.advance(sim.state.config.offerTimeoutMs);
    expect(sim.run('run001').status).toBe('QUEUED');
    expect(sim.run('run001').offerHoldUntil).toBeGreaterThan(sim.now);
  });

  it('state round trip: old state without the field and state with it both work', () => {
    const sim = new Sim();
    sim.enroll('r', { slots: 1 });
    sim.send({ type: 'api.create_run', runId: 'run000' });
    sim.send({
      type: 'runner.decline',
      runnerId: 'r',
      connectionId: 'r-c1',
      runId: 'run000',
      epoch: sim.run('run000').epoch,
    });
    const held: ProtocolState = JSON.parse(JSON.stringify(sim.state));
    const hold = sim.run('run000').offerHoldUntil;
    expect(hold).toBe(sim.now + sim.state.config.offerTimeoutMs);
    const r1 = step(held, { type: 'runner.ping', runnerId: 'r', connectionId: 'r-c1' }, sim.now);
    expect(r1.rejection).toBeUndefined();
    // Strip the field as an old state would have it.
    const old: ProtocolState = JSON.parse(JSON.stringify(sim.state));
    for (const shard of Object.values(old.runShards)) {
      for (const run of Object.values(shard))
        delete (run as { offerHoldUntil?: number }).offerHoldUntil;
    }
    const r2 = step(old, { type: 'runner.ping', runnerId: 'r', connectionId: 'r-c1' }, sim.now);
    expect(r2.rejection).toBeUndefined();
    expect(createState()).toBeDefined();
  });
});
