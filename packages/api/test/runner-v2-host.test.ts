/**
 * The runner protocol v2 host (host.ts) and its socket handler (socket.ts)
 * with a fake database, Redis and WebSocket: the real state machine, the real
 * challenge signature, the real sealing. The integration test
 * (test/integration/runner-v2.int.test.ts) runs the same path against
 * Postgres, Redis and packages/runner-v2's own client.
 */
import { generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { createState } from '@crawlee-cloud/runner-protocol';
import {
  challengeText,
  newSigningSeed,
  rawPublicKey,
  signingKeyFromSeed,
} from '../src/runner-v2/crypto.js';
import { RunnerV2Host, SpecError, type HostDeps } from '../src/runner-v2/host.js';
import { serveRunnerSocket, type RawSocket } from '../src/runner-v2/socket.js';
import type { JobSpec } from '../src/runner-v2/job-spec.js';
import { openJobSpec } from '../../runner-v2/src/jobSpec.js';

type Row = Record<string, unknown>;

/** Answers queries by the first pattern that matches; records every query. */
class FakeDb {
  calls: Array<{ sql: string; params: unknown[] }> = [];
  runs = new Map<string, Row>();
  removed = new Set<string>();
  webhooks: Row[] = [];
  saved: unknown = null;
  failSave = false;
  /** Queries containing this fail once. */
  failOn: string | null = null;
  query = vi.fn(async (sql: string, params: unknown[] = []) => {
    this.calls.push({ sql, params });
    if (this.failOn && sql.includes(this.failOn)) {
      this.failOn = null;
      throw new Error('boom');
    }
    const rows = (r: Row[]) => ({ rows: r, rowCount: r.length });
    if (sql.includes('SELECT value FROM runner_v2_host')) {
      return rows(this.saved ? [{ value: this.saved }] : []);
    }
    if (sql.includes('INSERT INTO runner_v2_host')) {
      if (this.failSave) throw new Error('db down');
      this.saved = JSON.parse(params[1] as string);
      return rows([]);
    }
    if (sql.includes("SET dispatch_protocol = 'v2'")) {
      const [limit, , maxMem] = params as [number, number, number];
      const picked = [...this.runs.values()]
        .filter(
          (r) =>
            r.status === 'READY' &&
            r.dispatch_protocol == null &&
            ((r.memory_mbytes as number | null) ?? 1024) <= maxMem
        )
        .slice(0, limit);
      for (const r of picked) r.dispatch_protocol = 'v2';
      return rows(picked.map((r) => ({ ...r })));
    }
    if (sql.includes('SET dispatch_protocol = NULL')) {
      const r = this.runs.get(params[0] as string);
      if (r && r.status === 'READY') r.dispatch_protocol = null;
      return rows([]);
    }
    if (sql.includes("SET status = 'RUNNING'")) {
      const r = this.runs.get(params[0] as string);
      if (r && r.status === 'READY')
        Object.assign(r, { status: 'RUNNING', started_at: new Date() });
      return rows([]);
    }
    if (sql.includes("SET status = 'FAILED'")) {
      const r = this.runs.get(params[0] as string);
      if (r && ['READY', 'RUNNING'].includes(r.status as string))
        Object.assign(r, { status: 'FAILED', status_message: params[1] });
      return rows([]);
    }
    if (sql.includes('UPDATE runs SET status = $2')) {
      const r = this.runs.get(params[0] as string);
      if (r && ['READY', 'RUNNING'].includes(r.status as string))
        Object.assign(r, { status: params[1], exit_code: params[3] });
      return rows([]);
    }
    if (sql.includes('SELECT status, started_at, actor_id, user_id FROM runs')) {
      const r = this.runs.get(params[0] as string);
      return rows(r ? [r] : []);
    }
    if (sql.includes('FROM webhooks')) return rows(this.webhooks);
    if (sql.includes('SELECT id, status FROM runs WHERE id = ANY')) {
      const ids = params[0] as string[];
      return rows([...this.runs.values()].filter((r) => ids.includes(r.id as string)));
    }
    if (sql.includes("WHERE dispatch_protocol = 'v2'")) {
      return rows(
        [...this.runs.values()].filter(
          (r) => r.dispatch_protocol === 'v2' && ['READY', 'RUNNING'].includes(r.status as string)
        )
      );
    }
    if (sql.includes('FROM runner_v2_runners WHERE removed_at IS NOT NULL')) {
      return rows([...this.removed].map((id) => ({ id })));
    }
    return rows([]);
  });
  run(id: string, extra: Row = {}): Row {
    const r = {
      id,
      status: 'READY',
      dispatch_protocol: null,
      memory_mbytes: 512,
      timeout_secs: 60,
      started_at: null,
      actor_id: 'act',
      user_id: 'u1',
      ...extra,
    };
    this.runs.set(id, r);
    return r;
  }
  sqls(fragment: string) {
    return this.calls.filter((c) => c.sql.includes(fragment));
  }
}

class FakeRedis {
  lines: Array<[string, string]> = [];
  fail = false;
  pipeline = () => {
    const ops: Array<[string, string]> = [];
    const p = {
      rpush: (k: string, v: string) => (ops.push([k, v]), p),
      publish: () => p,
      ltrim: () => p,
      expire: () => p,
      exec: async () => {
        if (this.fail) throw new Error('redis down');
        this.lines.push(...ops);
        return [];
      },
    };
    return p;
  };
  rpush = vi.fn(async (k: string, v: string) => {
    if (this.fail) throw new Error('redis down');
    this.lines.push([k, v]);
    return 1;
  });
  expire = vi.fn(async () => 1);
  messages(runId: string) {
    return this.lines
      .filter(([k]) => k === `logs:${runId}`)
      .map(([, v]) => (JSON.parse(v) as { message: string }).message);
  }
}

class FakeWs implements RawSocket {
  readyState = 1;
  sent: Array<Record<string, unknown>> = [];
  closed: { code?: number; reason?: string } | null = null;
  private handlers: Record<string, Array<(...a: unknown[]) => void>> = {};
  send(data: string) {
    this.sent.push(JSON.parse(data) as Record<string, unknown>);
  }
  close(code?: number, reason?: string) {
    if (this.closed) return;
    this.closed = { code, reason };
    this.readyState = 3;
    for (const h of this.handlers.close ?? []) h();
  }
  on(event: string, fn: (...a: unknown[]) => void) {
    (this.handlers[event] ??= []).push(fn);
  }
  frame(m: unknown, binary = false) {
    for (const h of this.handlers.message ?? [])
      h(Buffer.from(typeof m === 'string' ? m : JSON.stringify(m)), binary);
  }
  of(type: string) {
    return this.sent.filter((m) => m.type === type);
  }
}

const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = async (host: RunnerV2Host) => {
  for (let i = 0; i < 5; i++) {
    await host.dispatch({ type: 'host.prune_runs', finishedBefore: 0 });
    await tick();
  }
};

interface Runner {
  id: string;
  signing: { publicKey: KeyObject; privateKey: KeyObject };
  enc: { publicKey: KeyObject; privateKey: KeyObject };
}

const newRunner = (id: string): Runner => ({
  id,
  signing: generateKeyPairSync('ed25519'),
  enc: generateKeyPairSync('x25519'),
});

const spec = (runId: string, epoch: number, runnerId: string): JobSpec =>
  ({
    v: 1,
    runId,
    epoch,
    workspaceId: 'default',
    runnerId,
    issuedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 60_000).toISOString(),
    image: { ref: 'a', digest: `sha256:${'a'.repeat(64)}`, source: 'local' },
    container: { image: `a@sha256:${'a'.repeat(64)}` },
    memoryMb: 512,
    timeoutSecs: 60,
    env: {},
    input: null,
    storageMode: 'host',
  }) as unknown as JobSpec;

