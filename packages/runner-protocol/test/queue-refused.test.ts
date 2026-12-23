import { describe, expect, it } from 'vitest';
import { parseServerMessage } from '../src/runner-guards.js';
import { checkQueueOpen } from '../src/index.js';
import { Sim } from './sim.js';

const opened = { type: 'queue_opened', runId: 'r1', queueName: 'q' };
const refused = { type: 'queue_refused', runId: 'r1', queueName: 'q', code: 'x', message: 'm' };

describe('queue_opened / queue_refused parsing', () => {
  it('accepts queue_opened with and without hosted', () => {
    expect(parseServerMessage(opened)).toEqual({ ok: true, message: opened });
    const h = { ...opened, hosted: true, queueId: 'qid' };
    expect(parseServerMessage(h)).toEqual({ ok: true, message: h });
  });

  it('rejects hosted without a usable queueId, and hosted values other than true', () => {
    expect(parseServerMessage({ ...opened, hosted: true }).ok).toBe(false);
    expect(parseServerMessage({ ...opened, hosted: true, queueId: 5 }).ok).toBe(false);
    expect(parseServerMessage({ ...opened, hosted: true, queueId: '' }).ok).toBe(false);
    expect(parseServerMessage({ ...opened, hosted: true, queueId: 'x'.repeat(257) }).ok).toBe(
      false
    );
    expect(parseServerMessage({ ...opened, hosted: 'yes', queueId: 'a' }).ok).toBe(false);
    expect(parseServerMessage({ ...opened, hosted: 1, queueId: 'a' }).ok).toBe(false);
  });

  it('hosted false or null is a local open: no queueId needed, stray one dropped (I1)', () => {
    expect(parseServerMessage({ ...opened, hosted: false })).toEqual({ ok: true, message: opened });
    expect(parseServerMessage({ ...opened, hosted: null })).toEqual({ ok: true, message: opened });
    expect(parseServerMessage({ ...opened, hosted: false, queueId: 'a' })).toEqual({
      ok: true,
      message: opened,
    });
    expect(parseServerMessage({ ...opened, hosted: null, queueId: 'a' })).toEqual({
      ok: true,
      message: opened,
    });
  });

  it('does not require a queueId when hosted is absent, and drops a stray one', () => {
    const r = parseServerMessage({ ...opened, queueId: 'a' });
    expect(r).toEqual({ ok: true, message: opened });
  });

  it('accepts queue_refused, enforces size limits and strips unknown fields', () => {
    expect(parseServerMessage(refused)).toEqual({ ok: true, message: refused });
    expect(parseServerMessage({ ...refused, extra: 1 })).toEqual({ ok: true, message: refused });
    expect(parseServerMessage({ ...refused, code: 'c'.repeat(64) }).ok).toBe(true);
    expect(parseServerMessage({ ...refused, code: 'c'.repeat(65) }).ok).toBe(false);
    expect(parseServerMessage({ ...refused, code: '' }).ok).toBe(false);
    expect(parseServerMessage({ ...refused, message: 'm'.repeat(4096) }).ok).toBe(true);
    expect(parseServerMessage({ ...refused, message: 'm'.repeat(4097) }).ok).toBe(false);
    expect(parseServerMessage({ ...refused, message: 3 }).ok).toBe(false);
    expect(parseServerMessage({ ...refused, queueName: undefined }).ok).toBe(false);
  });

  it('strips unknown fields from queue_opened', () => {
    expect(parseServerMessage({ ...opened, extra: 1 })).toEqual({ ok: true, message: opened });
  });
});

