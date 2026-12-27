// Regression tests for the PR #177 review findings.
import { describe, expect, it } from 'vitest';
import {
  checkJobSpec,
  createState,
  decideUpdate,
  parseServerMessage,
  step,
  validateMessage,
  getRun,
  listRuns,
  runShardKey,
  listQueued,
  MAX_NOW_MS,
  MAX_TIMER_MS,
} from '../src/index.js';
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

describe('deadline outcomes are dated when they fell due', () => {
  it('grace expiry processed 3 h late', () => {
    const s = new Sim();
    s.enroll('r1');
    s.startRun('g', 'r1');
    const leaseEnd = s.run('g').lease.expiresAt;
    const graceEnd = leaseEnd + s.state.config.lostGraceMs;
    s.timers.clear(); // host hibernated: no timers fire
    s.now = graceEnd + 3 * 3600_000;
    const m = s.mark();
    s.send({ type: 'api.create_run', runId: 'other' });
    const changes = s.of('run_status_changed', m).filter((c) => c.runId === 'g');
    expect(changes.map((c) => [c.to, c.at])).toEqual([
      ['LOST', leaseEnd],
      ['FAILED', graceEnd],
    ]);
    expect(s.run('g').finishedAt).toBe(graceEnd);
    expect(s.of('lease_ended', m)[0].at).toBe(leaseEnd);
  });

  it('ABORTING lease lapse processed late', () => {
    const s = new Sim();
    s.enroll('r1');
    s.startRun('a', 'r1');
    s.send({ type: 'api.abort', runId: 'a' });
    const leaseEnd = s.run('a').lease.expiresAt;
    s.timers.clear();
    s.now = leaseEnd + 3600_000;
    s.send({ type: 'api.create_run', runId: 'other' });
    expect(s.run('a')).toMatchObject({ status: 'ABORTED', finishedAt: leaseEnd });
  });

  it('run timeout and offer expiry processed late', () => {
    const s = new Sim();
    s.enroll('r1', { slots: 1 });
    s.startRun('t', 'r1', { timeoutMs: 60_000 });
    const due = s.run('t').timeoutAt;
    s.timers.clear();
    s.now = due + 30_000; // before the lease lapses
    const m = s.mark();
    s.send({ type: 'api.create_run', runId: 'other' });
    const c = s.of('run_status_changed', m).find((x) => x.runId === 't');
    expect([c.to, c.at]).toEqual(['TIMING_OUT', due]);

    const s2 = new Sim();
    s2.enroll('r1');
    s2.send({ type: 'api.create_run', runId: 'x' });
    const expires = s2.run('x').offerExpiresAt;
    s2.timers.clear();
    s2.now = expires + 5_000;
    const m2 = s2.mark();
    s2.send({ type: 'api.create_run', runId: 'other' });
    const q = s2.of('run_status_changed', m2).find((x) => x.runId === 'x' && x.to === 'QUEUED');
    expect(q.at).toBe(expires);
  });
});

describe('mark_unrecoverable before a container exists', () => {
  it('QUEUED: aborted at once, never offered', () => {
    const s = new Sim();
    s.send({ type: 'api.create_run', runId: 'q1' });
    expect(
      s.send({ type: 'host.mark_unrecoverable', runId: 'q1', reason: 'spending cap' }).rejection
    ).toBeUndefined();
    expect(s.run('q1')).toMatchObject({
      status: 'ABORTED',
      statusMessage: 'Run aborted: spending cap',
    });
    s.enroll('r1');
    expect(s.sent('r1', 'offer')).toHaveLength(0);
  });

  it('LEASED: the offer is withdrawn and the run aborted', () => {
    const s = new Sim();
    s.enroll('r1');
    s.send({ type: 'api.create_run', runId: 'l1' });
    const epoch = s.run('l1').epoch;
    const m = s.mark();
    s.send({ type: 'host.mark_unrecoverable', runId: 'l1', reason: 'spending cap' });
    expect(s.run('l1').status).toBe('ABORTED');
    expect(s.sent('r1', 'lease_revoked', m)).toEqual([
      { type: 'lease_revoked', runId: 'l1', epoch, reason: 'unrecoverable' },
    ]);
    expect(s.of('lease_ended', m)).toHaveLength(0); // never accepted, nothing to bill
    expect(s.accept('l1', 'r1', epoch).rejection?.code).toBe('run_terminal');
  });
});

