/**
 * One outbound WebSocket to the API, signed in on every connection (runner protocol v2):
 *   server `challenge {nonce}` -> runner `hello {signature, instanceId, capacity, leases, capabilities}` -> server `welcome`,
 * then `ping` every PING_INTERVAL_MS and `metrics` every METRICS_INTERVAL_MS. The API spreads queued runs over every
 * connected runner with free slots and memory (one VPS or many), so each machine reports its own capacity.
 *
 * Without a run manager (`RUNNER_SLOTS` 0, the default) this runs nothing: it reports `slots: 0`, so the scheduler
 * never offers it a run, and it declines any offer that arrives anyway. With one, capacity and leases are the run
 * manager's, offers go to it, and so do acks, aborts, revoked leases and drains. A socket with no frame from the API (pongs included) for three ping intervals is dropped
 * and reconnected, since a half-open connection would otherwise look alive. Reconnects back off with jitter; 429/503
 * honour Retry-After; a revoked runner or a bad key
 * (4401, 4403) stops it for good, since retrying can't help. HTTP 401/404 before the upgrade is retried slowly in the
 * process: it could be a proxy's, and exiting would only make Docker restart the runner in a loop.
 */
import { randomUUID } from 'node:crypto';
import {
  METRICS_INTERVAL_MS,
  PING_INTERVAL_MS,
  PROXY_GATEWAY_APIFY_CAPABILITY,
  PROXY_GATEWAY_CAPABILITY,
  parseWelcomeFeatures,
  type RunnerFeature,
} from '@crawlee-cloud/runner-protocol';
import WebSocket from 'ws';
import type { BucketHealth } from './bucket/selfTest.js';
import type { RunnerConfig } from './config.js';
import { signChallenge, type Identity } from './identity.js';
import type { RunManager } from './runManager.js';

import { retryAfterMs } from './retryAfter.js';

export { retryAfterMs };

/** Log frames wait while this much is queued on the socket. */
const CONGESTED_BYTES = 256 * 1024;

/**
 * `permanent`: the API's runner endpoint itself refused this runner over the WebSocket (4403 revoked, 4401 signature
 * refused). Plain HTTP answers before the upgrade (401/404) could come from a proxy in front, so they are never permanent.
 */
export type Stop = { fatal: true; reason: string; permanent: boolean };

export interface ConnectionDeps {
  WebSocketImpl?: typeof WebSocket;
  log?: (m: string) => void;
  /** Delays, injectable for tests. */
  backoff?: { baseMs: number; maxMs: number; slowMs: number };
  /** From the upgrade to `welcome`; the server's own limit for the hello is 10 s. */
  signInMs?: number;
  /** After `welcome`, how long without any frame from the API before the socket counts as dead (default 3 pings). */
  silenceMs?: number;
  pingMs?: number;
  metricsMs?: number;
  /** Executes runs; absent when this runner takes none. */
  runs?: RunManager;
  /** The runner's bucket health: its latest self-test result goes to hosts that list `bucket_self_test`. */
  bucket?: Pick<BucketHealth, 'latest' | 'onResult'>;
}

const FATAL_CLOSES = new Map([
  [4401, "the API refused this runner's signature (key changed or runner removed)"],
  [4403, 'this runner was revoked in the dashboard'],
]);
const SLOW_CLOSES = new Set([4423]); // account frozen: wait, an unfreeze lets it back in

export class RunnerConnection {
  readonly instanceId = randomUUID();
  private ws: WebSocket | null = null;
  private timers: NodeJS.Timeout[] = [];
  private retry: NodeJS.Timeout | null = null;
  private signIn: NodeJS.Timeout | null = null;
  private attempt = 0;
  private stopped = false;
  private connectedAt = 0;
  /** When the current socket last delivered a frame; the API answers every ping with a pong. */
  private lastFrameAt = 0;
  /** Bumped by every `drain` and `resume`: only the latest drain's wait may answer `drained`. */
  private drainGen = 0;
  private done!: (s: Stop | null) => void;
  readonly finished: Promise<Stop | null>;
  connected = false;
  /** What the host listed in this connection's `welcome`; empty until then, and again once the socket is gone. */
  private features = new Set<string>();

