import { describe, expect, it } from 'vitest';
import { LEASE_TTL_MS, getRun, parseServerMessage, validateMessage } from '../src/index.js';
import { Sim } from './sim.js';

type Kind = 'metamorph' | 'reboot';
const KINDS: Kind[] = ['metamorph', 'reboot'];
const request = (sim: Sim, kind: Kind, runId = 'run1') =>
  sim.send({ type: kind === 'metamorph' ? 'api.metamorph' : 'api.reboot', runId });
const answer = (
  sim: Sim,
  kind: Kind,
  o: { runId?: string; epoch: number; n: number; runner?: string; conn?: string }
) =>
  sim.send({
    type: kind === 'metamorph' ? 'runner.metamorphed' : 'runner.rebooted',
    runnerId: o.runner ?? 'r1',
    connectionId: o.conn ?? sim.conn(o.runner ?? 'r1'),
    runId: o.runId ?? 'run1',
    epoch: o.epoch,
    n: o.n,
  });

function running(extra: Parameters<Sim['startRun']>[2] = {}) {
  const sim = new Sim();
  sim.enroll('r1');
  const epoch = sim.startRun('run1', 'r1', extra);
  return { sim, epoch };
}

describe.each(KINDS)('api.%s', (kind) => {
  it('is accepted in RUNNING: sends the request at the current epoch with n = 1', () => {
    const { sim, epoch } = running();
    const mark = sim.mark();
    const r = request(sim, kind);
    expect(r.rejection).toBeUndefined();
    expect(sim.sent('r1', kind, mark)).toEqual([{ type: kind, runId: 'run1', epoch, n: 1 }]);
    expect(sim.run('run1').status).toBe('RUNNING');
    expect(sim.run('run1').epoch).toBe(epoch);
  });

  it('is an unknown_run for a run the machine does not hold', () => {
    const sim = new Sim();
    expect(request(sim, kind, 'nope').rejection?.code).toBe('unknown_run');
  });

  it('is illegal_transition in every status but RUNNING, and changes nothing', () => {
    const cases: Record<string, (sim: Sim) => void> = {
      QUEUED: (sim) => void sim.send({ type: 'api.create_run', runId: 'run1', labels: ['x'] }),
      LEASED: (sim) => void sim.send({ type: 'api.create_run', runId: 'run1' }),
      STARTING: (sim) => {
        sim.send({ type: 'api.create_run', runId: 'run1' });
        sim.accept('run1', 'r1', sim.run('run1').epoch);
      },
      ABORTING: (sim) => {
        const e = sim.startRun('run1', 'r1');
        void e;
        sim.send({ type: 'api.abort', runId: 'run1' });
      },
      TIMING_OUT: (sim) => {
        sim.startRun('run1', 'r1', { timeoutMs: 60_000 });
        sim.advance(60_000);
      },
      LOST: (sim) => {
        sim.startRun('run1', 'r1');
        sim.advance(LEASE_TTL_MS + 1);
      },
      SUCCEEDED: (sim) => {
        const e = sim.startRun('run1', 'r1');
        sim.report('run1', 'r1', e, 2, 'SUCCEEDED');
      },
      FAILED: (sim) => {
        const e = sim.startRun('run1', 'r1');
        sim.report('run1', 'r1', e, 2, 'FAILED');
      },
      ABORTED: (sim) => {
        sim.startRun('run1', 'r1');
        sim.send({ type: 'api.abort', runId: 'run1' });
        sim.report('run1', 'r1', sim.run('run1').epoch, 2, 'ABORTED');
      },
      TIMED_OUT: (sim) => {
        const e = sim.startRun('run1', 'r1', { timeoutMs: 60_000 });
        sim.advance(60_000);
        sim.report('run1', 'r1', e, 2, 'TIMED_OUT');
      },
    };
    for (const [status, setup] of Object.entries(cases)) {
      const sim = new Sim();
      sim.enroll('r1');
      setup(sim);
      expect(sim.run('run1').status, status).toBe(status);
      const before = sim.state;
      const mark = sim.mark();
      const r = request(sim, kind);
      expect(r.rejection?.code, status).toBe('illegal_transition');
      expect(r.rejection).toMatchObject({ runId: 'run1', from: status });
      expect(sim.state, status).toEqual(before);
      expect(sim.sent('r1', kind, mark), status).toHaveLength(0);
    }
  });

  it('refuses a second request while one is pending (the same kind or the other)', () => {
    const { sim } = running();
    expect(request(sim, kind).rejection).toBeUndefined();
    const before = sim.state;
    for (const other of KINDS) {
      expect(request(sim, other).rejection?.code).toBe('illegal_transition');
    }
    expect(sim.state).toEqual(before);
  });

  it('n goes up by exactly 1 per request, and the counter moves when the runner answers', () => {
    const { sim, epoch } = running();
    const field = kind === 'metamorph' ? 'transformCount' : 'restartCount';
    expect(sim.run('run1')[field]).toBeUndefined();
    for (let n = 1; n <= 3; n++) {
      const mark = sim.mark();
      expect(request(sim, kind).rejection).toBeUndefined();
      expect(sim.sent('r1', kind, mark)[0].n).toBe(n);
      expect(sim.run('run1')[field] ?? 0).toBe(n - 1);
      expect(answer(sim, kind, { epoch, n }).rejection).toBeUndefined();
      expect(sim.run('run1')[field]).toBe(n);
    }
  });

  it('keeps the other kind of counter apart', () => {
    const { sim, epoch } = running();
    request(sim, kind);
    answer(sim, kind, { epoch, n: 1 });
    const other = KINDS.find((k) => k !== kind);
    const mark = sim.mark();
    request(sim, other);
    expect(sim.sent('r1', other, mark)[0].n).toBe(1);
  });

  describe('the runner answer', () => {
    it('with a stale or too-high n is stale_transform and changes nothing', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      answer(sim, kind, { epoch, n: 1 });
      request(sim, kind);
      const before = sim.state;
      const mark = sim.mark();
      for (const n of [3, 7]) {
        const r = answer(sim, kind, { epoch, n });
        expect(r.rejection?.code).toBe('stale_transform');
      }
      expect(sim.state).toEqual(before);
      expect(sim.of('run_restarted', mark)).toHaveLength(0);
      // Two answered, then an old n.
      answer(sim, kind, { epoch, n: 2 });
      expect(answer(sim, kind, { epoch, n: 2 }).duplicate).toBe(true);
      expect(answer(sim, kind, { epoch, n: 1 }).rejection?.code).toBe('stale_transform');
    });

    it('with nothing pending and no request ever made is stale_transform', () => {
      const { sim, epoch } = running();
      expect(answer(sim, kind, { epoch, n: 1 }).rejection?.code).toBe('stale_transform');
    });

    it('answering a request of the other kind is stale_transform', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      const other = KINDS.find((k) => k !== kind);
      expect(answer(sim, other, { epoch, n: 1 }).rejection?.code).toBe('stale_transform');
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 1 });
    });

    it('with the wrong epoch is stale_epoch (and the runner is told to kill)', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      const mark = sim.mark();
      const r = answer(sim, kind, { epoch: epoch + 1, n: 1 });
      expect(r.rejection?.code).toBe('stale_epoch');
      expect(sim.sent('r1', 'lease_revoked', mark)).toHaveLength(1);
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 1 });
    });

    it('from a runner that does not hold the run is not_lease_holder', () => {
      const { sim, epoch } = running();
      sim.enroll('r2');
      request(sim, kind);
      const r = answer(sim, kind, { epoch, n: 1, runner: 'r2' });
      expect(r.rejection?.code).toBe('not_lease_holder');
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 1 });
    });

    it('on a replaced connection is stale_connection', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      const r = answer(sim, kind, { epoch, n: 1, conn: 'old-conn' });
      expect(r.rejection?.code).toBe('stale_connection');
    });

    it('for an unknown run is unknown_run, and for a finished one run_terminal', () => {
      const { sim, epoch } = running();
      expect(answer(sim, kind, { runId: 'nope', epoch, n: 1 }).rejection?.code).toBe('unknown_run');
      request(sim, kind);
      sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');
      expect(answer(sim, kind, { epoch, n: 1 }).rejection?.code).toBe('run_terminal');
      expect(sim.run('run1').pendingTransform).toBeUndefined();
    });

    it('a duplicate answer is idempotent: no change, no second run_restarted', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      answer(sim, kind, { epoch, n: 1 });
      const before = sim.state;
      const mark = sim.mark();
      const r = answer(sim, kind, { epoch, n: 1 });
      expect(r.duplicate).toBe(true);
      expect(r.rejection).toBeUndefined();
      expect(sim.state).toEqual(before);
      expect(sim.of('run_restarted', mark)).toHaveLength(0);
    });

    it('arriving after an abort began is ignored (abort wins)', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      sim.send({ type: 'api.abort', runId: 'run1' });
      const r = answer(sim, kind, { epoch, n: 1 });
      expect(r.rejection).toBeUndefined();
      expect(r.duplicate).toBe(true);
      expect(sim.run('run1').status).toBe('ABORTING');
      expect(sim.run('run1')[kind === 'metamorph' ? 'transformCount' : 'restartCount']).toBe(
        undefined
      );
    });
  });

  it('an abort during a pending request wins: ABORTING, then ABORTED', () => {
    const { sim, epoch } = running();
    request(sim, kind);
    const mark = sim.mark();
    sim.send({ type: 'api.abort', runId: 'run1' });
    expect(sim.run('run1').status).toBe('ABORTING');
    expect(sim.sent('r1', 'abort', mark)).toHaveLength(1);
    sim.report('run1', 'r1', epoch, 2, 'ABORTED');
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(sim.run('run1').pendingTransform).toBeUndefined();
  });

  it('a runner that cannot comply reports FAILED as usual, which clears the request', () => {
    const { sim, epoch } = running();
    request(sim, kind);
    sim.report('run1', 'r1', epoch, 2, 'FAILED');
    expect(sim.run('run1').status).toBe('FAILED');
    expect(sim.run('run1').pendingTransform).toBeUndefined();
  });

  it('does not move the run timeout, which still fires on schedule', () => {
    const { sim, epoch } = running({ timeoutMs: 60_000 });
    const timeoutAt = sim.run('run1').timeoutAt;
    sim.advance(30_000);
    sim.metrics('r1', [{ runId: 'run1', epoch }]);
    request(sim, kind);
    answer(sim, kind, { epoch, n: 1 });
    expect(sim.run('run1').timeoutAt).toBe(timeoutAt);
    const timers = [...sim.timers.values()].map((t) => t.timer.kind);
    expect(timers.filter((k) => k === 'run_timeout')).toHaveLength(1);
    sim.advance(timeoutAt - sim.now);
    expect(sim.run('run1').status).toBe('TIMING_OUT');
    expect(sim.sent('r1', 'abort').at(-1)).toMatchObject({ reason: 'timeout' });
  });

  it('adds no timer', () => {
    const { sim } = running();
    const mark = sim.mark();
    request(sim, kind);
    expect(sim.of('schedule_timer', mark)).toHaveLength(0);
    expect(sim.of('cancel_timer', mark)).toHaveLength(0);
  });

  it('a lease that lapses during a pending request follows the normal LOST path', () => {
    const { sim, epoch } = running();
    request(sim, kind);
    sim.advance(LEASE_TTL_MS + 1);
    expect(sim.run('run1').status).toBe('LOST');
    // A request is not allowed in LOST.
    expect(request(sim, kind).rejection?.code).toBe('illegal_transition');
    sim.advance(16 * 60_000);
    expect(sim.run('run1').status).toBe('FAILED');
    expect(sim.run('run1').pendingTransform).toBeUndefined();
    void epoch;
  });

  it('a reconnect that recovers the lease asks again; the answer then completes', () => {
    const { sim, epoch } = running();
    request(sim, kind);
    sim.advance(LEASE_TTL_MS + 1);
    expect(sim.run('run1').status).toBe('LOST');
    const mark = sim.mark();
    sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
    expect(sim.run('run1').status).toBe('RUNNING');
    expect(sim.sent('r1', kind, mark)).toEqual([{ type: kind, runId: 'run1', epoch, n: 1 }]);
    expect(answer(sim, kind, { epoch, n: 1, conn: 'r1-c2' }).rejection).toBeUndefined();
    expect(sim.run('run1').pendingTransform).toBeUndefined();
  });

  it('a metrics message does not repeat the request', () => {
    const { sim, epoch } = running();
    request(sim, kind);
    const mark = sim.mark();
    sim.metrics('r1', [{ runId: 'run1', epoch }]);
    expect(sim.sent('r1', kind, mark)).toHaveLength(0);
  });
});

