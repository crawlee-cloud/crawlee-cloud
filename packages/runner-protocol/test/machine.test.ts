import { describe, expect, it } from 'vitest';
import {
  MAX_ID_LENGTH,
  MAX_STATUS_MESSAGE_LENGTH,
  APIFY_STATUS,
  apifyRunView,
  canTransition,
  createState,
  DEFAULT_CONFIG,
  KEY_SWAP_WINDOW_MS,
  LEASE_TTL_MS,
  OFFER_TIMEOUT_MS,
  OFFLINE_AFTER_MS,
  parseRequestedStatus,
  parseTimerKey,
  RUN_STATUSES,
  runnerHealth,
  step,
  timerKey,
  toApifyStatus,
  UNHEALTHY_AFTER_MS,
  validateMessage,
  type Message,
  type RunStatus,
  getRun,
} from '../src/index.js';
import { Sim } from './sim.js';

describe('timer values', () => {
  it.each([
    ['offer', DEFAULT_CONFIG.offerTimeoutMs, 10_000],
    ['UNHEALTHY', DEFAULT_CONFIG.unhealthyAfterMs, 45_000],
    ['OFFLINE', DEFAULT_CONFIG.offlineAfterMs, 120_000],
    ['lease TTL', DEFAULT_CONFIG.leaseTtlMs, 180_000],
    ['LOST grace', DEFAULT_CONFIG.lostGraceMs, 900_000],
  ])('%s = %i ms', (_n, actual, expected) => expect(actual).toBe(expected));
});

describe('Apify status mapping', () => {
  it.each<[RunStatus, string]>([
    ['QUEUED', 'READY'],
    ['LEASED', 'READY'],
    ['STARTING', 'READY'],
    ['RUNNING', 'RUNNING'],
    ['LOST', 'RUNNING'],
    ['ABORTING', 'ABORTING'],
    ['TIMING_OUT', 'TIMING-OUT'],
    ['SUCCEEDED', 'SUCCEEDED'],
    ['FAILED', 'FAILED'],
    ['ABORTED', 'ABORTED'],
    ['TIMED_OUT', 'TIMED-OUT'],
  ])('%s → %s', (internal, apify) => expect(toApifyStatus(internal)).toBe(apify));

  it('covers every internal status', () => {
    expect(Object.keys(APIFY_STATUS).sort()).toEqual([...RUN_STATUSES].sort());
  });

  it('LOST after the grace period reads FAILED with a message naming the runner and the retry', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1', { maxRetriesOnLost: 1 });
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs);
    sim.send({ type: 'api.create_run', runId: 'run9', retryOf: 'run1', attempt: 1 });
    const view = apifyRunView(sim.run('run1'));
    expect(view.status).toBe('FAILED');
    expect(view.statusMessage).toMatch(/runner r1.*run9/);
  });

  it('parses requested statuses in either spelling', () => {
    expect(parseRequestedStatus('TIMED-OUT')).toBe('TIMED_OUT');
    expect(parseRequestedStatus('aborted')).toBe('ABORTED');
    expect(parseRequestedStatus('READY')).toBe('QUEUED');
    expect(parseRequestedStatus('nonsense')).toBeNull();
  });
});