  constructor(
    private readonly cfg: RunnerConfig,
    private readonly id: Identity,
    private readonly deps: ConnectionDeps = {}
  ) {
    this.finished = new Promise((r) => (this.done = r));
    // frames from runs go out on whichever socket is signed in now; while there is none they are dropped, and
    // `resync` after the next welcome repeats the statuses
    deps.runs?.setSender((m) => {
      if (this.ws && this.connected) this.send(this.ws, m);
    });
    deps.runs?.setOptionalSender((feature, m) => this.sendOptional(feature, m));
    // each new self-test result goes out on the socket that is signed in now; a welcome sends the latest one
    deps.bucket?.onResult((r) => void this.sendOptional('bucket_self_test', { ...r }));
    // log output waits while the socket is down or has a lot queued (the API closes a socket that floods it)
    deps.runs?.setLink({
      connected: () => this.connected && this.ws?.readyState === WebSocket.OPEN,
      congested: () => (this.ws?.bufferedAmount ?? 0) > CONGESTED_BYTES,
      canSend: (feature) => this.canSend(feature),
    });
  }

  private get log() {
    return this.deps.log ?? ((m: string) => console.log(`${new Date().toISOString()} ${m}`));
  }

  get url(): string {
    const u = new URL('/runners/connect', this.cfg.apiUrl.replace(/^http/, 'ws'));
    u.searchParams.set('workspace', this.id.workspaceId);
    u.searchParams.set('runner', this.id.runnerId);
    return u.toString();
  }

  start(): Promise<Stop | null> {
    this.open();
    return this.finished;
  }

  /** Graceful stop (SIGTERM): close the socket and don't reconnect. */
  stop(): void {
    this.stopped = true;
    if (this.retry) clearTimeout(this.retry);
    this.clearTimers();
    this.ws?.close(1000, 'runner stopping');
    if (!this.ws || this.ws.readyState === WebSocket.CLOSED) this.done(null);
  }

  private capacity() {
    return this.deps.runs?.capacity() ?? { slots: 0, memoryMb: this.cfg.memoryMb };
  }

  private leases() {
    return this.deps.runs?.leases() ?? [];
  }

  private open(): void {
    if (this.stopped) return;
    const Impl = this.deps.WebSocketImpl ?? WebSocket;
    const ws = new Impl(this.url, {
      headers: this.cfg.accessHeaders,
      followRedirects: false,
      handshakeTimeout: 15_000,
    });
    this.ws = ws;
    let retryMs: number | null = null;
    let fatal: string | null = null;

    // ws's handshakeTimeout ends at the upgrade: a server that then never sends a challenge or a welcome would leave
    // the runner waiting forever, so the whole sign-in gets its own deadline (cleared on welcome)
    ws.on('open', () => {
      this.signIn = setTimeout(() => {
        this.log('no welcome from the API in time; reconnecting');
        ws.terminate();
      }, this.deps.signInMs ?? 30_000);
    });

    ws.on('unexpected-response', (_req, res) => {
      const s = res.statusCode ?? 0;
      const ra = retryAfterMs(res.headers['retry-after']);
      if (s >= 300 && s < 400)
        fatal = `the API redirected the connection (${s}). Behind Cloudflare Access, set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.`;
      else if (s === 401 || s === 404) {
        // could be a proxy's answer, so not permanent; exiting would only loop under Docker's restart policy
        this.log(
          `the API doesn't know this runner (${s}); it may have been removed. If so, stop this container and enroll again with a new token.`
        );
        retryMs = this.backoffCfg.slowMs;
      } else if (s === 403)
        retryMs = this.backoffCfg.slowMs; // account frozen, closed or suspended
      // honoured, but never below the normal first delay (no hot loop) nor above the slow retry (no stall)
      else if (ra !== null && ra > 0)
        retryMs = Math.min(Math.max(ra, this.backoffCfg.baseMs), this.backoffCfg.slowMs);
      this.log(`connection refused: HTTP ${s}`);
      res.resume();
      ws.terminate();
    });
    ws.on('error', (err) => this.log(`connection error: ${err.message}`));
    ws.on('message', (data: Buffer) => {
      this.lastFrameAt = Date.now(); // any frame, even one that isn't a message, shows the path is alive
      this.onMessage(ws, data.toString('utf8')); // ws hands text frames over as a Buffer
    });
    ws.on('close', (code, reason) => {
      this.clearSignIn();
      this.clearTimers();
      const was = this.connected;
      this.connected = false;
      this.features = new Set();
      if (this.ws === ws) this.ws = null;
      if (was) this.deps.runs?.onLinkDown();
      if (was) this.log(`disconnected (${code}${reason.length ? ` ${String(reason)}` : ''})`);
      const why = fatal ?? FATAL_CLOSES.get(code);
      if (why) {
        this.stopped = true;
        this.log(`stopping: ${why}`);
        return this.done({
          fatal: true,
          reason: why,
          permanent: fatal === null && FATAL_CLOSES.has(code),
        });
      }
      if (this.stopped) return this.done(null);
      // a connection that held a while resets the backoff
      if (was && Date.now() - this.connectedAt > 60_000) this.attempt = 0;
      this.schedule(SLOW_CLOSES.has(code) ? this.backoffCfg.slowMs : retryMs);
    });
  }