describe('hello', () => {
  it('sends resume to an active runner whose resume was dropped', () => {
    const s = new Sim();
    s.enroll('r1');
    s.send({ type: 'api.drain', runnerId: 'r1' });
    s.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: s.conn('r1') });
    s.send({ type: 'api.resume', runnerId: 'r1' });
    const m = s.mark();
    s.hello('r1', { conn: 'c2' });
    expect(s.state.runners.r1.mode).toBe('active');
    expect(s.sent('r1', 'resume', m)).toHaveLength(1);
    expect(s.sent('r1', 'drain', m)).toHaveLength(0);
  });

  it('sends drain to a drained runner', () => {
    const s = new Sim();
    s.enroll('r1');
    s.send({ type: 'api.drain', runnerId: 'r1' });
    s.send({ type: 'runner.drained', runnerId: 'r1', connectionId: s.conn('r1') });
    expect(s.state.runners.r1.mode).toBe('drained');
    const m = s.mark();
    s.hello('r1', { conn: 'c2' });
    expect(s.sent('r1', 'drain', m)).toHaveLength(1);
  });

  it('withdraws offers sent on a replaced connection and re-offers at once', () => {
    const s = new Sim();
    s.enroll('r1', { conn: 'c1', slots: 4 });
    s.send({ type: 'api.create_run', runId: 'x' });
    expect(s.run('x')).toMatchObject({ status: 'LEASED', runnerId: 'r1', epoch: 1 });
    s.enroll('r2', { slots: 1 });
    const m = s.mark();
    s.hello('r1', { conn: 'c2', slots: 4 });
    // Withdrawn on the new socket, not counted as a decline, offered again.
    expect(s.of('send', m).filter((e) => e.message.type === 'lease_revoked')).toMatchObject([
      { runnerId: 'r1', connectionId: 'c2', message: { runId: 'x', epoch: 1, reason: 'replaced' } },
    ]);
    expect(s.run('x')).toMatchObject({
      status: 'LEASED',
      runnerId: 'r1',
      epoch: 2,
      declinedBy: [],
    });
    s.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'c1' });
    expect(s.accept('x', 'r1', 2).rejection).toBeUndefined();
  });
});

describe('observed pings', () => {
  const OFFLINE = 120_000;

  it('a duplicate offline wake-up without the ping keeps the extended deadline', () => {
    const s = new Sim();
    s.enroll('r1');
    const t0 = s.now;
    s.now = t0 + OFFLINE;
    s.send(
      { type: 'timer.fired', timer: { kind: 'offline', runnerId: 'r1' } },
      {
        lastPingAt: { r1: t0 + 90_000 },
      }
    );
    expect(s.state.runners.r1.offlineCheckAt).toBe(t0 + 90_000 + OFFLINE);
    const m = s.mark();
    s.send({ type: 'timer.fired', timer: { kind: 'offline', runnerId: 'r1' } });
    expect(s.state.runners.r1.offline).toBe(false);
    expect(s.of('alert', m)).toHaveLength(0);
  });

  it('an observed ping brings an offline runner back and makes it eligible', () => {
    const s = new Sim();
    s.enroll('r1');
    s.advance(OFFLINE);
    expect(s.state.runners.r1.offline).toBe(true);
    s.send({ type: 'api.create_run', runId: 'x' });
    expect(s.run('x').status).toBe('QUEUED');
    const m = s.mark();
    s.send({ type: 'api.create_run', runId: 'y' }, { lastPingAt: { r1: s.now - 1_000 } });
    expect(s.state.runners.r1).toMatchObject({
      offline: false,
      offlineCheckAt: s.now - 1_000 + OFFLINE,
    });
    expect(s.of('runner_status_changed', m)).toEqual([
      { type: 'runner_status_changed', runnerId: 'r1', status: 'online' },
    ]);
    expect(s.run('x').status).toBe('LEASED');
  });

  it('non-finite or future observations are ignored', () => {
    const s = new Sim();
    s.enroll('r1');
    const before = s.state.runners.r1.offlineCheckAt;
    for (const at of [Infinity, NaN, s.now + 60_000]) {
      s.send(
        { type: 'timer.fired', timer: { kind: 'offline', runnerId: 'r1' } },
        {
          lastPingAt: { r1: at },
        }
      );
      expect(s.state.runners.r1.offlineCheckAt).toBe(before);
    }
    expect(JSON.parse(JSON.stringify(s.state))).toEqual(s.state);
  });
});