describe('run_restarted', () => {
  it('is emitted once per completed reboot, with the new count', () => {
    const { sim, epoch } = running();
    const mark = sim.mark();
    for (let n = 1; n <= 2; n++) {
      request(sim, 'reboot');
      expect(sim.of('run_restarted', mark)).toHaveLength(n - 1);
      answer(sim, 'reboot', { epoch, n });
      answer(sim, 'reboot', { epoch, n }); // duplicate
      expect(sim.of('run_restarted', mark)).toHaveLength(n);
    }
    expect(sim.of('run_restarted', mark)).toEqual([
      { type: 'run_restarted', runId: 'run1', restartCount: 1 },
      { type: 'run_restarted', runId: 'run1', restartCount: 2 },
    ]);
  });

  it('is not emitted for a metamorph', () => {
    const { sim, epoch } = running();
    request(sim, 'metamorph');
    answer(sim, 'metamorph', { epoch, n: 1 });
    expect(sim.of('run_restarted')).toHaveLength(0);
  });

  it('a metamorph or reboot changes neither epoch, lease nor status', () => {
    const { sim, epoch } = running();
    const lease = sim.run('run1').lease;
    request(sim, 'reboot');
    answer(sim, 'reboot', { epoch, n: 1 });
    request(sim, 'metamorph');
    answer(sim, 'metamorph', { epoch, n: 1 });
    expect(sim.run('run1')).toMatchObject({ epoch, status: 'RUNNING', lease });
  });
});