describe('server-checked transitions', () => {
  it('the API can only abort', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    for (const status of ['SUCCEEDED', 'FAILED', 'READY', 'TIMED-OUT', 'bogus']) {
      const r = sim.send({ type: 'api.set_status', runId: 'run1', status });
      expect(r.rejection?.code, status).toBe('illegal_transition');
    }
    expect(
      sim.send({ type: 'api.set_status', runId: 'run1', status: 'RUNNING' }).rejection
    ).toBeUndefined();
    expect(
      sim.send({ type: 'api.set_status', runId: 'run1', status: 'ABORTED' }).rejection
    ).toBeUndefined();
    expect(sim.run('run1').status).toBe('ABORTING');
  });

  it('a runner cannot abort a run on its own or report before accepting', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    const r = sim.report('run1', 'r1', 1, 2, 'ABORTED');
    expect(r.rejection).toMatchObject({
      code: 'illegal_transition',
      from: 'RUNNING',
      to: 'ABORTED',
    });
    expect(sim.run('run1').lastSeq).toBe(1);

    sim.send({ type: 'api.create_run', runId: 'run2' });
    expect(sim.report('run2', 'r1', 1, 1, 'RUNNING').rejection?.code).toBe('illegal_transition');
  });

  it('terminal runs reject everything and kill the container', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    sim.report('run1', 'r1', 1, 2, 'SUCCEEDED');
    const m = sim.mark();
    expect(sim.report('run1', 'r1', 1, 3, 'FAILED').rejection?.code).toBe('run_terminal');
    // Aborting a finished run does nothing (Apify), and isn't an error.
    const abort = sim.send({ type: 'api.abort', runId: 'run1' });
    expect(abort.rejection).toBeUndefined();
    expect(abort.effects).toEqual([]);
    expect(sim.sent('r1', 'lease_revoked', m)).toHaveLength(1);
    expect(sim.run('run1').status).toBe('SUCCEEDED');
  });

  it('a container that started and finished in one replay goes through RUNNING', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.accept('run1', 'r1', 1);
    sim.report('run1', 'r1', 1, 1, 'SUCCEEDED');
    expect(sim.of('run_status_changed').map((c) => c.to)).toEqual([
      'LEASED',
      'STARTING',
      'RUNNING',
      'SUCCEEDED',
    ]);
  });

  it('a container failing to start goes STARTING → FAILED', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.accept('run1', 'r1', 1);
    sim.send({
      type: 'runner.run_status',
      runnerId: 'r1',
      connectionId: 'r1-c1',
      runId: 'run1',
      epoch: 1,
      seq: 1,
      status: 'FAILED',
      statusMessage: 'image pull failed',
    });
    expect(sim.run('run1')).toMatchObject({ status: 'FAILED', statusMessage: 'image pull failed' });
  });

  it('every emitted transition is in the table', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('a', 'r1');
    sim.startRun('b', 'r1');
    sim.send({ type: 'api.abort', runId: 'a' });
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs);
    for (const c of sim.of('run_status_changed'))
      expect(canTransition(c.from, c.to), `${c.from}→${c.to}`).toBe(true);
  });
});

