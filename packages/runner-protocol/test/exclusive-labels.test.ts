import { describe, expect, it } from 'vitest';
import { MAX_LIST_LENGTH, MAX_ID_LENGTH } from '../src/validate.js';
import type { Message } from '../src/index.js';
import { Sim } from './sim.js';

type Hello = Extract<Message, { type: 'runner.hello' }>;

function helloMessage(
  runnerId: string,
  opts: { slots?: number; labels?: string[]; exclusive?: string[] } = {}
): Hello {
  return {
    type: 'runner.hello',
    runnerId,
    connectionId: `${runnerId}-c1`,
    instanceId: `${runnerId}-i1`,
    capacity: { slots: opts.slots ?? 4, memoryMb: 8192 },
    labels: opts.labels ?? [],
    leases: [],
    ...(opts.exclusive !== undefined ? { exclusiveLabels: opts.exclusive } : {}),
  };
}

function join(sim: Sim, runnerId: string, opts: Parameters<typeof helloMessage>[1] = {}) {
  sim.send({ type: 'host.runner_enrolled', runnerId });
  return sim.send(helloMessage(runnerId, opts));
}

function create(sim: Sim, runId: string, labels?: string[]) {
  sim.send({ type: 'api.create_run', runId, ...(labels ? { labels } : {}) });
  return sim.run(runId);
}

const us = { labels: ['region:us'], exclusive: ['region:us'] };

describe('exclusive runner labels', () => {
  it('offers a run carrying region:us to a runner with exclusive region:us', () => {
    const sim = new Sim();
    join(sim, 'a', us);
    expect(create(sim, 'r1', ['region:us'])).toMatchObject({ status: 'LEASED', runnerId: 'a' });
  });

  it('does not offer an unlabelled run to a runner with exclusive region:us', () => {
    const sim = new Sim();
    join(sim, 'a', us);
    expect(create(sim, 'r1')).toMatchObject({ status: 'QUEUED', runnerId: null });
  });

  it('offers an unlabelled run to a runner without exclusive labels', () => {
    const sim = new Sim();
    join(sim, 'a', us);
    join(sim, 'b', { labels: ['region:us'] });
    expect(create(sim, 'r1')).toMatchObject({ status: 'LEASED', runnerId: 'b' });
  });

  it('rejects a hello whose exclusiveLabels are not all in labels', () => {
    const sim = new Sim();
    sim.send({ type: 'host.runner_enrolled', runnerId: 'a' });
    const before = sim.state;
    const result = sim.send(
      helloMessage('a', { labels: ['region:us'], exclusive: ['region:us', 'gpu'] })
    );
    expect(result.rejection?.code).toBe('invalid_message');
    expect(result.state).toBe(before);
    expect(result.effects).toEqual([]);
  });

  it('a stored runner record without exclusiveLabels still dispatches', () => {
    const sim = new Sim();
    join(sim, 'a', { slots: 2 });
    join(sim, 'b', { slots: 4 });
    sim.state = structuredClone(sim.state);
    delete sim.state.runners['a'].exclusiveLabels;
    delete sim.state.runners['b'].exclusiveLabels;
    // Two candidates, so the ordering reads both records: most free first.
    expect(create(sim, 'r1')).toMatchObject({ status: 'LEASED', runnerId: 'b' });
  });

  it('packs runs onto the busiest exclusive runner first', () => {
    const sim = new Sim();
    join(sim, 'b', { ...us, slots: 4 });
    // b takes two runs, leaving 2 free slots against a's 4.
    create(sim, 'r1', ['region:us']);
    create(sim, 'r2', ['region:us']);
    join(sim, 'a', { ...us, slots: 4 });
    expect(create(sim, 'r3', ['region:us']).runnerId).toBe('b');
    expect(create(sim, 'r4', ['region:us']).runnerId).toBe('b');
    // b is full now.
    expect(create(sim, 'r5', ['region:us']).runnerId).toBe('a');
  });

  it('breaks a tie between equally free exclusive runners by ID', () => {
    const sim = new Sim();
    join(sim, 'b', us);
    join(sim, 'a', us);
    expect(create(sim, 'r1', ['region:us']).runnerId).toBe('a');
  });

  it('takes a hello without exclusiveLabels as none, clearing an earlier value', () => {
    const sim = new Sim();
    join(sim, 'a', us);
    expect(sim.state.runners['a'].exclusiveLabels).toEqual(['region:us']);
    expect(create(sim, 'r1').status).toBe('QUEUED');
    sim.send({ type: 'runner.disconnected', runnerId: 'a', connectionId: 'a-c1' });
    sim.send({ ...helloMessage('a', { labels: ['region:us'] }), connectionId: 'a-c2' });
    expect(sim.state.runners['a'].exclusiveLabels).toEqual([]);
    expect(sim.run('r1')).toMatchObject({ status: 'LEASED', runnerId: 'a' });
  });

  it('starts a newly enrolled runner with no exclusive labels', () => {
    const sim = new Sim();
    sim.send({ type: 'host.runner_enrolled', runnerId: 'a' });
    expect(sim.state.runners['a'].exclusiveLabels).toEqual([]);
  });

  it('does not offer a run that also needs a label the runner lacks', () => {
    const sim = new Sim();
    join(sim, 'a', us);
    expect(create(sim, 'r1', ['region:us', 'gpu']).status).toBe('QUEUED');
  });

  it('requires a run to carry every exclusive label of the runner', () => {
    const sim = new Sim();
    const both = ['region:us', 'gpu'];
    join(sim, 'a', { labels: both, exclusive: both });
    expect(create(sim, 'r1', ['region:us']).status).toBe('QUEUED');
    expect(create(sim, 'r2', ['gpu']).status).toBe('QUEUED');
    expect(create(sim, 'r3', ['gpu', 'region:us'])).toMatchObject({
      status: 'LEASED',
      runnerId: 'a',
    });
  });

  it('treats an empty exclusiveLabels like an absent one, ordering included', () => {
    const play = (exclusive: string[] | undefined) => {
      const sim = new Sim();
      join(sim, 'a', { slots: 2, ...(exclusive ? { exclusive } : {}) });
      join(sim, 'b', { slots: 4, ...(exclusive ? { exclusive } : {}) });
      const chosen = ['r1', 'r2', 'r3', 'r4'].map((id) => create(sim, id).runnerId);
      return { chosen, effects: sim.effects };
    };
    const absent = play(undefined);
    // Most free first, ties by ID.
    expect(absent.chosen).toEqual(['b', 'b', 'a', 'b']);
    expect(play([])).toEqual(absent);
  });

  // Reserved runners come first for the runs they are reserved for, packed;
  // then general runners, most free first. The join order must not matter.
  it.each([
    ['x', 'y', 'p', 'q'],
    ['q', 'p', 'y', 'x'],
    ['p', 'x', 'q', 'y'],
  ])('orders a mixed fleet consistently (%s, %s, %s, %s)', (...order) => {
    const fleet: Record<string, Parameters<typeof helloMessage>[1]> = {
      p: { labels: ['region:us'], slots: 1 },
      q: { labels: ['region:us'], slots: 3 },
      x: { ...us, slots: 3 },
      y: { ...us, slots: 2 },
    };
    const sim = new Sim();
    for (const id of order) join(sim, id, fleet[id]);
    const runs = Array.from({ length: 9 }, (_, i) => `r${i}`);
    for (const id of runs) create(sim, id, ['region:us']);
    expect(runs.map((id) => sim.run(id).runnerId)).toEqual([
      'y',
      'y',
      'x',
      'x',
      'x',
      'q',
      'q',
      'p',
      'q',
    ]);
  });
});