  private get backoffCfg() {
    return this.deps.backoff ?? { baseMs: 1_000, maxMs: 60_000, slowMs: 5 * 60_000 };
  }

  private schedule(fixedMs: number | null): void {
    const { baseMs, maxMs } = this.backoffCfg;
    const exp = Math.min(maxMs, baseMs * 2 ** this.attempt);
    const ms = fixedMs ?? Math.round(exp * (0.8 + Math.random() * 0.4)); // ±20% so many runners don't reconnect in step
    this.attempt += 1;
    this.log(`reconnecting in ${Math.round(ms / 1000)} s`);
    this.retry = setTimeout(() => this.open(), ms);
  }

  /** True when this connection is up and its host listed `feature` in `welcome`. */
  canSend(feature: RunnerFeature): boolean {
    return this.connected && this.features.has(feature);
  }

  /** Sends an optional frame; dropped unless the host listed its feature (older hosts never see it). */
  sendOptional(feature: RunnerFeature, m: Record<string, unknown>): boolean {
    if (!this.ws || !this.canSend(feature) || this.ws.readyState !== WebSocket.OPEN) return false;
    this.send(this.ws, m);
    return true;
  }

  private send(ws: WebSocket, m: Record<string, unknown>): void {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(m));
  }

  private onMessage(ws: WebSocket, text: string): void {
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      return;
    }
    // `null`, numbers and arrays are valid JSON but not messages
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return;
    const m = parsed as Record<string, unknown>;
    switch (m.type) {
      case 'challenge':
        if (typeof m.nonce !== 'string') return;
        this.send(ws, {
          type: 'hello',
          signature: signChallenge(this.id, m.nonce),
          instanceId: this.instanceId,
          capacity: this.capacity(),
          leases: this.leases(),
          // shown to the account's users so they can see what this machine may run; the API never changes it
          allowedImages: this.cfg.allowedImages.map((p) => p.source),
          // the API sends upstream proxy mode only to runners that say they run the gateway
          capabilities: {
            [PROXY_GATEWAY_CAPABILITY]: true,
            [PROXY_GATEWAY_APIFY_CAPABILITY]: true,
            // the control plane may change a running run: another Actor in its slot, or a restart of its container
            metamorph: true,
            reboot: true,
          },
        });
        return;
      case 'welcome':
        this.clearSignIn();
        this.connected = true;
        // read afresh on every connection; a malformed list is dropped, not fatal
        this.features = new Set(parseWelcomeFeatures(m.features) ?? []);
        this.connectedAt = Date.now();
        this.log(`connected as runner ${this.id.runnerId}`);
        this.lastFrameAt = Date.now();
        this.timers.push(
          setInterval(() => {
            // a half-open socket (a NAT or load balancer dropped it without a FIN) still accepts writes, so only the
            // missing pongs show it: give up on it and reconnect instead of waiting out the kernel's retransmits
            const silence = this.deps.silenceMs ?? 3 * PING_INTERVAL_MS;
            if (Date.now() - this.lastFrameAt > silence) {
              this.log(`no frame from the API in ${Math.round(silence / 1000)} s; reconnecting`);
              ws.terminate();
              return;
            }
            this.send(ws, { type: 'ping' });
          }, this.deps.pingMs ?? PING_INTERVAL_MS)
        );
        this.timers.push(
          setInterval(() => {
            this.send(ws, { type: 'metrics', capacity: this.capacity(), leases: this.leases() });
            // a metrics frame that went out renews the leases it lists (see the README: lease deadline)
            if (ws.readyState === WebSocket.OPEN) this.deps.runs?.renewed();
          }, this.deps.metricsMs ?? METRICS_INTERVAL_MS)
        );
        this.deps.runs?.renewed(); // the API took the hello: it holds our leases
        this.deps.runs?.resync();
        {
          const latest = this.deps.bucket?.latest();
          if (latest) this.sendOptional('bucket_self_test', { ...latest });
        }
        return;
      case 'offer':
        if (this.deps.runs) return this.deps.runs.onOffer(m);
        // never expected (slots: 0); answer at once so the run goes to another runner without waiting out the offer
        if (typeof m.runId === 'string' && typeof m.epoch === 'number')
          this.send(ws, { type: 'decline', runId: m.runId, epoch: m.epoch });
        return;
      case 'segment_upload_url':
      case 'segment_reported':
        return this.deps.runs?.onUploadFrame(m);
      case 'metamorph':
        return this.deps.runs?.onMetamorph(m);
      case 'reboot':
        return this.deps.runs?.onReboot(m);
      case 'ack':
        if (typeof m.runId === 'string' && typeof m.seq === 'number')
          this.deps.runs?.onAck(m.runId, m.seq);
        return;
      case 'abort':
        if (typeof m.runId === 'string' && typeof m.epoch === 'number')
          this.deps.runs?.onAbort(m.runId, m.epoch);
        return;
      case 'lease_revoked':
        if (typeof m.runId === 'string' && typeof m.epoch === 'number')
          this.deps.runs?.onRevoked(m.runId, m.epoch);
        return;
      case 'resume':
        this.drainGen += 1; // a drain still waiting for its runs to end is called off
        this.deps.runs?.setDraining(false);
        return;
      case 'drain': {
        // `drained` once every run has finished; with none, at once. A repeated drain replaces the earlier wait, so
        // one `drained` goes out, and none after a `resume`.
        const runs = this.deps.runs;
        if (!runs) return this.send(ws, { type: 'drained' });
        const gen = ++this.drainGen;
        runs.setDraining(true);
        void runs.idle().then(() => {
          if (this.ws === ws && this.drainGen === gen) this.send(ws, { type: 'drained' });
        });
        return;
      }
      case 'error':
        if (m.code === 'backpressure') this.deps.runs?.onBackpressure();
        // an answer to a segment request names the run and the seq: the run's uploader takes it. Only the code is
        // logged for it, never the host's text.
        if (typeof m.seq === 'number' && typeof m.runId === 'string') {
          this.deps.runs?.onUploadFrame(m);
          this.log(
            `API error: ${typeof m.code === 'string' && /^[a-z0-9_]{1,64}$/.test(m.code) ? m.code : 'invalid'}`
          );
          return;
        }
        this.log(
          `API error: ${typeof m.code === 'string' ? m.code : ''} ${typeof m.message === 'string' ? m.message : ''}`.trim()
        );
        return;
      default:
        return; // pong, queue_opened: nothing to do
    }
  }

  private clearSignIn(): void {
    if (this.signIn) clearTimeout(this.signIn);
    this.signIn = null;
  }

  private clearTimers(): void {
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
  }
}