describe('named queues', () => {
  it('opening one needs an accepted lease, not an offer', () => {
    const s = new Sim();
    s.enroll('r1');
    s.send({ type: 'api.create_run', runId: 'x' });
    const open = () =>
      s.send({
        type: 'runner.queue_open',
        runnerId: 'r1',
        connectionId: s.conn('r1'),
        runId: 'x',
        epoch: 1,
        queueName: 'q',
      });
    expect(open().rejection?.code).toBe('illegal_transition');
    expect(s.state.namedQueues).toEqual({});
    s.accept('x', 'r1', 1);
    expect(open().rejection).toBeUndefined();
    expect(s.state.namedQueues).toEqual({ q: 'r1' });
  });
});

describe('re-offer after every fitting runner declined', () => {
  it('a late accept that expires the offer itself still gets a re-offer without other traffic', () => {
    const s = new Sim();
    s.enroll('r1');
    s.send({ type: 'api.create_run', runId: 'x' });
    const offerTimeout = s.state.config.offerTimeoutMs;
    s.timers.clear(); // the offer timer is late; the accept arrives first
    s.now += offerTimeout + 1;
    expect(s.accept('x', 'r1', 1).rejection?.code).toBe('offer_not_pending');
    expect(s.run('x')).toMatchObject({ status: 'QUEUED', declinedBy: ['r1'] });
    // Only the timers fire from here on: the wake-up re-offers.
    s.advance(offerTimeout);
    expect(s.run('x')).toMatchObject({ status: 'LEASED', runnerId: 'r1', epoch: 2 });
  });

  it('aborting a queued run cancels its wake-up', () => {
    const s = new Sim();
    s.enroll('r1');
    s.send({ type: 'api.create_run', runId: 'x' });
    s.send({
      type: 'runner.decline',
      runnerId: 'r1',
      connectionId: s.conn('r1'),
      runId: 'x',
      epoch: 1,
    });
    expect(s.timers.has('offer:x')).toBe(true);
    s.send({ type: 'api.abort', runId: 'x' });
    expect([...s.timers.keys()].filter((k) => k.endsWith(':x'))).toEqual([]);
  });
});