describe('RunnerV2Host', () => {
  let db: FakeDb;
  let redis: FakeRedis;
  let signingKey: KeyObject;
  let host: RunnerV2Host;
  let buildSpec: ReturnType<typeof vi.fn>;
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };

  const makeHost = async (extra: Partial<HostDeps> = {}) => {
    host = await RunnerV2Host.load({
      db: db,
      redis: redis as unknown as HostDeps['redis'],
      signingKey,
      buildSpec: buildSpec as unknown as HostDeps['buildSpec'],
      log,
      ...extra,
    });
    return host;
  };

  /** Connects a runner through socket.ts and signs it in. */
  const connect = async (r: Runner, hello: Record<string, unknown> = {}) => {
    const ws = new FakeWs();
    serveRunnerSocket(
      host,
      ws,
      {
        id: r.id,
        signingKey: rawPublicKey(r.signing.publicKey),
        encryptionKey: rawPublicKey(r.enc.publicKey),
      },
      'default'
    );
    const nonce = ws.of('challenge')[0].nonce as string;
    ws.frame({
      type: 'hello',
      signature: sign(
        null,
        Buffer.from(challengeText('default', r.id, nonce)),
        r.signing.privateKey
      ).toString('base64'),
      instanceId: 'inst-1',
      capacity: { slots: 1, memoryMb: 2048 },
      leases: [],
      capabilities: { metamorph: true, reboot: false },
      exclusiveLabels: ['sneaky'],
      ...hello,
    });
    await settle(host);
    return ws;
  };

  beforeEach(() => {
    db = new FakeDb();
    redis = new FakeRedis();
    signingKey = signingKeyFromSeed(newSigningSeed());
    buildSpec = vi.fn(async (runId: string, epoch: number, runnerId: string) =>
      spec(runId, epoch, runnerId)
    );
    vi.clearAllMocks();
  });

  afterEach(async () => {
    await host?.stop();
  });

  it('signs a runner in: challenge, hello, welcome; it is then online and its labels are the host’s', async () => {
    await makeHost();
    const r = newRunner('r1');
    const ws = await connect(r);
    expect(ws.of('welcome')).toEqual([{ type: 'welcome', features: [] }]);
    expect(host.state.runners.r1).toMatchObject({ mode: 'active', labels: [] });
    expect(host.freeCapacity()).toEqual({ slots: 1, maxMemoryMb: 2048 });
    // pings are answered and observed
    ws.frame({ type: 'ping' });
    expect(ws.sent.at(-1)).toEqual({ type: 'pong' });
    // junk is ignored: binary, not JSON, not an object, unknown types
    ws.frame('not json');
    ws.frame('[1]');
    ws.frame({ type: 'ping' }, true);
    ws.frame({ type: 'pull_report' });
    expect(ws.closed).toBeNull();
    expect(db.saved).toBeTruthy();
  });

  it('closes 4401 on a bad signature and 4408 without a hello', async () => {
    vi.useFakeTimers();
    try {
      await makeHost();
      const r = newRunner('r1');
      const ws = new FakeWs();
      serveRunnerSocket(
        host,
        ws,
        {
          id: r.id,
          signingKey: rawPublicKey(r.signing.publicKey),
          encryptionKey: rawPublicKey(r.enc.publicKey),
        },
        'default'
      );
      ws.frame({ type: 'ping' }); // before the hello: ignored
      ws.frame({ type: 'hello', signature: 'AAAA' });
      expect(ws.closed?.code).toBe(4401);

      const slow = new FakeWs();
      serveRunnerSocket(
        host,
        slow,
        {
          id: r.id,
          signingKey: rawPublicKey(r.signing.publicKey),
          encryptionKey: rawPublicKey(r.enc.publicKey),
        },
        'default'
      );
      vi.advanceTimersByTime(10_001);
      expect(slow.closed?.code).toBe(4408);
    } finally {
      vi.useRealTimers();
    }
  });

  it('closes 4400 on a malformed hello and 4429 past the frame budget', async () => {
    await makeHost();
    const bad = await connect(newRunner('r1'), { capacity: 'lots' });
    expect(bad.closed?.code).toBe(4400);
    const ws = await connect(newRunner('r2'));
    for (let i = 0; i < 250 && !ws.closed; i++) ws.frame({ type: 'ping' });
    expect(ws.closed?.code).toBe(4429);
  });

  it('dispatches a READY run: claim, sealed offer, RUNNING, logs, SUCCEEDED, webhook, token gone', async () => {
    db.webhooks = [{ id: 'wh1' }];
    await makeHost();
    const r = newRunner('r1');
    const ws = await connect(r);
    db.run('run1');
    db.run('big', { memory_mbytes: 99_999 });
    expect(await host.feed()).toBe(1);
    await settle(host);
    expect(db.runs.get('big').dispatch_protocol).toBeNull();
    const offer = ws.of('offer')[0];
    expect(offer).toMatchObject({ runId: 'run1' });
    const opened = openJobSpec(offer.jobSpec as never, {
      encryptionKey: r.enc.privateKey,
      signingPublicKey: rawPublicKey(signingKey),
      runId: 'run1',
      epoch: offer.epoch as number,
    });
    expect(opened.runId).toBe('run1');
    // the one slot is offered: nothing more is taken
    expect(await host.feed()).toBe(0);

    const epoch = offer.epoch as number;
    ws.frame({ type: 'accept', runId: 'run1', epoch });
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 1, status: 'RUNNING' });
    await settle(host);
    expect(db.runs.get('run1').status).toBe('RUNNING');
    expect(ws.of('ack').length).toBeGreaterThan(0);

    ws.frame({ type: 'log', runId: 'run1', epoch, data: 'line one\nline t' });
    ws.frame({ type: 'log', runId: 'run1', epoch, data: 'wo\r\npartial' });
    ws.frame({ type: 'log', runId: 'run1', epoch: epoch + 1, data: 'wrong epoch\n' });
    ws.frame({ type: 'log', runId: 'other', epoch, data: 'no such run\n' });
    ws.frame({ type: 'log', runId: 'run1', epoch, data: 'x'.repeat(17 * 1024) });
    ws.frame({
      type: 'metrics',
      capacity: { slots: 1, memoryMb: 2048 },
      leases: [{ runId: 'run1', epoch }],
    });
    ws.frame({
      type: 'run_status',
      runId: 'run1',
      epoch,
      seq: 2,
      status: 'SUCCEEDED',
      statusMessage: 'done',
    });
    await settle(host);
    await host.flush();
    const row = db.runs.get('run1');
    expect(row).toMatchObject({ status: 'SUCCEEDED', exit_code: 0 });
    expect(db.sqls('DELETE FROM run_tokens').length).toBe(1);
    expect(db.sqls('INSERT INTO webhook_deliveries')[0].params[3]).toBe('ACTOR.RUN.SUCCEEDED');
    await tick();
    const msgs = redis.messages('run1');
    expect(msgs).toContain('line one');
    expect(msgs).toContain('line two');
    expect(msgs).toContain('Run finished on runner protocol v2: SUCCEEDED');
    expect(msgs.some((m) => m.includes('wrong epoch') || m.includes('no such run'))).toBe(false);
    expect(host.activeRunsOf('r1')).toEqual([]);
  });

  it('refuses a frame the machine rejects with an error frame', async () => {
    await makeHost();
    const ws = await connect(newRunner('r1'));
    ws.frame({ type: 'accept', runId: 'nope', epoch: 1 });
    ws.frame({ type: 'decline', runId: 'nope', epoch: 1 });
    ws.frame({ type: 'metamorphed', runId: 'nope', epoch: 1, n: 1 });
    ws.frame({ type: 'rebooted', runId: 'nope', epoch: 1, n: 1 });
    await settle(host);
    expect(ws.of('error').length).toBeGreaterThan(0);
  });

  it('fails a run whose spec can never be built, and retries a transient failure', async () => {
    await makeHost();
    const ws = await connect(newRunner('r1'));
    buildSpec.mockRejectedValueOnce(new SpecError('the image is not pinned', true));
    db.run('run1');
    await host.feed();
    await settle(host);
    expect(db.runs.get('run1')).toMatchObject({
      status: 'FAILED',
      status_message: 'the image is not pinned',
    });
    expect(ws.of('offer')).toEqual([]);
    expect(redis.messages('run1')).toContain('Run failed: the image is not pinned');

    buildSpec.mockRejectedValueOnce(new Error('db blip'));
    db.run('run2');
    await host.feed();
    await settle(host);
    expect(db.runs.get('run2').status).toBe('READY');
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('no job spec for run run2'));
  });

  it('takes nothing while no runner is online', async () => {
    await makeHost();
    db.run('run1');
    expect(await host.feed()).toBe(0);
    expect(db.sqls("SET dispatch_protocol = 'v2'")).toEqual([]);
  });

  it('reconciles: aborts what the table ended, hands back READY runs it lost, fails lost RUNNING ones', async () => {
    await makeHost();
    const ws = await connect(newRunner('r1'));
    db.run('run1');
    await host.feed();
    await settle(host);
    const epoch = ws.of('offer')[0].epoch as number;
    ws.frame({ type: 'accept', runId: 'run1', epoch });
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 1, status: 'RUNNING' });
    await settle(host);
    // aborted in the API (the route set ABORTED): the machine is told, the runner gets an abort
    db.runs.get('run1').status = 'ABORTED';
    await host.reconcile();
    await settle(host);
    expect(ws.of('abort')[0]).toMatchObject({ runId: 'run1' });

    db.run('ghost-ready', { dispatch_protocol: 'v2' });
    db.run('ghost-running', { dispatch_protocol: 'v2', status: 'RUNNING' });
    await host.reconcile();
    expect(db.runs.get('ghost-ready').dispatch_protocol).toBeNull();
    expect(db.runs.get('ghost-running')).toMatchObject({
      status: 'FAILED',
      status_message: expect.stringMatching(/lost track/),
    });
  });

  it('reports a FAILED run for retry, and kicks webhook delivery when deliveries were queued', async () => {
    db.webhooks = [{ id: 'wh1' }];
    const onRunFailed = vi.fn(async () => {});
    const onWebhooksQueued = vi.fn();
    await makeHost({ onRunFailed, onWebhooksQueued });
    const ws = await connect(newRunner('r1'));
    db.run('run1');
    await host.feed();
    await settle(host);
    const epoch = ws.of('offer')[0].epoch as number;
    ws.frame({ type: 'accept', runId: 'run1', epoch });
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 1, status: 'RUNNING' });
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 2, status: 'FAILED' });
    await settle(host);
    expect(onRunFailed).toHaveBeenCalledWith('run1', { infraFailure: false });
    expect(onWebhooksQueued).toHaveBeenCalled();
  });

  it('retries a lost run as an infrastructure failure once its grace runs out', async () => {
    let t = Date.now();
    const onRunFailed = vi.fn(async () => {});
    await makeHost({ onRunFailed, now: () => t });
    const ws = await connect(newRunner('r1'));
    db.run('run1', { timeout_secs: 0 });
    await host.feed();
    await settle(host);
    const epoch = ws.of('offer')[0].epoch as number;
    ws.frame({ type: 'accept', runId: 'run1', epoch });
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 1, status: 'RUNNING' });
    await settle(host);
    ws.close(1006, 'gone');
    await settle(host);
    t += 24 * 60 * 60_000; // far past the lease and the LOST grace
    await host.wake();
    await host.wake();
    await settle(host);
    expect(db.runs.get('run1').status).toBe('FAILED');
    expect(onRunFailed).toHaveBeenCalledWith('run1', { infraFailure: true });
  });

  it('re-applies a terminal status the table missed', async () => {
    await makeHost();
    const ws = await connect(newRunner('r1'));
    db.run('run1');
    await host.feed();
    await settle(host);
    const epoch = ws.of('offer')[0].epoch as number;
    ws.frame({ type: 'accept', runId: 'run1', epoch });
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 1, status: 'RUNNING' });
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 2, status: 'FAILED' });
    await settle(host);
    db.runs.get('run1').status = 'RUNNING'; // the write was lost
    await host.reconcile();
    expect(db.runs.get('run1').status).toBe('FAILED');
  });

  it('removes a runner the table removed and closes its socket 4403', async () => {
    await makeHost();
    const ws = await connect(newRunner('r1'));
    db.removed.add('r1');
    await host.reconcile();
    await settle(host);
    expect(host.state.runners.r1).toBeUndefined();
    expect(ws.closed?.code).toBe(4403);
  });

  it('refuses to remove a runner holding a run', async () => {
    await makeHost();
    const ws = await connect(newRunner('r1'));
    db.run('run1');
    await host.feed();
    await settle(host);
    expect(ws.of('offer').length).toBe(1);
    expect((await host.removeRunner('r1')).rejection?.code).toBe('runner_busy');
  });

  it('loads a saved state, with every recorded socket gone, and keeps running on save failures', async () => {
    await makeHost();
    await connect(newRunner('r1'));
    await host.flush();
    await host.stop();
    expect((db.saved as ReturnType<typeof createState>).runners.r1).toBeDefined();
    await makeHost();
    expect(host.state.runners.r1.connectionId).toBeNull();

    db.failSave = true;
    await host.dispatch({ type: 'host.runner_enrolled', runnerId: 'r9' });
    await tick();
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('could not save'));
    db.failSave = false;
  });

  it('drops log lines when Redis fails, and logs rejected and failing effects', async () => {
    await makeHost();
    const ws = await connect(newRunner('r1'));
    db.run('run1');
    await host.feed();
    await settle(host);
    const epoch = ws.of('offer')[0].epoch as number;
    ws.frame({ type: 'accept', runId: 'run1', epoch });
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 1, status: 'RUNNING' });
    await settle(host);
    redis.fail = true;
    ws.frame({ type: 'log', runId: 'run1', epoch, data: 'lost\n' });
    await settle(host);
    await tick();
    expect(log.warn).toHaveBeenCalledWith(expect.stringContaining('dropped log lines'));
    // an effect that throws is logged, not fatal
    db.failOn = 'UPDATE runs SET status = $2';
    ws.frame({ type: 'run_status', runId: 'run1', epoch, seq: 2, status: 'SUCCEEDED' });
    await settle(host);
    expect(log.error).toHaveBeenCalledWith(expect.stringContaining('failed: boom'));
    redis.fail = false;
  });

  it('starts and stops its loops; a socket that closes detaches', async () => {
    vi.useFakeTimers();
    try {
      await makeHost({ wakeMs: 50, loopMs: 20 });
      host.start();
      vi.advanceTimersByTime(120);
      await vi.runOnlyPendingTimersAsync();
    } finally {
      vi.useRealTimers();
    }
    const ws = await connect(newRunner('r1'));
    ws.close(1000, 'bye');
    await settle(host);
    expect(host.state.runners.r1.connectionId).toBeNull();
    await host.stop();
    expect(await host.feed()).toBe(0);
    await host.reconcile();
  });
});