describe('offers and dispatch', () => {
  it('an unaccepted offer goes to the next runner after 10 s', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.enroll('r2');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    expect(sim.sent('r1', 'offer')).toEqual([
      { type: 'offer', runId: 'run1', epoch: 1, leaseTtlMs: LEASE_TTL_MS },
    ]);
    sim.advance(OFFER_TIMEOUT_MS - 1);
    expect(sim.run('run1').runnerId).toBe('r1');
    sim.advance(1);
    expect(sim.run('run1')).toMatchObject({ status: 'LEASED', runnerId: 'r2', epoch: 2 });
    expect(sim.sent('r1', 'lease_revoked')).toHaveLength(1);
  });

  it('a decline re-offers elsewhere; when everyone declined, it starts over', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.enroll('r2');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.send({
      type: 'runner.decline',
      runnerId: 'r1',
      connectionId: 'r1-c1',
      runId: 'run1',
      epoch: 1,
    });
    expect(sim.run('run1')).toMatchObject({ runnerId: 'r2', epoch: 2 });
    sim.send({
      type: 'runner.decline',
      runnerId: 'r2',
      connectionId: 'r2-c1',
      runId: 'run1',
      epoch: 2,
    });
    // Everyone declined: nothing is re-offered in the same step (no instant
    // re-offer loop); the run is held until its wake, then offered again.
    expect(sim.run('run1')).toMatchObject({ status: 'QUEUED', epoch: 2 });
    sim.send({ type: 'runner.ping', runnerId: 'r1', connectionId: 'r1-c1' });
    expect(sim.run('run1')).toMatchObject({ status: 'QUEUED', epoch: 2 });
    sim.advance(OFFER_TIMEOUT_MS);
    sim.send({ type: 'runner.ping', runnerId: 'r1', connectionId: 'r1-c1' });
    expect(sim.run('run1')).toMatchObject({ status: 'LEASED', runnerId: 'r1', epoch: 3 });
    const bad = sim.send({
      type: 'runner.decline',
      runnerId: 'r2',
      connectionId: 'r2-c1',
      runId: 'run1',
      epoch: 2,
    });
    expect(bad.rejection?.code).toBe('offer_not_pending');
  });

  it('a late accept after the offer expired is refused and revoked', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.advance(OFFER_TIMEOUT_MS + 1);
    // Only r1 exists: the run waits for its wake before going back to it.
    expect(sim.run('run1')).toMatchObject({ status: 'QUEUED', epoch: 1 });
    expect(sim.accept('run1', 'r1', 1).rejection?.code).toBe('offer_not_pending');
    sim.advance(OFFER_TIMEOUT_MS);
    expect(sim.run('run1').epoch).toBe(2);
    expect(sim.accept('run1', 'r1', 1).rejection?.code).toBe('stale_epoch');
    expect(sim.accept('run1', 'r1', 2).rejection).toBeUndefined();
    expect(sim.accept('run1', 'r1', 2).duplicate).toBe(true);
  });

  it('an expired offer with no runner to take it is offer_not_pending on accept', () => {
    const sim = new Sim();
    sim.enroll('r1', { slots: 1 });
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.send({ type: 'api.drain', runnerId: 'r1' });
    expect(sim.run('run1').status).toBe('QUEUED');
    expect(sim.accept('run1', 'r1', 1).rejection?.code).toBe('offer_not_pending');
  });

  it('respects slots, memory and labels; FIFO order', () => {
    const sim = new Sim();
    sim.enroll('small', { slots: 1, memoryMb: 1024 });
    sim.enroll('browser', { slots: 1, memoryMb: 8192, labels: ['browser'] });
    sim.send({
      type: 'api.create_run',
      runId: 'needs-browser',
      labels: ['browser'],
      memoryMb: 4096,
    });
    sim.send({ type: 'api.create_run', runId: 'big', memoryMb: 4096 });
    sim.send({ type: 'api.create_run', runId: 'tiny', memoryMb: 512 });
    expect(sim.run('needs-browser').runnerId).toBe('browser');
    expect(sim.run('big').status).toBe('QUEUED');
    expect(sim.run('tiny').runnerId).toBe('small');
  });

  it('gives no offers to an UNHEALTHY runner (45 s without a sign of life)', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.advance(UNHEALTHY_AFTER_MS);
    sim.send({ type: 'api.create_run', runId: 'run1' });
    expect(sim.run('run1').status).toBe('QUEUED');
    // An observed auto-response ping makes it eligible again.
    sim.send({ type: 'api.create_run', runId: 'run2' }, { lastPingAt: { r1: sim.now - 1_000 } });
    expect(sim.run('run1').runnerId).toBe('r1');
    // So does a routed ping.
    const s2 = new Sim();
    s2.enroll('r1');
    s2.advance(UNHEALTHY_AFTER_MS);
    s2.send({ type: 'runner.ping', runnerId: 'r1', connectionId: 'r1-c1' });
    s2.send({ type: 'api.create_run', runId: 'run1' });
    expect(s2.run('run1').runnerId).toBe('r1');
  });

  it('withdraws an offer when the runner disconnects', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'r1-c1' });
    expect(sim.run('run1')).toMatchObject({ status: 'QUEUED', runnerId: null });
    // A stale close is a no-op.
    const r = sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'old' });
    expect(r.effects).toEqual([]);
  });
});