describe('records stored before metamorph existed', () => {
  it('have no counters and still behave as before', () => {
    const { sim, epoch } = running();
    const run = sim.run('run1');
    expect('transformCount' in run).toBe(false);
    expect('restartCount' in run).toBe(false);
    expect('pendingTransform' in run).toBe(false);
    request(sim, 'metamorph');
    expect(sim.sent('r1', 'metamorph').at(-1).n).toBe(1);
    answer(sim, 'metamorph', { epoch, n: 1 });
    expect(getRun(sim.state, 'run1').transformCount).toBe(1);
    sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');
    expect(sim.run('run1').status).toBe('SUCCEEDED');
  });

  it('a counter stored as 4 gives n = 5', () => {
    const { sim } = running();
    const run = sim.run('run1') as { restartCount?: number };
    run.restartCount = 4;
    const mark = sim.mark();
    request(sim, 'reboot');
    expect(sim.sent('r1', 'reboot', mark)[0].n).toBe(5);
  });
});

describe('a resurrected run keeps its counts', () => {
  it('and starts with nothing pending', () => {
    const { sim, epoch } = running();
    request(sim, 'reboot');
    answer(sim, 'reboot', { epoch, n: 1 });
    request(sim, 'metamorph');
    sim.report('run1', 'r1', epoch, 2, 'FAILED');
    sim.send({ type: 'api.resurrect_run', runId: 'run1' });
    const run = sim.run('run1');
    expect(run.restartCount).toBe(1);
    expect(run.pendingTransform).toBeUndefined();
  });
});

