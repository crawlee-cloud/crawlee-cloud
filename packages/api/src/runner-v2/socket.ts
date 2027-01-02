/**
 * One runner's WebSocket (`GET /runners/connect?workspace=&runner=`), from the
 * challenge to the close. What packages/runner-v2's connection.ts expects:
 *
 *   host `challenge {nonce}` → runner `hello {signature, instanceId, capacity,
 *   leases, capabilities, allowedImages}` → host `welcome {features}`
 *
 * The signature is checked against the key the runner enrolled with before
 * anything reaches the state machine. After `welcome`, each frame becomes the
 * machine message of the same name (`runner.<type>`), with the runner and
 * connection taken from the socket, never from the frame. `ping` is answered
 * with `pong` here (observed, not stepped); `log` goes to the run's log.
 *
 * Close codes (runner-v2 reacts to them): 4401 signature refused, 4403
 * runner removed or revoked (both stop the runner for good), 4408 no hello in
 * time, 4400 malformed hello, 4429 too many frames.
 */
import { randomBytes } from 'node:crypto';
import { nanoid } from 'nanoid';
import type { Message, RunnerCapacity } from '@crawlee-cloud/runner-protocol';
import { verifyChallenge } from './crypto.js';
import type { HostConnection, RunnerV2Host } from './host.js';

/** What the socket needs from a `ws` WebSocket. */
export interface RawSocket {
  send(data: string): void;
  close(code?: number, reason?: string): void;
  on(
    event: 'message',
    fn: (data: Buffer | ArrayBuffer | Buffer[], isBinary: boolean) => void
  ): void;
  on(event: 'close', fn: () => void): void;
  readyState: number;
}

export interface EnrolledRunner {
  id: string;
  signingKey: string;
  encryptionKey: string;
}

export const HELLO_TIMEOUT_MS = 10_000;
/** Per-socket frame budget: a burst of 200, then 50 a second (runner-v2 stays well under it). */
export const FRAME_BURST = 200;
export const FRAME_RATE_PER_SEC = 50;
/** Frames the host accepts from a runner; `welcome.features` lists no optional frame yet. */
export const WELCOME_FEATURES: string[] = [];

const OPEN = 1;

export function serveRunnerSocket(
  host: RunnerV2Host,
  ws: RawSocket,
  runner: EnrolledRunner,
  workspaceId: string,
  now: () => number = Date.now
): void {
  const nonce = randomBytes(32).toString('base64url');
  const connectionId = nanoid();
  let signedIn = false;
  let tokens = FRAME_BURST;
  let refilledAt = now();
  const conn: HostConnection = {
    runnerId: runner.id,
    connectionId,
    encryptionKey: runner.encryptionKey,
    send: (text) => {
      if (ws.readyState === OPEN) ws.send(text);
    },
    close: (code, reason) => ws.close(code, reason),
  };

  const helloTimer = setTimeout(() => ws.close(4408, 'no hello in time'), HELLO_TIMEOUT_MS);
  ws.send(JSON.stringify({ type: 'challenge', nonce }));

  ws.on('close', () => {
    clearTimeout(helloTimer);
    if (signedIn) host.detach(conn);
  });

  ws.on('message', (data, isBinary) => {
    const t = now();
    tokens = Math.min(FRAME_BURST, tokens + ((t - refilledAt) / 1000) * FRAME_RATE_PER_SEC);
    refilledAt = t;
    if (tokens < 1) return ws.close(4429, 'too many frames');
    tokens -= 1;
    if (isBinary) return;
    let frame: Record<string, unknown>;
    try {
      const text = Buffer.isBuffer(data)
        ? data.toString('utf8')
        : Array.isArray(data)
          ? Buffer.concat(data).toString('utf8')
          : Buffer.from(data).toString('utf8');
      const v: unknown = JSON.parse(text);
      if (typeof v !== 'object' || v === null || Array.isArray(v)) return;
      frame = v as Record<string, unknown>;
    } catch {
      return;
    }
    if (!signedIn) {
      if (frame.type !== 'hello') return;
      clearTimeout(helloTimer);
      if (!verifyChallenge(runner.signingKey, workspaceId, runner.id, nonce, frame.signature)) {
        return ws.close(4401, 'authentication failed');
      }
      signedIn = true;
      host.attach(conn);
      void signIn(host, conn, frame);
      return;
    }
    onFrame(host, conn, frame);
  });
}