describe('leases', () => {
  it('metrics renew every lease the runner holds', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    for (let i = 0; i < 10; i++) {
      sim.advance(60_000);
      sim.metrics('r1', [{ runId: 'run1', epoch: 1 }]);
    }
    expect(sim.run('run1').status).toBe('RUNNING');
    expect(sim.run('run1').lease.expiresAt).toBe(sim.now + LEASE_TTL_MS);
  });

  it('a lease claim for an unknown run is revoked', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.metrics('r1', [{ runId: 'ghost', epoch: 4 }]);
    expect(sim.sent('r1', 'lease_revoked')).toEqual([
      { type: 'lease_revoked', runId: 'ghost', epoch: 4, reason: 'unknown_run' },
    ]);
  });

  it('a lapsed lease while aborting finalises ABORTED (no LOST, no retry)', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1', { maxRetriesOnLost: 2 });
    sim.send({ type: 'api.abort', runId: 'run1' });
    expect(sim.sent('r1', 'abort')).toEqual([
      { type: 'abort', runId: 'run1', epoch: 1, reason: 'user' },
    ]);
    sim.advance(LEASE_TTL_MS);
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(sim.of('create_retry_run')).toHaveLength(0);
  });

  it('a late message after the lease lapsed is judged against the settled state', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    // The host's timer never fired; the next message still sees LOST first.
    sim.timers.clear();
    sim.now += LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs + 1;
    const r = sim.metrics('r1', [{ runId: 'run1', epoch: 1 }]);
    expect(sim.run('run1').status).toBe('FAILED');
    expect(
      r.effects
        .filter((e) => e.type === 'send')
        .map((e) => (e.type === 'send' ? e.message.type : ''))
    ).toEqual(['lease_revoked']);
  });

  it('a duplicate or stale timer firing is a no-op', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    const before = sim.state;
    // No offer, grace or run timeout is pending for this run.
    for (const kind of ['offer', 'grace', 'run_timeout'] as const) {
      const r = sim.send({ type: 'timer.fired', timer: { kind, runId: 'run1' } });
      expect(r.state).toBe(before);
      expect(r.effects).toEqual([]);
    }
    // The lease is pending, so this firing is early: it is only armed again.
    const lease = sim.send({ type: 'timer.fired', timer: { kind: 'lease', runId: 'run1' } });
    expect(lease.state).toBe(before);
    expect(lease.effects).toEqual([
      {
        type: 'schedule_timer',
        timer: { kind: 'lease', runId: 'run1' },
        at: sim.run('run1').lease.expiresAt,
      },
    ]);
    expect(
      sim.send({ type: 'timer.fired', timer: { kind: 'offline', runnerId: 'nobody' } }).effects
    ).toEqual([]);
  });
});

describe('run timeout', () => {
  it('RUNNING → TIMING_OUT at the deadline, then TIMED_OUT when the runner reports', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1', { timeoutMs: 30_000 });
    sim.advance(30_000);
    expect(sim.run('run1').status).toBe('TIMING_OUT');
    expect(sim.sent('r1', 'abort')).toEqual([
      { type: 'abort', runId: 'run1', epoch: 1, reason: 'timeout' },
    ]);
    sim.report('run1', 'r1', 1, 2, 'FAILED');
    expect(sim.run('run1').status).toBe('TIMED_OUT');
    expect(sim.of('emit_webhook').at(-1)).toMatchObject({ eventType: 'ACTOR.RUN.TIMED_OUT' });
  });

  it('a run that timed out while lost times out on recovery', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1', { timeoutMs: 200_000 });
    sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'r1-c1' });
    sim.advance(LEASE_TTL_MS + 60_000);
    expect(sim.run('run1').status).toBe('LOST');
    sim.hello('r1', { conn: 'c2', leases: [{ runId: 'run1', epoch: 1 }] });
    expect(sim.run('run1').status).toBe('TIMING_OUT');
    sim.report('run1', 'r1', 1, 2, 'SUCCEEDED');
    expect(sim.run('run1').status).toBe('TIMED_OUT');
  });
});

describe('abort', () => {
  it.each<[string, (sim: Sim) => void, RunStatus]>([
    ['QUEUED', (sim) => sim.send({ type: 'api.create_run', runId: 'x' }), 'ABORTED'],
    [
      'LEASED',
      (sim) => {
        sim.enroll('r1');
        sim.send({ type: 'api.create_run', runId: 'x' });
      },
      'ABORTED',
    ],
    [
      'STARTING',
      (sim) => {
        sim.enroll('r1');
        sim.send({ type: 'api.create_run', runId: 'x' });
        sim.accept('x', 'r1', 1);
      },
      'ABORTING',
    ],
    [
      'LOST',
      (sim) => {
        sim.enroll('r1');
        sim.startRun('x', 'r1');
        sim.advance(LEASE_TTL_MS);
      },
      'ABORTED',
    ],
  ])('from %s', (_from, setup, expected) => {
    const sim = new Sim();
    setup(sim);
    expect(sim.send({ type: 'api.abort', runId: 'x' }).rejection).toBeUndefined();
    expect(sim.run('x').status).toBe(expected);
    // Aborting again is a no-op, while ABORTING and once terminal.
    const again = sim.send({ type: 'api.abort', runId: 'x' });
    expect(again.rejection).toBeUndefined();
    expect(sim.run('x').status).toBe(expected);
  });

  it('aborting a run that is timing out is an idempotent no-op', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('x', 'r1', { timeoutMs: 1_000 });
    sim.advance(1_000);
    const r = sim.send({ type: 'api.abort', runId: 'x' });
    expect(r.rejection).toBeUndefined();
    expect(r.effects).toEqual([]);
    expect(sim.run('x').status).toBe('TIMING_OUT');
  });
});