describe('message shapes', () => {
  it('validateMessage accepts the four new messages and rejects bad fields', () => {
    const conn = { runnerId: 'r1', connectionId: 'c1' };
    expect(validateMessage({ type: 'api.metamorph', runId: 'a' })).toBeNull();
    expect(validateMessage({ type: 'api.reboot', runId: 'a' })).toBeNull();
    expect(
      validateMessage({ type: 'runner.metamorphed', ...conn, runId: 'a', epoch: 1, n: 1 })
    ).toBeNull();
    expect(
      validateMessage({ type: 'runner.rebooted', ...conn, runId: 'a', epoch: 1, n: 1 })
    ).toBeNull();
    for (const type of ['api.metamorph', 'api.reboot']) {
      expect(validateMessage({ type })).toMatch(/runId/);
      expect(validateMessage({ type, runId: '' })).toMatch(/runId/);
    }
    for (const type of ['runner.metamorphed', 'runner.rebooted']) {
      const ok = { type, ...conn, runId: 'a', epoch: 1, n: 1 };
      for (const bad of [{ n: 0 }, { n: 1.5 }, { n: '1' }, { n: undefined }, { epoch: -1 }]) {
        expect(validateMessage({ ...ok, ...bad }), JSON.stringify(bad)).not.toBeNull();
      }
      expect(validateMessage({ ...ok, runnerId: undefined })).toMatch(/runnerId/);
      expect(validateMessage({ ...ok, connectionId: undefined })).toMatch(/connectionId/);
      expect(validateMessage({ ...ok, runId: undefined })).toMatch(/runId/);
    }
  });
});