describe('runner-side guards', () => {
  const IMAGE = `registry.example.com/acme/scraper@sha256:${'b'.repeat(64)}`;
  const ALLOW = ['registry.example.com/acme/'];
  const vol = (source: string) => ({
    image: IMAGE,
    mounts: [{ type: 'volume', source, target: '/v' }],
  });

  it('a run whose ID extends another run ID cannot take its volumes', () => {
    // nanoid run IDs may contain '-': runs `a` and `a-b`.
    expect(
      checkJobSpec(vol('ccrun-a-b-data'), ALLOW, { volumePrefix: 'ccrun-a-' }).refusals
    ).toEqual(['volume_not_allowed']);
    expect(checkJobSpec(vol('ccrun-a-b-data'), ALLOW, { volumePrefix: 'ccrun-a-b-' }).ok).toBe(
      true
    );
    expect(checkJobSpec(vol('ccrun-a-data'), ALLOW, { volumePrefix: 'ccrun-a-' }).ok).toBe(true);
    expect(checkJobSpec(vol('ccrun-a-'), ALLOW, { volumePrefix: 'ccrun-a-' }).ok).toBe(false);
  });

  it('a long securityOpt array is refused, not thrown', () => {
    const r = checkJobSpec(
      { image: IMAGE, securityOpt: Array(200_000).fill('no-new-privileges') },
      ALLOW
    );
    expect(r.refusals).toEqual(['security_options']);
  });

  it('parseServerMessage checks bounds, not just types', () => {
    expect(parseServerMessage({ type: 'ack', runId: 'x', seq: 0 }).ok).toBe(false);
    expect(parseServerMessage({ type: 'ack', runId: 'x', seq: 1.5 }).ok).toBe(false);
    expect(parseServerMessage({ type: 'ack', runId: '', seq: 1 }).ok).toBe(false);
    expect(parseServerMessage({ type: 'offer', runId: 'x', epoch: 0, leaseTtlMs: 1 }).ok).toBe(
      false
    );
    expect(parseServerMessage({ type: 'offer', runId: 'x', epoch: 1, leaseTtlMs: -1 }).ok).toBe(
      false
    );
    expect(
      parseServerMessage({ type: 'offer', runId: 'x', epoch: 1, leaseTtlMs: 180_000 }).ok
    ).toBe(true);
    // The machine echoes a claimed epoch back when it refuses it.
    expect(
      parseServerMessage({ type: 'lease_revoked', runId: 'x', epoch: 0, reason: 'unknown_run' }).ok
    ).toBe(true);
  });

  it('a non-string message type is an error, not a throw', () => {
    const evil = { type: { toString: null } };
    expect(parseServerMessage(evil)).toEqual({
      ok: false,
      error: 'server message type must be a string',
    });
    expect(validateMessage(evil)).toBe('message type must be a string');
    expect(step(createState(), evil as never, 1).rejection?.code).toBe('invalid_message');
  });

  it('decideUpdate ignores health reports from before the switch or from the future', () => {
    const switchedAt = 1000;
    const late = switchedAt + 300_000;
    expect(decideUpdate({ switchedAt, now: late, healthyAt: 999 })).toBe('rollback');
    expect(decideUpdate({ switchedAt, now: switchedAt + 10, healthyAt: switchedAt + 20 })).toBe(
      'wait'
    );
    expect(decideUpdate({ switchedAt, now: late + 5, healthyAt: switchedAt + 20 })).toBe('keep');
  });
});

describe('host.prune_runs', () => {
  it('drops finished runs before the cutoff, keeps live runs and pending retries', () => {
    // A short window, so the lost run's resurrect hold is over by the prune.
    const s = new Sim({ runnerLeaseGraceMs: 0, stopTimeoutMs: 1_000 });
    s.enroll('r1', { slots: 4 });
    const e = s.startRun('done', 'r1');
    s.report('done', 'r1', e, 2, 'SUCCEEDED');
    s.startRun('lost', 'r1', { maxRetriesOnLost: 1 });
    s.startRun('live', 'r1');
    // 'lost' stops renewing; 'live' keeps renewing.
    for (let t = 0; t < s.state.config.leaseTtlMs + s.state.config.lostGraceMs; t += 60_000) {
      s.advance(60_000);
      s.metrics('r1', [{ runId: 'live', epoch: s.run('live').epoch }]);
    }
    expect(s.run('lost')).toMatchObject({ status: 'FAILED', retryPending: true });
    s.advance(1_000);
    s.metrics('r1', [{ runId: 'live', epoch: s.run('live').epoch }]);
    s.send({ type: 'host.prune_runs', finishedBefore: s.now + 1 });
    expect(
      listRuns(s.state)
        .map((r) => r.id)
        .sort()
    ).toEqual(['live', 'lost']);
    // Asked explicitly, a retry that was never minted stops pinning its run.
    const r = step(
      s.state,
      { type: 'host.prune_runs', finishedBefore: s.now + 1, includePendingRetries: true },
      s.now
    );
    expect(listRuns(r.state).map((x) => x.id)).toEqual(['live']);
    // A late message about a pruned run still kills the container.
    expect(s.report('done', 'r1', e, 3, 'FAILED').rejection?.code).toBe('unknown_run');
    // The retry still links, and the original can go once it has.
    s.send({ type: 'api.create_run', runId: 'lost2', retryOf: 'lost', attempt: 1 });
    s.send({ type: 'host.prune_runs', finishedBefore: s.now + 1 });
    // Kept while its retry is held and unfinished.
    expect(getRun(s.state, 'lost')).toBeDefined();
    s.send({ type: 'api.abort', runId: 'lost2' });
    s.send({ type: 'host.prune_runs', finishedBefore: s.now + 1 });
    expect(getRun(s.state, 'lost')).toBeUndefined();
  });

  it('keeps runs that finished at or after the cutoff, and is a no-op otherwise', () => {
    const s = new Sim();
    s.send({ type: 'api.create_run', runId: 'q' });
    s.send({ type: 'api.abort', runId: 'q' });
    const before = s.state;
    expect(s.send({ type: 'host.prune_runs', finishedBefore: s.now }).state).toBe(before);
    expect(getRun(s.state, 'q')).toBeDefined();
  });
});