async function signIn(
  host: RunnerV2Host,
  conn: HostConnection,
  frame: Record<string, unknown>
): Promise<void> {
  // enrollment writes only the database (any API instance can enroll), so the
  // machine learns of a runner at its first hello
  if (!host.state.runners[conn.runnerId]) {
    await host.dispatch({ type: 'host.runner_enrolled', runnerId: conn.runnerId });
  }
  const caps = isObj(frame.capabilities) ? frame.capabilities : {};
  const r = await host.dispatch(
    {
      type: 'runner.hello',
      runnerId: conn.runnerId,
      connectionId: conn.connectionId,
      instanceId: frame.instanceId as string,
      capacity: frame.capacity as RunnerCapacity,
      // labels and exclusiveLabels are the host's to set; this host sets none
      labels: [],
      leases: (Array.isArray(frame.leases) ? frame.leases : []) as [],
      capabilities: {
        ...(caps.metamorph === true ? { metamorph: true } : {}),
        ...(caps.reboot === true ? { reboot: true } : {}),
      },
    },
    (res) => {
      // before the effects: the runner sends nothing (accepts included) until it has its welcome
      if (!res.rejection)
        conn.send(JSON.stringify({ type: 'welcome', features: WELCOME_FEATURES }));
    }
  );
  if (r.rejection?.code === 'invalid_message') conn.close(4400, 'malformed hello');
}

function onFrame(host: RunnerV2Host, conn: HostConnection, f: Record<string, unknown>): void {
  const who = { runnerId: conn.runnerId, connectionId: conn.connectionId };
  let m: Message;
  switch (f.type) {
    case 'ping':
      host.observePing(conn.runnerId);
      conn.send('{"type":"pong"}');
      return;
    case 'log':
      host.onLog(conn.runnerId, f);
      return;
    case 'metrics':
      m = {
        type: 'runner.metrics',
        ...who,
        ...(f.capacity !== undefined ? { capacity: f.capacity as RunnerCapacity } : {}),
        leases: (Array.isArray(f.leases) ? f.leases : []) as [],
      };
      break;
    case 'accept':
    case 'decline':
      m = {
        type: f.type === 'accept' ? 'runner.accept' : 'runner.decline',
        ...who,
        runId: f.runId as string,
        epoch: f.epoch as number,
      };
      break;
    case 'run_status':
      m = {
        type: 'runner.run_status',
        ...who,
        runId: f.runId as string,
        epoch: f.epoch as number,
        seq: f.seq as number,
        status: f.status as 'RUNNING',
        ...(typeof f.statusMessage === 'string' ? { statusMessage: f.statusMessage } : {}),
      };
      break;
    case 'metamorphed':
    case 'rebooted':
      m = {
        type: f.type === 'metamorphed' ? 'runner.metamorphed' : 'runner.rebooted',
        ...who,
        runId: f.runId as string,
        epoch: f.epoch as number,
        n: f.n as number,
      };
      break;
    case 'drained':
      m = { type: 'runner.drained', ...who };
      break;
    default:
      return; // optional frames this host did not list in `welcome`, and anything unknown
  }
  // the machine validates every field; a refusal goes back as an `error` frame, for the runner's log
  void host.dispatch(m).then((r) => {
    if (r.rejection && r.rejection.code !== 'internal_error') {
      conn.send(
        JSON.stringify({ type: 'error', code: r.rejection.code, message: r.rejection.message })
      );
    }
  });
}

function isObj(v: unknown): v is Record<string, unknown> {
  return typeof v === 'object' && v !== null && !Array.isArray(v);
}