describe('parseServerMessage', () => {
  const env = { v: 1, epk: 'AAAA', iv: 'BBBB', ct: 'CCCC' };
  it('round-trips both server messages, with and without a job spec', () => {
    const reboot = { type: 'reboot', runId: 'run1', epoch: 3, n: 2 };
    expect(parseServerMessage(reboot)).toEqual({ ok: true, message: reboot });
    const meta = { type: 'metamorph', runId: 'run1', epoch: 3, n: 1 };
    expect(parseServerMessage({ ...meta, jobSpec: env })).toEqual({
      ok: true,
      message: { ...meta, jobSpec: env },
    });
  });

  it('strips unknown fields, and a reboot never carries a job spec', () => {
    const reboot = { type: 'reboot', runId: 'run1', epoch: 3, n: 2 };
    const r = parseServerMessage({ ...reboot, jobSpec: env, extra: 1 });
    expect(r).toEqual({ ok: true, message: reboot });
  });

  it('rejects missing or bad fields and a malformed job spec', () => {
    for (const type of ['metamorph', 'reboot']) {
      const ok = {
        type,
        runId: 'run1',
        epoch: 3,
        n: 1,
        ...(type === 'metamorph' ? { jobSpec: env } : {}),
      };
      for (const field of ['runId', 'epoch', 'n']) {
        expect(parseServerMessage({ ...ok, [field]: undefined }).ok, `${type} ${field}`).toBe(
          false
        );
      }
      expect(parseServerMessage({ ...ok, n: 0 }).ok).toBe(false);
      expect(parseServerMessage({ ...ok, epoch: 0 }).ok).toBe(false);
      expect(parseServerMessage({ ...ok, runId: '' }).ok).toBe(false);
    }
    const meta = { type: 'metamorph', runId: 'run1', epoch: 3, n: 1 };
    expect(parseServerMessage(meta).ok).toBe(false); // a metamorph without its spec is refused
    expect(parseServerMessage({ ...meta, jobSpec: { ...env, v: 2 } }).ok).toBe(false);
    expect(parseServerMessage({ ...meta, jobSpec: 'x' }).ok).toBe(false);
  });
});