describe('spending cap (unrecoverable runs)', () => {
  it('a lapsed lease the host marked unrecoverable is aborted on reconnect; billing ends at lease expiry', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1', { maxRetriesOnLost: 1 });
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'spending cap reached' });
    const expiry = sim.run('run1').lease.expiresAt;
    // Renewals are ignored from now on.
    sim.advance(60_000);
    sim.metrics('r1', [{ runId: 'run1', epoch: 1 }]);
    expect(sim.run('run1').lease.expiresAt).toBe(expiry);
    sim.advance(LEASE_TTL_MS);
    expect(sim.run('run1').status).toBe('LOST');
    const m = sim.mark();
    sim.metrics('r1', [{ runId: 'run1', epoch: 1 }]);
    expect(sim.run('run1')).toMatchObject({
      status: 'ABORTED',
      statusMessage: 'Run aborted: spending cap reached',
    });
    expect(sim.sent('r1', 'lease_revoked', m)).toHaveLength(1);
    expect(sim.of('lease_ended')).toMatchObject([{ at: expiry, reason: 'unrecoverable' }]);
    expect(sim.of('create_retry_run')).toHaveLength(0);
  });

  it('never reconnecting ends ABORTED after the grace period', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1', { maxRetriesOnLost: 1 });
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs);
    expect(sim.run('run1').status).toBe('ABORTED');
    expect(sim.of('create_retry_run')).toHaveLength(0);
  });

  it('a run_status replay for an unrecoverable lost run is refused', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    sim.send({ type: 'host.mark_unrecoverable', runId: 'run1', reason: 'cap' });
    sim.advance(LEASE_TTL_MS);
    expect(sim.report('run1', 'r1', 1, 2, 'SUCCEEDED').rejection?.code).toBe('run_terminal');
    expect(sim.run('run1').status).toBe('ABORTED');
  });
});

describe('drain', () => {
  it('drain → finish leases → DRAINED → resume', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('run1', 'r1');
    sim.send({ type: 'api.drain', runnerId: 'r1' });
    expect(sim.sent('r1', 'drain')).toHaveLength(1);
    sim.send({ type: 'api.create_run', runId: 'run2' });
    expect(sim.run('run2').status).toBe('QUEUED');
    const early = sim.send({ type: 'runner.drained', runnerId: 'r1', connectionId: 'r1-c1' });
    expect(early.rejection?.code).toBe('leases_active');
    sim.report('run1', 'r1', 1, 2, 'SUCCEEDED');
    sim.send({ type: 'runner.drained', runnerId: 'r1', connectionId: 'r1-c1' });
    expect(sim.state.runners.r1.mode).toBe('drained');
    expect(runnerHealth(sim.state.runners.r1, sim.now, DEFAULT_CONFIG)).toBe('DRAINED');
    const m = sim.mark();
    sim.send({ type: 'api.resume', runnerId: 'r1' });
    expect(sim.sent('r1', 'resume', m)).toHaveLength(1);
    expect(sim.run('run2').runnerId).toBe('r1');
  });

  it('withdraws pending offers and re-sends drain on reconnect', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.send({ type: 'api.drain', runnerId: 'r1' });
    expect(sim.run('run1').status).toBe('QUEUED');
    sim.hello('r1', { conn: 'c2' });
    expect(sim.sent('r1', 'drain')).toHaveLength(2);
    expect(sim.send({ type: 'api.drain', runnerId: 'r1' }).effects).toEqual([]);
  });

  it('DRAINED without a drain request is refused', () => {
    const sim = new Sim();
    sim.enroll('r1');
    expect(
      sim.send({ type: 'runner.drained', runnerId: 'r1', connectionId: 'r1-c1' }).rejection?.code
    ).toBe('not_draining');
    expect(sim.send({ type: 'api.drain', runnerId: 'nope' }).rejection?.code).toBe(
      'unknown_runner'
    );
    expect(sim.send({ type: 'api.resume', runnerId: 'nope' }).rejection?.code).toBe(
      'unknown_runner'
    );
    expect(sim.send({ type: 'api.resume', runnerId: 'r1' }).effects).toEqual([]);
  });
});