describe('run indexes', () => {
  it('a declined or expired offer goes back to its FIFO place', () => {
    const s = new Sim();
    s.enroll('r1', { slots: 1 });
    for (const id of ['a', 'b', 'c']) s.send({ type: 'api.create_run', runId: id });
    expect(listQueued(s.state)).toEqual(['b', 'c']);
    expect(s.state.active).toEqual(['a']);
    s.send({
      type: 'runner.decline',
      runnerId: 'r1',
      connectionId: s.conn('r1'),
      runId: 'a',
      epoch: 1,
    });
    // a is back in front of b and c; with only r1 (who declined it), b is offered.
    expect(listQueued(s.state)).toEqual(['a', 'c']);
    expect(s.run('b').status).toBe('LEASED');
    // b's offer expires and b goes back before c; a (declines reset) is offered.
    s.advance(s.state.config.offerTimeoutMs);
    expect(s.run('a').status).toBe('LEASED');
    expect(listQueued(s.state)).toEqual(['b', 'c']);
    expect(listQueued(s.state)).toEqual(
      listRuns(s.state)
        .filter((r) => r.status === 'QUEUED')
        .sort((x, y) => x.order - y.order)
        .map((r) => r.id)
    );
  });

  it('finished runs leave the indexes; with no free slot the queue is left alone', () => {
    const s = new Sim();
    s.enroll('r1', { slots: 1 });
    const e = s.startRun('a', 'r1');
    for (let i = 0; i < 50; i++) s.send({ type: 'api.create_run', runId: 'q' + i });
    const before = s.state;
    // A metrics step with nothing to place leaves runs and indexes untouched.
    s.metrics('r1', [{ runId: 'a', epoch: e }]);
    expect(s.state.queued).toBe(before.queued);
    expect(getRun(s.state, 'q0')).toBe(getRun(before, 'q0'));
    s.report('a', 'r1', e, 2, 'SUCCEEDED');
    expect(s.state.active).toEqual(['q0']);
    expect(listQueued(s.state)).toHaveLength(49);
  });
});

describe('run shards', () => {
  it('shard keys are pinned (persisted states depend on them)', () => {
    // FNV-1a 32-bit: "a" → 0xe40c292c.
    expect(['a', 'run1', 'xYz-_9', 'é'].map((id) => runShardKey(id, 256))).toEqual([
      '44',
      '33',
      '243',
      '68',
    ]);
    expect(runShardKey('a', 1)).toBe('0');
  });

  it('a write copies only the shard it touches', () => {
    const s = new Sim();
    for (let i = 0; i < 2000; i++) s.send({ type: 'api.create_run', runId: 'q' + i });
    const before = s.state;
    s.send({ type: 'api.abort', runId: 'q7' });
    const touched = runShardKey('q7', before.runShardCount);
    const keys = Object.keys(before.runShards);
    expect(keys.length).toBeGreaterThan(200);
    for (const k of keys) {
      if (k === touched) expect(s.state.runShards[k]).not.toBe(before.runShards[k]);
      else expect(s.state.runShards[k]).toBe(before.runShards[k]);
    }
    expect(before.runShards[touched].q7.status).toBe('QUEUED'); // input not mutated
    expect(getRun(s.state, 'q7').status).toBe('ABORTED');
  });

  it('pruning drops shards that become empty', () => {
    const s = new Sim();
    s.send({ type: 'api.create_run', runId: 'only' });
    s.send({ type: 'api.abort', runId: 'only' });
    expect(Object.keys(s.state.runShards)).toEqual([runShardKey('only', s.state.runShardCount)]);
    s.send({ type: 'host.prune_runs', finishedBefore: s.now + 1 });
    expect(s.state.runShards).toEqual({});
    expect(listRuns(s.state)).toEqual([]);
  });
});