describe('fix round 1', () => {
  const caps = (c: Record<string, unknown>) => ({ capabilities: c });

  describe.each(KINDS)('%s answered during LOST', (kind) => {
    it('recovers first, then completes: counter bumped, one run_restarted, a new request accepted', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      sim.advance(LEASE_TTL_MS + 1);
      expect(sim.run('run1').status).toBe('LOST');
      const mark = sim.mark();
      const r = answer(sim, kind, { epoch, n: 1 });
      expect(r.rejection).toBeUndefined();
      expect(sim.run('run1').status).toBe('RUNNING');
      const run = sim.run('run1');
      expect(run.pendingTransform).toBeUndefined();
      expect(kind === 'metamorph' ? run.transformCount : run.restartCount).toBe(1);
      expect(sim.of('run_restarted', mark)).toHaveLength(kind === 'reboot' ? 1 : 0);
      sim.metrics('r1', [{ runId: 'run1', epoch }]);
      expect(sim.of('run_restarted', mark)).toHaveLength(kind === 'reboot' ? 1 : 0);
      expect(sim.sent('r1', kind, mark)).toHaveLength(0);
      expect(request(sim, kind).rejection).toBeUndefined();
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 2 });
    });

    it('an unrecoverable LOST run is aborted, not completed', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      sim.advance(LEASE_TTL_MS + 1);
      sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
      const r = answer(sim, kind, { epoch, n: 1 });
      expect(r.rejection?.code).toBe('run_terminal');
      expect(sim.run('run1').status).toBe('ABORTED');
      expect(sim.run('run1').restartCount ?? 0).toBe(0);
    });
  });

  describe.each(KINDS)('%s: re-send and late answers', (kind) => {
    it('a reconnect while RUNNING (lease not lost) sends the same request again', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      const mark = sim.mark();
      sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
      expect(sim.run('run1').status).toBe('RUNNING');
      expect(sim.sent('r1', kind, mark)).toEqual([{ type: kind, runId: 'run1', epoch, n: 1 }]);
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 1 });
    });

    it('an answer after the timeout fired is a duplicate; the counter is not bumped', () => {
      const { sim, epoch } = running({ timeoutMs: 60_000 });
      request(sim, kind);
      sim.advance(60_000);
      expect(sim.run('run1').status).toBe('TIMING_OUT');
      const mark = sim.mark();
      const r = answer(sim, kind, { epoch, n: 1 });
      expect(r.rejection).toBeUndefined();
      expect((r as { duplicate?: boolean }).duplicate).toBe(true);
      const run = sim.run('run1');
      expect(run.transformCount ?? 0).toBe(0);
      expect(run.restartCount ?? 0).toBe(0);
      expect(sim.of('run_restarted', mark)).toHaveLength(0);
    });
  });

  describe.each(KINDS)('%s capability gate', (kind) => {
    it('is not_supported when the runner did not advertise it, and nothing changes', () => {
      const sim = new Sim();
      sim.enroll('r1', caps({}));
      sim.startRun('run1', 'r1');
      const before = JSON.stringify(sim.state);
      const mark = sim.mark();
      const r = request(sim, kind);
      expect(r.rejection?.code).toBe('not_supported');
      expect(sim.run('run1').pendingTransform).toBeUndefined();
      expect(sim.sent('r1', kind, mark)).toHaveLength(0);
      expect(JSON.stringify(sim.state)).toBe(before);
    });

    it('only a literal true counts, and only for the matching capability', () => {
      // (A non-boolean value never reaches the machine: validateMessage refuses the hello, see below.)
      for (const c of [{ [kind]: false }, {}]) {
        const sim = new Sim();
        sim.enroll('r1', caps(c));
        sim.startRun('run1', 'r1');
        expect(request(sim, kind).rejection?.code).toBe('not_supported');
      }
      const other = kind === 'metamorph' ? 'reboot' : 'metamorph';
      const sim = new Sim();
      sim.enroll('r1', caps({ [other]: true }));
      sim.startRun('run1', 'r1');
      expect(request(sim, kind).rejection?.code).toBe('not_supported');
      expect(request(sim, other).rejection).toBeUndefined();
    });

    it('is accepted when advertised', () => {
      const sim = new Sim();
      sim.enroll('r1', caps({ [kind]: true }));
      sim.startRun('run1', 'r1');
      expect(request(sim, kind).rejection).toBeUndefined();
    });

    it('a status other than RUNNING is still illegal_transition first', () => {
      const sim = new Sim();
      sim.enroll('r1', caps({}));
      sim.send({ type: 'api.create_run', runId: 'run1' });
      expect(request(sim, kind).rejection?.code).toBe('illegal_transition');
    });

    it('a reconnect without the capability clears the pending request; the run continues', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      const mark = sim.mark();
      const r = sim.hello('r1', {
        conn: 'r1-c2',
        leases: [{ runId: 'run1', epoch }],
        capabilities: {},
      });
      expect(r.rejection).toBeUndefined();
      expect(sim.run('run1').status).toBe('RUNNING');
      expect(sim.run('run1').pendingTransform).toBeUndefined();
      expect(sim.sent('r1', kind, mark)).toHaveLength(0);
      expect(sim.of('run_restarted', mark)).toHaveLength(0);
      // A late answer for the dropped request is a stale one, and a new request is refused.
      expect(answer(sim, kind, { epoch, n: 1, conn: 'r1-c2' }).rejection?.code).toBe(
        'stale_transform'
      );
      expect(request(sim, kind).rejection?.code).toBe('not_supported');
    });

    it('a reconnect that keeps the capability keeps the request', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 1 });
    });
  });

  it('validateMessage checks the capability values as booleans', () => {
    const hello = {
      type: 'runner.hello',
      runnerId: 'r1',
      connectionId: 'c1',
      instanceId: 'i1',
      capacity: { slots: 1, memoryMb: 1 },
      labels: [],
      leases: [],
    };
    expect(
      validateMessage({ ...hello, capabilities: { metamorph: true, reboot: false } })
    ).toBeNull();
    expect(validateMessage({ ...hello, capabilities: { metamorph: 'yes' } })).not.toBeNull();
    expect(validateMessage({ ...hello, capabilities: { reboot: 1 } })).not.toBeNull();
  });

  it('the AAD builders are exported and agree with the documented format', async () => {
    const { metamorphAad, offerAad } = await import('../src/index.js');
    expect(offerAad('run1', 3)).toBe('run1\n3');
    expect(metamorphAad('run1', 3, 2)).toBe('run1\n3\nmetamorph:2');
  });
});