describe('runners and keys', () => {
  it('two machines alternating on one key revoke it (stolen key)', () => {
    const sim = new Sim();
    sim.enroll('r1', { instance: 'A' });
    sim.hello('r1', { conn: 'c2', instance: 'B' });
    const r = sim.hello('r1', { conn: 'c3', instance: 'A' });
    expect(r.rejection?.code).toBe('runner_revoked');
    expect(sim.of('revoke_key')).toEqual([
      { type: 'revoke_key', runnerId: 'r1', reason: 'alternating_connections' },
    ]);
    expect(sim.of('alert')).toContainEqual({ type: 'alert', kind: 'key_revoked', runnerId: 'r1' });
    expect(sim.hello('r1', { conn: 'c4', instance: 'A' }).rejection?.code).toBe('runner_revoked');
    // Re-enrolling clears it.
    sim.send({ type: 'host.runner_enrolled', runnerId: 'r1' });
    expect(sim.hello('r1', { conn: 'c5', instance: 'A' }).rejection).toBeUndefined();
  });

  it('swaps further apart than the window are not alternation', () => {
    const sim = new Sim();
    sim.enroll('r1', { instance: 'A' });
    sim.hello('r1', { conn: 'c2', instance: 'B' });
    sim.advance(KEY_SWAP_WINDOW_MS + 1);
    sim.hello('r1', { conn: 'c3', instance: 'A' });
    expect(sim.of('revoke_key')).toHaveLength(0);
  });

  it('refuses unknown runners and closes the socket', () => {
    const sim = new Sim();
    const r = sim.hello('ghost');
    expect(r.rejection?.code).toBe('unknown_runner');
    expect(r.effects).toEqual([
      {
        type: 'close_socket',
        runnerId: 'ghost',
        connectionId: 'ghost-c1',
        reason: 'unknown_runner',
      },
    ]);
    expect(sim.metrics('ghost', [], 'x').rejection?.code).toBe('unknown_runner');
  });

  it('re-enrolling a connected runner closes its socket', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const r = sim.send({ type: 'host.runner_enrolled', runnerId: 'r1' });
    expect(r.effects).toEqual([
      { type: 'close_socket', runnerId: 'r1', connectionId: 'r1-c1', reason: 're_enrolled' },
    ]);
  });

  it('an offline runner comes back online on its next message', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.advance(OFFLINE_AFTER_MS);
    expect(runnerHealth(sim.state.runners.r1, sim.now, DEFAULT_CONFIG)).toBe('OFFLINE');
    sim.metrics('r1', []);
    expect(sim.state.runners.r1.offline).toBe(false);
    expect(runnerHealth(sim.state.runners.r1, sim.now, DEFAULT_CONFIG)).toBe('ONLINE');
    expect(sim.of('runner_status_changed').map((s) => s.status)).toEqual([
      'online',
      'offline',
      'online',
    ]);
  });

  it('health on read', () => {
    const sim = new Sim();
    sim.enroll('r1');
    const r = sim.state.runners.r1;
    expect(runnerHealth(r, sim.now + UNHEALTHY_AFTER_MS, DEFAULT_CONFIG)).toBe('UNHEALTHY');
    expect(runnerHealth(r, sim.now + UNHEALTHY_AFTER_MS, DEFAULT_CONFIG, sim.now + 10_000)).toBe(
      'ONLINE'
    );
    expect(runnerHealth({ ...r, connectionId: null }, sim.now, DEFAULT_CONFIG)).toBe(
      'DISCONNECTED'
    );
    expect(runnerHealth({ ...r, revoked: true }, sim.now, DEFAULT_CONFIG)).toBe('REVOKED');
    expect(runnerHealth({ ...r, mode: 'draining' }, sim.now, DEFAULT_CONFIG)).toBe('DRAINING');
  });
});