describe('dispatch by requirement class', () => {
  it('offers the oldest run that fits, across classes, in FIFO order', () => {
    const s = new Sim();
    s.enroll('plain', { slots: 2, labels: [] });
    // Fill plain so everything below queues first.
    s.startRun('f1', 'plain');
    s.startRun('f2', 'plain');
    s.send({ type: 'api.create_run', runId: 'b1', labels: ['browser'] });
    s.send({ type: 'api.create_run', runId: 'p1' });
    s.send({ type: 'api.create_run', runId: 'b2', labels: ['browser'] });
    s.send({ type: 'api.create_run', runId: 'big', memoryMb: 999_999 });
    s.send({ type: 'api.create_run', runId: 'p2' });
    expect(Object.keys(s.state.queued)).toHaveLength(3);
    expect(listQueued(s.state)).toEqual(['b1', 'p1', 'b2', 'big', 'p2']);
    // A browser runner with one slot takes b1 (oldest browser run), not b2.
    s.enroll('chrome', { slots: 1, labels: ['browser'] });
    expect(s.run('b1')).toMatchObject({ status: 'LEASED', runnerId: 'chrome' });
    // plain frees both slots: p1 then p2 (big never fits, b2 needs the label).
    s.report('f1', 'plain', s.run('f1').epoch, 2, 'SUCCEEDED');
    s.report('f2', 'plain', s.run('f2').epoch, 2, 'SUCCEEDED');
    expect(s.run('p1')).toMatchObject({ status: 'LEASED', runnerId: 'plain' });
    expect(s.run('p2')).toMatchObject({ status: 'LEASED', runnerId: 'plain' });
    expect(listQueued(s.state)).toEqual(['b2', 'big']);
  });
});

describe('second review round', () => {
  it('createState refuses timers that do not move time forward', () => {
    expect(() => createState({ leaseTtlMs: 0 })).toThrow(RangeError);
    expect(() => createState({ offerTimeoutMs: 0 })).toThrow(/offerTimeoutMs/);
    expect(() => createState({ offlineAfterMs: Number.NaN })).toThrow(RangeError);
    expect(() => createState({ lostGraceMs: -1 })).toThrow(/lostGraceMs/);
    expect(createState({ lostGraceMs: 0 }).config.lostGraceMs).toBe(0);
  });

  it('a prune never deletes a retry its own step asked for', () => {
    const s = new Sim();
    s.enroll('r1');
    s.startRun('x', 'r1', { maxRetriesOnLost: 1 });
    s.timers.clear(); // the grace deadline is noticed by the prune itself
    s.now += s.state.config.leaseTtlMs + s.state.config.lostGraceMs + 1;
    const r = s.send({
      type: 'host.prune_runs',
      finishedBefore: s.now + 1,
      includePendingRetries: true,
    });
    expect(r.effects.some((e) => e.type === 'create_retry_run')).toBe(true);
    expect(getRun(s.state, 'x')).toMatchObject({ status: 'FAILED', retryPending: true });
    expect(
      s.send({ type: 'api.create_run', runId: 'x2', retryOf: 'x', attempt: 1 }).rejection
    ).toBeUndefined();
  });

  it('a runner revived by an observed ping stays eligible on the next step', () => {
    const s = new Sim();
    s.enroll('r1');
    s.advance(120_000);
    expect(s.state.runners.r1.offline).toBe(true);
    const pingAt = s.now - 1_000;
    s.send({ type: 'api.create_run', runId: 'a' }, { lastPingAt: { r1: pingAt } });
    expect(s.state.runners.r1.lastSeenAt).toBe(pingAt);
    s.now += 10_000;
    // No observation this time: the persisted sign of life still counts.
    s.send({ type: 'api.create_run', runId: 'b' });
    expect(getRun(s.state, 'b').status).toBe('LEASED');
  });

  it('listing and pruning a very large shard does not throw', () => {
    const s = new Sim();
    s.send({ type: 'api.create_run', runId: 'seed' });
    s.send({ type: 'api.abort', runId: 'seed' });
    const seed = getRun(s.state, 'seed');
    const shard: Record<string, typeof seed> = {};
    for (let i = 0; i < 200_000; i++) shard['d' + i] = { ...seed, id: 'd' + i };
    const big = { ...s.state, runShardCount: 1, runShards: { 0: shard }, queued: {}, active: [] };
    expect(listRuns(big)).toHaveLength(200_000);
    const r = step(big, { type: 'host.prune_runs', finishedBefore: s.now + 1 }, s.now);
    expect(r.rejection).toBeUndefined();
    expect(r.state.runShards).toEqual({});
  }, 60_000); // 200k runs (past the ~150k spread limit): slow under coverage on CI
});