describe('fix round 2: an issued n is never reused', () => {
  describe.each(KINDS)('%s', (kind) => {
    it('clear then re-request gets n + 1; the cleared n answers stale_transform', () => {
      const { sim, epoch } = running();
      expect(request(sim, kind).rejection).toBeUndefined();
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 1 });
      sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }], capabilities: {} });
      expect(sim.run('run1').pendingTransform).toBeUndefined();
      expect(sim.run('run1').transformCount ?? 0).toBe(0);
      expect(sim.run('run1').restartCount ?? 0).toBe(0);
      sim.hello('r1', { conn: 'r1-c3', leases: [{ runId: 'run1', epoch }] });
      const mark = sim.mark();
      expect(request(sim, kind).rejection).toBeUndefined();
      expect(sim.sent('r1', kind, mark)).toEqual([{ type: kind, runId: 'run1', epoch, n: 2 }]);
      // The cleared request's late answer is not the pending one.
      expect(answer(sim, kind, { epoch, n: 1 }).rejection?.code).toBe('stale_transform');
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 2 });
      // The new one completes, bumping the completed count by one only.
      expect(answer(sim, kind, { epoch, n: 2 }).rejection).toBeUndefined();
      const run = sim.run('run1');
      expect(kind === 'metamorph' ? run.transformCount : run.restartCount).toBe(1);
      expect(run.pendingTransform).toBeUndefined();
      expect(request(sim, kind).rejection).toBeUndefined();
      expect(sim.run('run1').pendingTransform).toEqual({ kind, n: 3 });
    });
  });
});