describe('boundary', () => {
  it.each<[string, unknown]>([
    ['null', null],
    ['array', []],
    ['unknown type', { type: 'runner.explode' }],
    ['missing field', { type: 'api.abort' }],
    [
      'negative epoch',
      { type: 'runner.accept', runnerId: 'r', connectionId: 'c', runId: 'x', epoch: -1 },
    ],
    ['prototype key', { type: 'api.create_run', runId: '__proto__' }],
    ['bad timer', { type: 'timer.fired', timer: { kind: 'nap', runId: 'x' } }],
  ])('rejects %s without throwing and without changing state', (_n, message) => {
    const state = createState();
    const r = step(state, message as Message, 0);
    expect(r.rejection?.code).toBe('invalid_message');
    expect(r.state).toBe(state);
    expect(r.effects).toEqual([]);
  });

  it('rejects a non-finite clock', () => {
    const state = createState();
    expect(step(state, { type: 'api.abort', runId: 'x' }, Number.NaN).rejection?.code).toBe(
      'invalid_message'
    );
  });

  it('unknown IDs come back as typed rejections', () => {
    const sim = new Sim();
    expect(sim.send({ type: 'api.abort', runId: 'x' }).rejection?.code).toBe('unknown_run');
    expect(
      sim.send({ type: 'api.set_status', runId: 'x', status: 'ABORTED' }).rejection?.code
    ).toBe('unknown_run');
    expect(
      sim.send({ type: 'host.mark_unrecoverable', runId: 'x', reason: 'r' }).rejection?.code
    ).toBe('unknown_run');
    sim.send({ type: 'api.create_run', runId: 'x' });
    expect(sim.send({ type: 'api.create_run', runId: 'x' }).rejection?.code).toBe('duplicate_run');
    sim.send({ type: 'api.abort', runId: 'x' });
    expect(
      sim.send({ type: 'host.mark_unrecoverable', runId: 'x', reason: 'r' }).rejection?.code
    ).toBe('run_terminal');
  });

  it('validateMessage accepts every well-formed message type', () => {
    expect(validateMessage({ type: 'api.release_queue', queueName: 'q' })).toBeNull();
    expect(
      validateMessage({ type: 'timer.fired', timer: { kind: 'offline', runnerId: 'r' } })
    ).toBeNull();
  });

  it('releasing a named queue lets another runner own it', () => {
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
    open('a', 'r1', e1);
    expect(open('b', 'r2', e2).rejection?.code).toBe('queue_owned_by_other_runner');
    sim.send({ type: 'api.release_queue', queueName: 'q' });
    expect(open('b', 'r2', e2).rejection).toBeUndefined();
  });

  it('timer keys round-trip', () => {
    expect(parseTimerKey(timerKey({ kind: 'lease', runId: 'a:b' }))).toEqual({
      kind: 'lease',
      runId: 'a:b',
    });
    expect(parseTimerKey(timerKey({ kind: 'offline', runnerId: 'r' }))).toEqual({
      kind: 'offline',
      runnerId: 'r',
    });
    expect(parseTimerKey('nope')).toBeNull();
    expect(parseTimerKey('nap:x')).toBeNull();
  });
});

describe('review fixes', () => {
  it('seq starts at 1: seq 0 is an invalid message, not a silent duplicate', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'run1' });
    sim.accept('run1', 'r1', 1);
    const r = sim.report('run1', 'r1', 1, 0, 'RUNNING');
    expect(r.rejection?.code).toBe('invalid_message');
    expect(sim.run('run1').status).toBe('STARTING');
    sim.report('run1', 'r1', 1, 1, 'RUNNING');
    expect(sim.run('run1').status).toBe('RUNNING');
  });

  it('a runner back from OFFLINE via a non-metrics message re-arms the offline deadline', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.advance(OFFLINE_AFTER_MS);
    expect(sim.state.runners.r1.offline).toBe(true);
    sim.send({ type: 'runner.ping', runnerId: 'r1', connectionId: 'r1-c1' });
    expect(sim.state.runners.r1.offline).toBe(false);
    expect(sim.state.runners.r1.offlineCheckAt).toBe(sim.now + OFFLINE_AFTER_MS);
    const m = sim.mark();
    sim.advance(OFFLINE_AFTER_MS);
    expect(sim.state.runners.r1.offline).toBe(true);
    expect(sim.of('alert', m)).toEqual([{ type: 'alert', kind: 'runner_offline', runnerId: 'r1' }]);
  });
});