describe('second runner opening an owned queue', () => {
  it('is rejected and sent exactly one queue_refused with the same code', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    sim.enroll('r2', { slots: 1 });
    const e1 = sim.startRun('a', 'r1');
    const e2 = sim.startRun('b', 'r2');
    const open = (runId: string, runnerId: string, epoch: number) =>
      sim.send({
        type: 'runner.queue_open',
        runnerId,
        connectionId: sim.conn(runnerId),
        runId,
        epoch,
        queueName: 'q',
      });
    const first = open('a', 'r1', e1);
    expect(first.rejection).toBeUndefined();
    expect(sim.sent('r1', 'queue_refused')).toEqual([]);
    expect(sim.sent('r1', 'queue_opened')).toHaveLength(1);

    const second = open('b', 'r2', e2);
    expect(second.rejection?.code).toBe('queue_owned_by_other_runner');
    const sends = second.effects.filter((e) => e.type === 'send');
    expect(sends).toHaveLength(1);
    expect(sends[0]).toMatchObject({
      runnerId: 'r2',
      connectionId: sim.conn('r2'),
      message: {
        type: 'queue_refused',
        runId: 'b',
        queueName: 'q',
        code: 'queue_owned_by_other_runner',
      },
    });
    expect(sim.sent('r2', 'queue_opened')).toEqual([]);
    expect(sim.sent('r1', 'queue_refused')).toEqual([]);
  });

  it('other rejections of an open send no queue_refused', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    const r = sim.send({
      type: 'runner.queue_open',
      runnerId: 'r1',
      connectionId: sim.conn('r1'),
      runId: 'nope',
      epoch: 1,
      queueName: 'q',
    });
    expect(r.rejection).toBeDefined();
    expect(sim.sent('r1', 'queue_refused')).toEqual([]);
  });
});

describe('checkQueueOpen: a host checks an open before answering hosted (I2)', () => {
  const openMsg = (sim: Sim, runId: string, runnerId: string, epoch: number) => ({
    type: 'runner.queue_open' as const,
    runnerId,
    connectionId: sim.conn(runnerId),
    runId,
    epoch,
    queueName: 'q',
  });

  it('passes for a running run and changes nothing', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    const e = sim.startRun('a', 'r1');
    const before = JSON.stringify(sim.state);
    expect(checkQueueOpen(sim.state, openMsg(sim, 'a', 'r1', e), sim.now)).toEqual({ ok: true });
    expect(JSON.stringify(sim.state)).toBe(before);
  });

  it('refuses a stale epoch', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    const e = sim.startRun('a', 'r1');
    const r = checkQueueOpen(sim.state, openMsg(sim, 'a', 'r1', e + 1), sim.now);
    expect(r.ok).toBe(false);
    const stale = checkQueueOpen(sim.state, openMsg(sim, 'a', 'r1', e - 1 || 99), sim.now);
    expect(stale.ok).toBe(false);
  });

  it('refuses a run whose offer is not accepted yet', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    sim.send({ type: 'api.create_run', runId: 'a' });
    const run = sim.run('a');
    expect(run.status).toBe('LEASED');
    const r = checkQueueOpen(sim.state, openMsg(sim, 'a', 'r1', run.epoch), sim.now);
    expect(r).toMatchObject({ ok: false, rejection: { code: 'illegal_transition' } });
  });

  it('refuses a wrong connection and a queue another runner owns', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    sim.enroll('r2', { slots: 1 });
    const e1 = sim.startRun('a', 'r1');
    const e2 = sim.startRun('b', 'r2');
    const wrong = { ...openMsg(sim, 'a', 'r1', e1), connectionId: 'other' };
    expect(checkQueueOpen(sim.state, wrong, sim.now).ok).toBe(false);
    sim.send(openMsg(sim, 'a', 'r1', e1));
    const r = checkQueueOpen(sim.state, openMsg(sim, 'b', 'r2', e2), sim.now);
    expect(r).toMatchObject({ ok: false, rejection: { code: 'queue_owned_by_other_runner' } });
  });

  it('refuses a message that is not a queue_open', () => {
    const sim = new Sim();
    const r = checkQueueOpen(sim.state, { type: 'api.drain', runnerId: 'r1' }, sim.now);
    expect(r.ok).toBe(false);
  });
});
