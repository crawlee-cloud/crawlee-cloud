// Regression tests for the PR #177 review findings.
import { describe, expect, it } from 'vitest';
import { Sim } from './sim.js';

describe('a stop sent while the runner is disconnected', () => {
  for (const kind of ['abort', 'timeout'] as const) {
    it(`${kind}: is sent again on hello, and the run ends`, () => {
      const s = new Sim();
      s.enroll('r1');
      const e = s.startRun('x', 'r1', kind === 'timeout' ? { timeoutMs: 60_000 } : {});
      s.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: s.conn('r1') });
      if (kind === 'abort') s.send({ type: 'api.abort', runId: 'x' });
      else s.advance(61_000);
      expect(s.run('x').status).toBe(kind === 'abort' ? 'ABORTING' : 'TIMING_OUT');
      const m = s.mark();
      s.hello('r1', { conn: 'c2', leases: [{ runId: 'x', epoch: e }] });
      expect(s.sent('r1', 'abort', m)).toEqual([
        { type: 'abort', runId: 'x', epoch: e, reason: kind === 'abort' ? 'user' : 'timeout' },
      ]);
      // Metrics on the live socket don't repeat it.
      const m2 = s.mark();
      s.metrics('r1', [{ runId: 'x', epoch: e }]);
      expect(s.sent('r1', 'abort', m2)).toHaveLength(0);
      s.report('x', 'r1', e, 2, 'FAILED');
      expect(s.run('x').status).toBe(kind === 'abort' ? 'ABORTED' : 'TIMED_OUT');
    });
  }
});

describe('abort and set_status are idempotent', () => {
  it('ABORTED twice on a queued run, then api.abort, are all accepted no-ops', () => {
    const s = new Sim();
    s.send({ type: 'api.create_run', runId: 'q' });
    expect(
      s.send({ type: 'api.set_status', runId: 'q', status: 'ABORTED' }).rejection
    ).toBeUndefined();
    const again = s.send({ type: 'api.set_status', runId: 'q', status: 'ABORTED' });
    expect(again.rejection).toBeUndefined();
    expect(again.effects).toEqual([]);
    expect(s.send({ type: 'api.abort', runId: 'q' }).rejection).toBeUndefined();
    expect(s.of('emit_webhook').filter((w) => w.eventType === 'ACTOR.RUN.ABORTED')).toHaveLength(1);
  });

  it('READY on a LEASED or STARTING run is a no-op (both read as READY)', () => {
    const s = new Sim();
    s.enroll('r1');
    s.send({ type: 'api.create_run', runId: 'l' });
    expect(s.run('l').status).toBe('LEASED');
    expect(
      s.send({ type: 'api.set_status', runId: 'l', status: 'READY' }).rejection
    ).toBeUndefined();
    s.accept('l', 'r1', s.run('l').epoch);
    expect(s.run('l').status).toBe('STARTING');
    expect(
      s.send({ type: 'api.set_status', runId: 'l', status: 'READY' }).rejection
    ).toBeUndefined();
    expect(s.run('l').status).toBe('STARTING');
  });

  it('a status the API shows differently is still illegal', () => {
    const s = new Sim();
    s.send({ type: 'api.create_run', runId: 'q' });
    expect(s.send({ type: 'api.set_status', runId: 'q', status: 'RUNNING' }).rejection?.code).toBe(
      'illegal_transition'
    );
    expect(s.send({ type: 'api.set_status', runId: 'q', status: 'nope' }).rejection?.code).toBe(
      'illegal_transition'
    );
  });
});

describe('retries', () => {
  it('a run that failed for an ordinary reason is not retried, and keeps its message', () => {
    const s = new Sim();
    s.enroll('r1');
    const e = s.startRun('x1', 'r1', { maxRetriesOnLost: 3 });
    s.send({
      type: 'runner.run_status',
      runnerId: 'r1',
      connectionId: s.conn('r1'),
      runId: 'x1',
      epoch: e,
      seq: 2,
      status: 'FAILED',
      statusMessage: 'Actor crashed: OOM',
    });
    const r = s.send({ type: 'api.create_run', runId: 'x2', retryOf: 'x1', attempt: 1 });
    expect(r.rejection?.code).toBe('invalid_retry');
    expect(s.run('x1').statusMessage).toBe('Actor crashed: OOM');
    expect(s.run('x1').retryPending).toBe(false);
  });

  it('a lost run is retried once, as the next attempt only', () => {
    const s = new Sim();
    s.enroll('r1');
    s.startRun('x1', 'r1', { maxRetriesOnLost: 1 });
    s.advance(s.state.config.leaseTtlMs + s.state.config.lostGraceMs);
    expect(s.run('x1')).toMatchObject({ status: 'FAILED', retryPending: true });
    expect(
      s.send({ type: 'api.create_run', runId: 'x2', retryOf: 'x1', attempt: 7 }).rejection?.code
    ).toBe('invalid_retry');
    expect(s.send({ type: 'api.create_run', runId: 'x2', retryOf: 'x1' }).rejection?.code).toBe(
      'invalid_retry'
    );
    expect(
      s.send({ type: 'api.create_run', runId: 'x2', retryOf: 'x1', attempt: 1 }).rejection
    ).toBeUndefined();
    expect(s.run('x1')).toMatchObject({ retryPending: false, retryRunId: 'x2' });
    expect(s.run('x1').statusMessage).toMatch(/^Run lost: runner r1 .*Retried as run x2\.$/);
  });
});