describe('fix round 1', () => {
  it('the run timeout counts from accept: a run stuck STARTING with a renewing lease times out', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'x', timeoutMs: 90_000 });
    sim.accept('x', 'r1', 1);
    sim.advance(60_000);
    sim.metrics('r1', [{ runId: 'x', epoch: 1 }]);
    expect(sim.run('x').status).toBe('STARTING');
    sim.advance(30_000);
    expect(sim.run('x').status).toBe('TIMING_OUT');
    expect(sim.sent('r1', 'abort')).toEqual([
      { type: 'abort', runId: 'x', epoch: 1, reason: 'timeout' },
    ]);
    sim.report('x', 'r1', 1, 1, 'FAILED');
    expect(sim.run('x').status).toBe('TIMED_OUT');
  });

  it('re-enrolling a runner withdraws its pending offers', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.send({ type: 'api.create_run', runId: 'x' });
    expect(sim.run('x').status).toBe('LEASED');
    const m = sim.mark();
    sim.send({ type: 'host.runner_enrolled', runnerId: 'r1' });
    expect(sim.run('x')).toMatchObject({ status: 'QUEUED', runnerId: null });
    expect(sim.sent('r1', 'lease_revoked', m)).toEqual([
      { type: 'lease_revoked', runId: 'x', epoch: 1, reason: 're_enrolled' },
    ]);
  });

  it('retryOf must name a FAILED run without a retry', () => {
    const sim = new Sim();
    sim.enroll('r1');
    sim.startRun('lost', 'r1', { maxRetriesOnLost: 1 });
    sim.send({ type: 'api.create_run', runId: 'ok' });
    // Not failed yet.
    expect(sim.send({ type: 'api.create_run', runId: 'n1', retryOf: 'lost' }).rejection?.code).toBe(
      'invalid_retry'
    );
    // Unknown original.
    expect(
      sim.send({ type: 'api.create_run', runId: 'n2', retryOf: 'ghost' }).rejection?.code
    ).toBe('invalid_retry');
    expect(getRun(sim.state, 'n1')).toBeUndefined();
    sim.advance(LEASE_TTL_MS + DEFAULT_CONFIG.lostGraceMs);
    expect(sim.run('lost').status).toBe('FAILED');
    expect(
      sim.send({ type: 'api.create_run', runId: 'r1', retryOf: 'lost', attempt: 1 }).rejection
    ).toBeUndefined();
    // Only one retry per original.
    expect(
      sim.send({ type: 'api.create_run', runId: 'r2', retryOf: 'lost', attempt: 1 }).rejection?.code
    ).toBe('invalid_retry');
    expect(sim.run('lost').retryRunId).toBe('r1');
  });

  it('caps ID and status message lengths', () => {
    const long = 'x'.repeat(MAX_ID_LENGTH + 1);
    expect(validateMessage({ type: 'api.abort', runId: 'x'.repeat(MAX_ID_LENGTH) })).toBeNull();
    expect(validateMessage({ type: 'api.abort', runId: long })).not.toBeNull();
    expect(validateMessage({ type: 'api.drain', runnerId: long })).not.toBeNull();
    expect(
      validateMessage({ type: 'runner.ping', runnerId: 'r', connectionId: long })
    ).not.toBeNull();
    expect(validateMessage({ type: 'api.create_run', runId: 'r', labels: [long] })).not.toBeNull();
    const status = (statusMessage: string) =>
      validateMessage({
        type: 'runner.run_status',
        runnerId: 'r',
        connectionId: 'c',
        runId: 'x',
        epoch: 1,
        seq: 1,
        status: 'FAILED',
        statusMessage,
      });
    expect(status('m'.repeat(MAX_STATUS_MESSAGE_LENGTH))).toBeNull();
    expect(status('m'.repeat(MAX_STATUS_MESSAGE_LENGTH + 1))).not.toBeNull();
    const r = step(createState(), { type: 'api.abort', runId: long }, 0);
    expect(r.rejection?.code).toBe('invalid_message');
  });
});