describe('fix round 3: duplicate check after a numbering gap', () => {
  describe.each(KINDS)('%s', (kind) => {
    const done = (sim: Sim) => {
      const run = sim.run('run1');
      return kind === 'metamorph' ? run.transformCount : run.restartCount;
    };
    function gap() {
      const { sim, epoch } = running();
      expect(request(sim, kind).rejection).toBeUndefined();
      sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }], capabilities: {} });
      sim.hello('r1', { conn: 'r1-c3', leases: [{ runId: 'run1', epoch }] });
      expect(request(sim, kind).rejection).toBeUndefined();
      expect(answer(sim, kind, { epoch, n: 2 }).rejection).toBeUndefined();
      expect(done(sim)).toBe(1);
      return { sim, epoch };
    }

    it('a repeat of the last completed n (2, count 1) is a duplicate and changes nothing', () => {
      const { sim, epoch } = gap();
      const before = JSON.stringify(sim.run('run1'));
      const r = answer(sim, kind, { epoch, n: 2 });
      expect(r.rejection).toBeUndefined();
      expect(r.duplicate).toBe(true);
      expect(JSON.stringify(sim.run('run1'))).toBe(before);
    });

    it('a late answer for the cleared n = 1 is stale_transform', () => {
      const { sim, epoch } = gap();
      const before = JSON.stringify(sim.run('run1'));
      const r = answer(sim, kind, { epoch, n: 1 });
      expect(r.rejection?.code).toBe('stale_transform');
      expect(JSON.stringify(sim.run('run1'))).toBe(before);
    });

    it('without a gap a repeat is still a duplicate and any other n is stale', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      answer(sim, kind, { epoch, n: 1 });
      expect(answer(sim, kind, { epoch, n: 1 }).duplicate).toBe(true);
      expect(answer(sim, kind, { epoch, n: 2 }).rejection?.code).toBe('stale_transform');
    });

    it('a record without the done field falls back to the completed count', () => {
      const { sim, epoch } = running();
      request(sim, kind);
      answer(sim, kind, { epoch, n: 1 });
      const run = sim.run('run1') as Record<string, unknown>;
      expect(run[kind === 'metamorph' ? 'lastMetamorphDone' : 'lastRebootDone']).toBe(1);
    });

    it('a new epoch forgets the done number (resurrect)', () => {
      const { sim } = gap();
      const run = sim.run('run1') as Record<string, unknown>;
      expect(run[kind === 'metamorph' ? 'lastMetamorphDone' : 'lastRebootDone']).toBe(2);
    });

    it('fuzz: after random clear/complete cycles a repeat of the last completed answer is a duplicate', () => {
      let seed = 12345;
      const rnd = () => (seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff;
      for (let i = 0; i < 40; i++) {
        const { sim, epoch } = running();
        let lastN = 0;
        let conn = 1;
        const cycles = 1 + Math.floor(rnd() * 6);
        for (let c = 0; c < cycles; c++) {
          request(sim, kind);
          const n = sim.run('run1').pendingTransform.n;
          if (rnd() < 0.5) {
            conn += 2;
            sim.hello('r1', {
              conn: `r1-c${conn - 1}`,
              leases: [{ runId: 'run1', epoch }],
              capabilities: {},
            });
            sim.hello('r1', { conn: `r1-c${conn}`, leases: [{ runId: 'run1', epoch }] });
          } else {
            expect(answer(sim, kind, { epoch, n }).rejection).toBeUndefined();
            lastN = n;
          }
        }
        if (lastN === 0) continue;
        const before = JSON.stringify(sim.run('run1'));
        const r = answer(sim, kind, { epoch, n: lastN });
        expect(r.duplicate).toBe(true);
        expect(JSON.stringify(sim.run('run1'))).toBe(before);
      }
    });
  });
});

describe.each(KINDS)(
  'fix round 2: %s answered in LOST after the timeout fell inside the grace',
  (kind) => {
    it('recovers into TIMING_OUT and does not count the answer', () => {
      const { sim, epoch } = running({ timeoutMs: 300_000 });
      request(sim, kind);
      sim.advance(LEASE_TTL_MS + 1);
      expect(sim.run('run1').status).toBe('LOST');
      sim.advance(130_000);
      expect(sim.run('run1').status).toBe('LOST');
      const mark = sim.mark();
      const r = answer(sim, kind, { epoch, n: 1 });
      expect(r.rejection).toBeUndefined();
      const run = sim.run('run1');
      expect(run.status).toBe('TIMING_OUT');
      expect(run.pendingTransform).toBeUndefined();
      expect(run.restartCount ?? 0).toBe(0);
      expect(run.transformCount ?? 0).toBe(0);
      expect(run.lastRebootDone).toBeUndefined();
      expect(run.lastMetamorphDone).toBeUndefined();
      expect(sim.of('run_restarted', mark)).toHaveLength(0);
      // a repeat of the same answer stays harmless
      expect(answer(sim, kind, { epoch, n: 1 }).rejection?.code).toBe('stale_transform');
    });
  }
);