describe('deadlines always move forward', () => {
  it('rejects a now where now + timer could round back to now', () => {
    const s = createState();
    const m = { type: 'api.create_run', runId: 'a' } as const;
    for (const now of [2 ** 53, MAX_NOW_MS + 1, 1.5, -1, Number.NaN]) {
      const r = step(s, m, now);
      expect(r.rejection?.code).toBe('invalid_message');
      expect(r.state).toBe(s);
    }
    expect(step(s, m, MAX_NOW_MS).rejection).toBeUndefined();
  });

  it('caps timers so the largest deadline stays exact', () => {
    expect(() => createState({ offerTimeoutMs: MAX_TIMER_MS + 1 })).toThrow(RangeError);
    expect(() => createState({ lostGraceMs: MAX_TIMER_MS + 1 })).toThrow(RangeError);
    expect(MAX_NOW_MS + MAX_TIMER_MS).toBeLessThan(Number.MAX_SAFE_INTEGER);
    expect(MAX_NOW_MS + 1).toBeGreaterThan(MAX_NOW_MS);
  });
});

describe('third review round', () => {
  it('timeoutMs 0 means no limit (Apify), and a timeout above MAX_TIMER_MS is refused', () => {
    const s = new Sim();
    s.enroll('r1');
    s.startRun('z', 'r1', { timeoutMs: 0 });
    expect(s.run('z')).toMatchObject({ status: 'RUNNING', timeoutMs: null, timeoutAt: null });
    expect(s.of('schedule_timer').some((e) => e.timer.kind === 'run_timeout')).toBe(false);

    const tooLong = s.send({ type: 'api.create_run', runId: 'big', timeoutMs: MAX_TIMER_MS + 1 });
    expect(tooLong.rejection?.code).toBe('invalid_message');
    expect(
      s.send({ type: 'api.create_run', runId: 'max', timeoutMs: MAX_TIMER_MS }).rejection
    ).toBeUndefined();
  });

  for (const kind of ['abort', 'timeout'] as const) {
    it(`${kind}: a stop the runner never confirms ends at the stop deadline, renewals or not`, () => {
      const s = new Sim();
      s.enroll('r1', { slots: 1 });
      const e = s.startRun('x', 'r1', kind === 'timeout' ? { timeoutMs: 60_000 } : {});
      if (kind === 'abort') s.send({ type: 'api.abort', runId: 'x' });
      else s.advance(60_000);
      const stopping = kind === 'abort' ? 'ABORTING' : 'TIMING_OUT';
      expect(s.run('x').status).toBe(stopping);
      const deadline = s.run('x').stopDeadlineAt;
      expect(deadline).toBe(s.now + s.state.config.stopTimeoutMs);
      // The runner keeps renewing every 60 s but never reports the end.
      const m = s.mark();
      while (s.run('x').status === stopping) {
        expect(s.now).toBeLessThan(deadline + 60_000);
        s.metrics('r1', [{ runId: 'x', epoch: e }]);
        expect(s.run('x').lease.expiresAt).toBeLessThanOrEqual(deadline);
        s.advance(60_000);
      }
      expect(s.run('x')).toMatchObject({
        status: kind === 'abort' ? 'ABORTED' : 'TIMED_OUT',
        finishedAt: deadline,
        stopDeadlineAt: null,
      });
      expect(s.of('lease_ended', m).map((l) => [l.at, l.reason])).toEqual([
        [deadline, 'stop_timeout'],
      ]);
      // A runner still claiming it is told to kill the container.
      const k = s.mark();
      s.metrics('r1', [{ runId: 'x', epoch: e }]);
      expect(s.sent('r1', 'lease_revoked', k)).toEqual([
        { type: 'lease_revoked', runId: 'x', epoch: e, reason: 'run_terminal' },
      ]);
      // The slot is free again.
      s.send({ type: 'api.create_run', runId: 'next' });
      expect(s.run('next').status).toBe('LEASED');
    });
  }

  it('a stop deadline shorter than the lease TTL caps the lease at once', () => {
    const s = new Sim({ stopTimeoutMs: 30_000 });
    s.enroll('r1');
    s.startRun('x', 'r1');
    s.send({ type: 'api.abort', runId: 'x' });
    expect(s.run('x').lease.expiresAt).toBe(s.now + 30_000);
    s.advance(30_000);
    expect(s.run('x')).toMatchObject({ status: 'ABORTED', finishedAt: s.now });
  });

  it('createState refuses a stopTimeoutMs that does not move time forward', () => {
    expect(() => createState({ stopTimeoutMs: 0 })).toThrow(RangeError);
    expect(() => createState({ stopTimeoutMs: MAX_TIMER_MS + 1 })).toThrow(RangeError);
  });

  it('a run timer that fires early is armed again, and its deadline still applies with no other traffic', () => {
    const s = new Sim();
    s.enroll('r1');
    s.startRun('x', 'r1');
    const expires = s.run('x').lease.expiresAt;
    // The host's lease timer fires 1 ms before the deadline.
    s.timers.clear();
    s.now = expires - 1;
    const early = s.send({ type: 'timer.fired', timer: { kind: 'lease', runId: 'x' } });
    expect(s.run('x').status).toBe('RUNNING');
    expect(early.effects).toEqual([
      { type: 'schedule_timer', timer: { kind: 'lease', runId: 'x' }, at: expires },
    ]);
    // Nothing else happens: the re-armed timer alone makes the run LOST, then FAILED.
    s.advance(1);
    expect(s.run('x').status).toBe('LOST');
    s.advance(s.state.config.lostGraceMs);
    expect(s.run('x')).toMatchObject({ status: 'FAILED' });
  });

  it('early firings of offer, grace and run_timeout timers are armed again too', () => {
    const s = new Sim();
    s.enroll('r1');
    s.send({ type: 'api.create_run', runId: 'o' });
    const offerAt = s.run('o').offerExpiresAt;
    s.now = offerAt - 1;
    expect(s.send({ type: 'timer.fired', timer: { kind: 'offer', runId: 'o' } }).effects).toEqual([
      { type: 'schedule_timer', timer: { kind: 'offer', runId: 'o' }, at: offerAt },
    ]);

    const t = new Sim();
    t.enroll('r1');
    t.startRun('t', 'r1', { timeoutMs: 60_000 });
    const timeoutAt = t.run('t').timeoutAt;
    t.now = timeoutAt - 1;
    expect(
      t.send({ type: 'timer.fired', timer: { kind: 'run_timeout', runId: 't' } }).effects
    ).toEqual([
      { type: 'schedule_timer', timer: { kind: 'run_timeout', runId: 't' }, at: timeoutAt },
    ]);

    const g = new Sim();
    g.enroll('r1');
    g.startRun('g', 'r1');
    g.advance(g.state.config.leaseTtlMs);
    expect(g.run('g').status).toBe('LOST');
    const graceAt = g.run('g').lost.graceEndsAt;
    g.now = graceAt - 1;
    expect(g.send({ type: 'timer.fired', timer: { kind: 'grace', runId: 'g' } }).effects).toEqual([
      { type: 'schedule_timer', timer: { kind: 'grace', runId: 'g' }, at: graceAt },
    ]);
  });
});
