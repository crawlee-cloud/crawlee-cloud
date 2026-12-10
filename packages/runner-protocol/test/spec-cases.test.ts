/**
 * The protocol's acceptance test list, one table row per listed case, in
 * order. Each row name is the case as written in the protocol design.
 */
import { describe, expect, it } from 'vitest';
import {
  checkJobSpec,
  decideUpdate,
  DEFAULT_LOST_GRACE_MS,
  LEASE_TTL_MS,
  OFFER_TIMEOUT_MS,
  OFFLINE_AFTER_MS,
  parseServerMessage,
  toApifyStatus,
  UPDATE_HEALTH_DEADLINE_MS,
  getRun,
} from '../src/index.js';
import { Sim } from './sim.js';

const DIGEST = 'a'.repeat(64);
const IMAGE = `registry.example.com/acme/scraper@sha256:${DIGEST}`;
const ALLOWLIST = ['registry.example.com/acme/'];

const cases: Array<[string, () => void]> = [
  [
    '1. a spec asking for privileged mode or host mounts is refused, even with a valid signature',
    () => {
      // checkJobSpec runs after the signature check: these specs are all
      // validly signed, and every one is still refused.
      const refused: Array<[Record<string, unknown>, string]> = [
        [{ privileged: true }, 'privileged'],
        [{ mounts: [{ type: 'bind', source: '/', target: '/host' }] }, 'host_mount'],
        [{ mounts: [{ type: 'bind', source: '/etc', target: '/etc' }] }, 'host_mount'],
        [
          {
            mounts: [
              { type: 'bind', source: '/var/run/docker.sock', target: '/var/run/docker.sock' },
            ],
          },
          'docker_socket',
        ],
        [{ networkMode: 'host' }, 'host_network'],
        [{ pidMode: 'host' }, 'host_pid'],
        [{ ipcMode: 'host' }, 'host_ipc'],
        [{ devices: ['/dev/kvm'] }, 'devices'],
        [{ capAdd: ['SYS_ADMIN'] }, 'added_capabilities'],
        [{ securityOpt: ['seccomp=unconfined'] }, 'security_options'],
      ];
      for (const [extra, refusal] of refused) {
        const check = checkJobSpec({ image: IMAGE, ...extra }, ALLOWLIST);
        expect(check.ok, refusal).toBe(false);
        expect(check.refusals).toContain(refusal);
      }
      // Volumes and tmpfs are fine; so is a clean spec.
      const ok = checkJobSpec(
        {
          image: IMAGE,
          mounts: [
            { type: 'volume', source: 'ccrun-abc-storage', target: '/storage' },
            { type: 'tmpfs', target: '/tmp' },
          ],
        },
        ALLOWLIST,
        { volumePrefix: 'ccrun-abc-' }
      );
      expect(ok).toMatchObject({ ok: true, refusals: [] });
      // Bypass attempts (shared namespaces, unknown fields, ...) are in job-spec.test.ts.
    },
  ],
  [
    "2. a control-plane message can't change the image allowlist",
    () => {
      for (const attempt of [
        { type: 'set_image_allowlist', allowlist: ['evil.example.com/'] },
        { type: 'update_allowlist', add: 'evil.example.com/' },
        { type: 'config', imageAllowlist: ['evil.example.com/'] },
      ]) {
        const parsed = parseServerMessage(attempt);
        expect(parsed.ok).toBe(false);
      }
      // Smuggling the field on a known message: it is stripped.
      const offer = parseServerMessage({
        type: 'offer',
        runId: 'r',
        epoch: 1,
        leaseTtlMs: LEASE_TTL_MS,
        allowlist: ['evil.example.com/'],
      });
      expect(offer).toEqual({
        ok: true,
        message: { type: 'offer', runId: 'r', epoch: 1, leaseTtlMs: LEASE_TTL_MS },
      });
      // The allowlist is an argument the runner owns: an image outside it is
      // refused whatever the spec says.
      const evil = `evil.example.com/x@sha256:${DIGEST}`;
      expect(checkJobSpec({ image: evil }, ALLOWLIST).refusals).toEqual(['image_not_allowed']);
      // Tags alone are refused: images are pinned by digest.
      expect(
        checkJobSpec({ image: 'registry.example.com/acme/scraper:latest' }, ALLOWLIST).refusals
      ).toEqual(['image_not_pinned']);
    },
  ],
  [
    '3. lease expiry → LOST → grace period → FAILED, plus an opt-in retry as a new run',
    () => {
      const sim = new Sim();
      sim.enroll('r1');
      sim.startRun('run1', 'r1', { maxRetriesOnLost: 1 });
      const leaseExpiry = sim.run('run1').lease.expiresAt;
      sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'r1-c1' });

      sim.advance(LEASE_TTL_MS - 1);
      expect(sim.run('run1').status).toBe('RUNNING');
      sim.advance(1);
      expect(sim.run('run1').status).toBe('LOST');
      expect(sim.run('run1').lost.at).toBe(leaseExpiry);
      expect(toApifyStatus(sim.run('run1').status)).toBe('RUNNING');

      const m = sim.mark();
      sim.advance(DEFAULT_LOST_GRACE_MS);
      const run = sim.run('run1');
      expect(run.status).toBe('FAILED');
      expect(run.statusMessage).toContain('runner r1');
      expect(sim.of('create_retry_run', m)).toEqual([
        { type: 'create_retry_run', fromRunId: 'run1', attempt: 1 },
      ]);
      expect(
        sim
          .of('emit_webhook')
          .filter((w) => w.runId === 'run1' && w.eventType === 'ACTOR.RUN.FAILED')
      ).toHaveLength(1);

      // The host creates the retry as a new run (own ID, own storages).
      sim.send({
        type: 'api.create_run',
        runId: 'run1-retry1',
        retryOf: 'run1',
        attempt: 1,
        maxRetriesOnLost: 1,
      });
      expect(sim.run('run1-retry1').status).toBe('QUEUED');
      expect(sim.run('run1').status).toBe('FAILED');
      expect(sim.run('run1').statusMessage).toContain('run1-retry1');

      // Without the opt-in (default 0) there is no retry.
      const plain = new Sim();
      plain.enroll('r1');
      plain.startRun('run2', 'r1');
      plain.advance(LEASE_TTL_MS + DEFAULT_LOST_GRACE_MS);
      expect(plain.run('run2').status).toBe('FAILED');
      expect(plain.of('create_retry_run')).toHaveLength(0);
    },
  ],
  [
    '4. a stale-epoch write is rejected, and the stale container is killed',
    () => {
      const sim = new Sim();
      sim.enroll('r1');
      sim.enroll('r2');
      sim.send({ type: 'api.create_run', runId: 'run1' });
      expect(sim.run('run1')).toMatchObject({ status: 'LEASED', runnerId: 'r1', epoch: 1 });

      // r1 sits on the offer; it goes to r2 with a new epoch.
      sim.advance(OFFER_TIMEOUT_MS);
      expect(sim.run('run1')).toMatchObject({ status: 'LEASED', runnerId: 'r2', epoch: 2 });
      sim.accept('run1', 'r2', 2);
      sim.report('run1', 'r2', 2, 1, 'RUNNING');
      const before = getRun(sim.state, 'run1');

      // r1 accepts late, then (having started a container anyway) reports.
      const m = sim.mark();
      const lateAccept = sim.accept('run1', 'r1', 1);
      expect(lateAccept.rejection?.code).toBe('stale_epoch');
      const write = sim.report('run1', 'r1', 1, 1, 'SUCCEEDED');
      expect(write.rejection?.code).toBe('stale_epoch');
      const renew = sim.metrics('r1', [{ runId: 'run1', epoch: 1 }]);
      expect(renew.rejection).toBeUndefined();

      // Every stale message told r1 to kill the container; r2's run is untouched.
      expect(sim.sent('r1', 'lease_revoked', m)).toEqual([
        { type: 'lease_revoked', runId: 'run1', epoch: 1, reason: 'stale_epoch' },
        { type: 'lease_revoked', runId: 'run1', epoch: 1, reason: 'stale_epoch' },
        { type: 'lease_revoked', runId: 'run1', epoch: 1, reason: 'stale_epoch' },
      ]);
      expect(getRun(sim.state, 'run1')).toBe(before);
      expect(sim.run('run1')).toMatchObject({ status: 'RUNNING', runnerId: 'r2', epoch: 2 });
    },
  ],
  [
    '5. replay idempotency after a forced disconnect',
    () => {
      const sim = new Sim();
      sim.enroll('r1');
      const epoch = sim.startRun('run1', 'r1');
      sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'r1-c1' });
      sim.advance(5_000);

      // Reconnect and replay the spool from the start: seq 1 is a duplicate,
      // seq 2 is new.
      sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
      const dup = sim.report('run1', 'r1', epoch, 1, 'RUNNING');
      expect(dup.duplicate).toBe(true);
      expect(dup.effects).toEqual([
        {
          type: 'send',
          runnerId: 'r1',
          connectionId: 'r1-c2',
          message: { type: 'ack', runId: 'run1', seq: 1 },
        },
      ]);
      sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');
      expect(sim.run('run1').status).toBe('SUCCEEDED');

      // Forced disconnect before the acks landed: the runner replays it all again.
      sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'r1-c2' });
      sim.hello('r1', { conn: 'r1-c3' });
      const m = sim.mark();
      const r1 = sim.report('run1', 'r1', epoch, 1, 'RUNNING');
      const r2 = sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');
      expect([r1.duplicate, r2.duplicate]).toEqual([true, true]);
      expect(sim.effects.slice(m).map((e) => e.type)).toEqual(['send', 'send']);
      expect(
        sim.of('emit_webhook').filter((w) => w.eventType === 'ACTOR.RUN.SUCCEEDED')
      ).toHaveLength(1);
      expect(sim.of('lease_ended')).toHaveLength(1);
    },
  ],
  [
    '6. a named local queue opened from a second runner fails with the explicit error, and runs on the owning runner share it',
    () => {
      const sim = new Sim();
      sim.enroll('r1', { slots: 2 });
      sim.enroll('r2', { slots: 2 });
      const eA = sim.startRun('A', 'r1');
      const eB = sim.startRun('B', 'r2');
      const eC = sim.startRun('C', 'r1');
      const open = (runId: string, runnerId: string, epoch: number) =>
        sim.send({
          type: 'runner.queue_open',
          runnerId,
          connectionId: sim.conn(runnerId),
          runId,
          epoch,
          queueName: 'shared-frontier',
        });

      expect(open('A', 'r1', eA).rejection).toBeUndefined();
      const second = open('B', 'r2', eB);
      expect(second.rejection?.code).toBe('queue_owned_by_other_runner');
      expect(second.rejection?.message).toContain('owned by runner r1');
      expect(open('C', 'r1', eC).rejection).toBeUndefined();
      expect(sim.sent('r1', 'queue_opened').map((q) => q.runId)).toEqual(['A', 'C']);
      expect(sim.state.namedQueues['shared-frontier']).toBe('r1');
    },
  ],
  [
    '7. a 10-minute control-plane outage: the run is recovered within the grace period, with no retry and no duplicate terminal event',
    () => {
      const sim = new Sim();
      sim.enroll('r1');
      const epoch = sim.startRun('run1', 'r1', { maxRetriesOnLost: 3 });
      sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'r1-c1' });

      sim.advance(10 * 60_000);
      expect(sim.run('run1').status).toBe('LOST');
      expect(toApifyStatus(sim.run('run1').status)).toBe('RUNNING');

      // Back with the current epoch: the run is recovered and the spool replayed.
      sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
      expect(sim.run('run1').status).toBe('RUNNING');
      expect(sim.timers.has('grace:run1')).toBe(false);
      sim.report('run1', 'r1', epoch, 1, 'RUNNING');
      sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');
      sim.report('run1', 'r1', epoch, 2, 'SUCCEEDED');

      expect(sim.run('run1').status).toBe('SUCCEEDED');
      expect(sim.of('create_retry_run')).toHaveLength(0);
      const terminal = sim
        .of('emit_webhook')
        .filter((w) => w.runId === 'run1' && w.eventType !== 'ACTOR.RUN.CREATED');
      expect(terminal).toEqual([
        {
          type: 'emit_webhook',
          eventId: 'run1:terminal',
          eventType: 'ACTOR.RUN.SUCCEEDED',
          runId: 'run1',
        },
      ]);
      expect(
        sim
          .of('run_status_changed')
          .filter((c) => c.runId === 'run1')
          .map((c) => c.to)
      ).toEqual(['LEASED', 'STARTING', 'RUNNING', 'LOST', 'RUNNING', 'SUCCEEDED']);
      // Nothing left to fire for this run.
      sim.advance(DEFAULT_LOST_GRACE_MS * 2);
      expect(sim.run('run1').status).toBe('SUCCEEDED');
    },
  ],
  [
    '8. lease start and end for that outage use server-observed bounds only',
    () => {
      const sim = new Sim();
      sim.enroll('r1');
      sim.send({ type: 'api.create_run', runId: 'run1' });
      const acceptedAt = sim.now;
      sim.accept('run1', 'r1', 1);
      // The runner's clock is way off; its timestamps must not matter.
      sim.report('run1', 'r1', 1, 1, 'RUNNING', undefined, acceptedAt - 3_600_000);
      sim.send({ type: 'runner.disconnected', runnerId: 'r1', connectionId: 'r1-c1' });
      sim.advance(10 * 60_000);
      sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch: 1 }] });
      sim.advance(30_000);
      const finishedAt = sim.now;
      sim.report('run1', 'r1', 1, 2, 'SUCCEEDED', undefined, acceptedAt + 86_400_000);

      expect(sim.of('lease_started')).toEqual([
        { type: 'lease_started', runId: 'run1', runnerId: 'r1', epoch: 1, at: acceptedAt },
      ]);
      expect(sim.of('lease_ended')).toEqual([
        {
          type: 'lease_ended',
          runId: 'run1',
          runnerId: 'r1',
          epoch: 1,
          startedAt: acceptedAt,
          at: finishedAt,
          reason: 'finished',
        },
      ]);

      // A run that is never recovered: the lease ends at its server-computed
      // expiry (last renewal + TTL), not when the grace period runs out.
      const lost = new Sim();
      lost.enroll('r1');
      lost.startRun('run2', 'r1');
      lost.advance(60_000);
      lost.metrics('r1', [{ runId: 'run2', epoch: 1 }]);
      const lastRenewal = lost.now;
      lost.advance(LEASE_TTL_MS + DEFAULT_LOST_GRACE_MS + 1);
      expect(lost.of('lease_ended')).toMatchObject([
        { at: lastRenewal + LEASE_TTL_MS, reason: 'lost' },
      ]);
    },
  ],
  [
    '9. a quick reconnect replaces the old socket without revoking the key',
    () => {
      const sim = new Sim();
      sim.enroll('r1');
      const epoch = sim.startRun('run1', 'r1');
      const m = sim.mark();
      // Network flap: the old socket still looks open when the new one arrives.
      sim.hello('r1', { conn: 'r1-c2', leases: [{ runId: 'run1', epoch }] });
      expect(sim.of('close_socket', m)).toEqual([
        { type: 'close_socket', runnerId: 'r1', connectionId: 'r1-c1', reason: 'replaced' },
      ]);
      expect(sim.of('revoke_key')).toHaveLength(0);
      expect(sim.state.runners.r1).toMatchObject({ revoked: false, connectionId: 'r1-c2' });
      expect(sim.run('run1').status).toBe('RUNNING');
      // The old socket is dead to the machine.
      expect(sim.metrics('r1', [], 'r1-c1').rejection?.code).toBe('stale_connection');
      // A restarted runner process (new instance) also just replaces it.
      sim.hello('r1', { conn: 'r1-c3', instance: 'r1-i2' });
      expect(sim.of('revoke_key')).toHaveLength(0);
      expect(sim.state.runners.r1.revoked).toBe(false);
    },
  ],
  [
    '10. a silent runner with no leases goes OFFLINE on time',
    () => {
      const sim = new Sim();
      sim.enroll('r1');
      const helloAt = sim.now;
      sim.advance(OFFLINE_AFTER_MS - 1);
      expect(sim.state.runners.r1.offline).toBe(false);
      const m = sim.mark();
      sim.advance(1);
      expect(sim.now).toBe(helloAt + OFFLINE_AFTER_MS);
      expect(sim.state.runners.r1.offline).toBe(true);
      expect(sim.of('alert', m)).toEqual([
        { type: 'alert', kind: 'runner_offline', runnerId: 'r1' },
      ]);

      // Auto-response pings defer the deadline: offline 120 s after the last ping.
      const pinged = new Sim();
      pinged.enroll('r1');
      const start = pinged.now;
      const lastPing = start + 90_000;
      pinged.advance(OFFLINE_AFTER_MS + 89_999, (now) => ({
        lastPingAt: { r1: Math.min(now, lastPing) },
      }));
      expect(pinged.state.runners.r1.offline).toBe(false);
      pinged.advance(1, () => ({ lastPingAt: { r1: lastPing } }));
      expect(pinged.now).toBe(lastPing + OFFLINE_AFTER_MS);
      expect(pinged.state.runners.r1.offline).toBe(true);

      // OFFLINE leaves leases alone: the run only goes LOST at lease expiry.
      const leased = new Sim();
      leased.enroll('r1');
      leased.startRun('run1', 'r1');
      leased.advance(OFFLINE_AFTER_MS);
      expect(leased.state.runners.r1.offline).toBe(true);
      expect(leased.run('run1').status).toBe('RUNNING');
    },
  ],
  [
    '11. rollback when an update fails its health check',
    () => {
      const switchedAt = 1_000;
      const table: Array<[Parameters<typeof decideUpdate>[0], string]> = [
        [{ switchedAt, now: switchedAt + 1_000 }, 'wait'],
        [{ switchedAt, now: switchedAt + 1_000, healthCheckFailed: true }, 'rollback'],
        [{ switchedAt, now: switchedAt + UPDATE_HEALTH_DEADLINE_MS }, 'rollback'],
        [{ switchedAt, now: switchedAt + 60_000, healthyAt: switchedAt + 30_000 }, 'keep'],
        [
          {
            switchedAt,
            now: switchedAt + UPDATE_HEALTH_DEADLINE_MS + 5,
            healthyAt: switchedAt + UPDATE_HEALTH_DEADLINE_MS + 1,
          },
          'rollback',
        ],
      ];
      for (const [input, expected] of table)
        expect(decideUpdate(input), JSON.stringify(input)).toBe(expected);
    },
  ],
];

describe('runner protocol v2: acceptance test list', () => {
  it.each(cases)('%s', (_name, run) => run());
});