describe('exclusiveLabels validation', () => {
  it.each([
    ['not an array', 'region:us'],
    ['null', null],
    ['a non-string entry', [1]],
    ['an empty string', ['']],
    ['an over-long entry', ['x'.repeat(MAX_ID_LENGTH + 1)]],
    ['too many entries', Array.from({ length: MAX_LIST_LENGTH + 1 }, () => 'a')],
  ])('rejects %s', (_name, bad) => {
    const sim = new Sim();
    sim.send({ type: 'host.runner_enrolled', runnerId: 'a' });
    const before = sim.state;
    const result = sim.send({
      ...helloMessage('a', { labels: ['a', 'region:us'] }),
      exclusiveLabels: bad as string[],
    });
    expect(result.rejection?.code).toBe('invalid_message');
    expect(result.rejection?.message).toContain('exclusiveLabels');
    expect(result.state).toBe(before);
  });
});

describe('a hello that changes labels on the same connection (I1)', () => {
  const rehello = (sim: Sim, opts: Parameters<typeof helloMessage>[1]) =>
    sim.send(helloMessage('a', opts));

  it('withdraws a LEASED offer the new exclusiveLabels no longer fit', () => {
    const sim = new Sim();
    join(sim, 'a', { labels: ['region:us'] });
    expect(create(sim, 'r1')).toMatchObject({ status: 'LEASED', runnerId: 'a' });
    rehello(sim, us);
    expect(sim.run('r1')).toMatchObject({ status: 'QUEUED', runnerId: null });
    expect(sim.run('r1').declinedBy).toEqual([]);
  });

  it('withdraws a LEASED offer whose label the runner dropped', () => {
    const sim = new Sim();
    join(sim, 'a', { labels: ['region:us', 'gpu'] });
    expect(create(sim, 'r1', ['gpu'])).toMatchObject({ status: 'LEASED', runnerId: 'a' });
    rehello(sim, { labels: ['region:us'] });
    expect(sim.run('r1')).toMatchObject({ status: 'QUEUED', runnerId: null });
  });

  it('keeps an offer that still fits, and a RUNNING lease', () => {
    const sim = new Sim();
    join(sim, 'a', { labels: ['region:us'] });
    const epoch = sim.startRun('r1', 'a');
    create(sim, 'r2', ['region:us']);
    sim.send({ ...helloMessage('a', us), leases: [{ runId: 'r1', epoch }] });
    expect(sim.run('r2')).toMatchObject({ status: 'LEASED', runnerId: 'a' });
    expect(sim.run('r1')).toMatchObject({ status: 'RUNNING', runnerId: 'a' });
  });
});
