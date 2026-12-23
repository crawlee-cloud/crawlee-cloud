import { describe, expect, it } from 'vitest';
import { parseServerMessage } from '../src/runner-guards.js';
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
    expect(parseServerMessage({ ...opened, hosted: false, queueId: 'a' }).ok).toBe(false);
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
