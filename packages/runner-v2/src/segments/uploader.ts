/**
 * The upload pipeline of one run and epoch: an encoded segment goes to a host as `segment_upload`, to the granted
 * URL as a PUT, and back to the host as `segment_report`; only a `segment_reported` counts as stored.
 *
 * One grant at a time, so answers need no reordering and the host's cap of open grants is never reached. Every request
 * uses a fresh seq above every seq this run and epoch ever sent (the seq store keeps that across restarts), because
 * a refusal never says what the host's high mark is. The class knows nothing of sockets: frames go out through
 * `send`, come in through `onFrame`.
 */
import {
  MAX_SEGMENT_SEQ,
  MAX_UPLOAD_KEY_LENGTH,
  RUNNER_FRAME_CAP_BYTES,
  classifyUploadError,
  parseSegmentReported,
  parseSegmentUploadUrl,
  parseUploadError,
  validateSegmentReport,
  validateSegmentUpload,
  type SegmentReport,
  type SegmentUploadUrl,
} from '@crawlee-cloud/runner-protocol';
import type { EncodedSegment } from './format.js';
import type { PutRequest, PutResult } from './put.js';
import { SeqExhausted, type SeqStore } from './seqStore.js';

/** The host's grant lifetime (control plane TTL), the most a granted `expiresAt` is believed. */
export const GRANT_TTL_MS = 300_000;
/** A grant stays reportable this long after it expires. */
export const REPORT_WINDOW_MS = 600_000;
/** Taken off the local deadline to tolerate clock skew. */
export const DEADLINE_MARGIN_MS = 15_000;
export const ANSWER_TIMEOUT_MS = 30_000;
/** Retry-later refusals for this long, then permanent with the last code. */
export const UPLOAD_GIVE_UP_MS = 600_000;
const RETRY_LATER_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
const PUT_BACKOFF_MAX_MS = 30_000;
/** Fresh-seq retries caused by anything else the data host says; a hostile or broken host cannot loop us forever. */
const MAX_PUT_BUMPS = 8;
const MAX_BAD_BODY = 2;

export type UploadOutcome =
  | { ok: true; seq: number; key: string; firstItem: number; itemCount: number; created: boolean }
  | { ok: false; leaseLost: true }
  | { ok: false; code: string };

export interface UploaderDeps {
  runId: string;
  epoch: number;
  datasetId: string;
  store: SeqStore;
  /** Queue the frame on the connection; false when it could not be sent. */
  send(frame: Record<string, unknown>): boolean;
  /** Connected, and the host listed `segment_upload`. */
  canSend(): boolean;
  put(req: PutRequest): Promise<PutResult>;
  now(): number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** From the runner's own config; tests only. Passed to the grant check. */
  allowLoopbackHttp?: boolean;
  answerTimeoutMs?: number;
}

export function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const t = setTimeout(done, ms);
    function done(): void {
      signal?.removeEventListener('abort', done);
      clearTimeout(t);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

type Answer =
  | { kind: 'grant'; grant: SegmentUploadUrl }
  | { kind: 'bad_grant' }
  | { kind: 'reported'; created: boolean; firstItem: number; itemCount: number }
  | { kind: 'error'; code: string }
  | { kind: 'timeout' }
  | { kind: 'lost' };

interface Pending {
  phase: 'grant' | 'report';
  seq: number;
  bytes: number;
  key?: string;
  resolve(a: Answer): void;
}

class LeaseLost extends Error {}
class Permanent extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
/** Abandon this seq and start over with a fresh one. */
class Restart extends Error {}

export class SegmentUploader {
  private pending: Pending | null = null;
  private dead = false;
  /** Time spent waiting for a connection; not counted against the give-up timer. */
  private pausedMs = 0;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(private readonly d: UploaderDeps) {}

  /** Uploads run one after another: a second call waits for the first. */
  upload(segment: EncodedSegment): Promise<UploadOutcome> {
    const run = this.queue.then(() => this.uploadOne(segment));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** The connection dropped: whatever answer is awaited is lost. */
  onDisconnect(): void {
    this.settle({ kind: 'lost' });
  }

  /** Feed every inbound frame; those that do not answer the one pending request are dropped. */
  onFrame(m: unknown): void {
    const p = this.pending;
    if (!p || typeof m !== 'object' || m === null) return;
    const type = (m as { type?: unknown }).type;
    if (type === 'error') {
      const e = parseUploadError(m);
      if (e && e.seq === p.seq && (e.runId === null || e.runId === this.d.runId))
        this.settle({ kind: 'error', code: e.code });
      return;
    }
    if (p.phase === 'grant' && type === 'segment_upload_url') {
      const o = m as { runId?: unknown; epoch?: unknown; seq?: unknown };
      if (o.runId !== this.d.runId || o.epoch !== this.d.epoch || o.seq !== p.seq) return;
      const r = parseSegmentUploadUrl(m, {
        runId: this.d.runId,
        epoch: this.d.epoch,
        datasetId: this.d.datasetId,
        seq: p.seq,
        bytes: p.bytes,
        allowLoopbackHttp: this.d.allowLoopbackHttp === true,
      });
      this.settle(r.ok ? { kind: 'grant', grant: r.value } : { kind: 'bad_grant' });
      return;
    }
    if (p.phase === 'report' && type === 'segment_reported') {
      const r = parseSegmentReported(m, {
        runId: this.d.runId,
        epoch: this.d.epoch,
        seq: p.seq,
        key: p.key as string,
      });
      if (r.ok)
        this.settle({
          kind: 'reported',
          created: r.value.created,
          firstItem: r.value.firstItem,
          itemCount: r.value.itemCount,
        });
    }
  }

  /** The run is forgotten: drop its seq file. */
  forget(): Promise<void> {
    return this.d.store.remove();
  }

  private settle(a: Answer): void {
    const p = this.pending;
    if (!p) return;
    this.pending = null;
    p.resolve(a);
  }

  private async exchange(
    frame: Record<string, unknown>,
    p: Omit<Pending, 'resolve'>
  ): Promise<Answer> {
    const ac = new AbortController();
    const answer = new Promise<Answer>((resolve) => {
      this.pending = { ...p, resolve };
    });
    const timer = this.d
      .sleep(this.d.answerTimeoutMs ?? ANSWER_TIMEOUT_MS, ac.signal)
      .then((): Answer => ({ kind: 'timeout' }));
    if (!this.d.send(frame)) this.settle({ kind: 'lost' });
    const a = await Promise.race([answer, timer]);
    ac.abort();
    this.pending = null;
    return a;
  }

  /** Waits for a connection without counting the wait against the give-up timer. */
  private async connected(): Promise<void> {
    if (this.d.canSend()) return;
    const from = this.d.now();
    while (!this.d.canSend()) await this.d.sleep(1_000);
    this.pausedMs += Math.max(0, this.d.now() - from);
  }

  private async uploadOne(seg: EncodedSegment): Promise<UploadOutcome> {
    if (this.dead) return { ok: false, leaseLost: true };
    const d = this.d;
    // the frame cap is checked up front with the longest key and seq a host can grant
    const probe: SegmentReport = {
      type: 'segment_report',
      runId: d.runId,
      epoch: d.epoch,
      datasetId: d.datasetId,
      seq: MAX_SEGMENT_SEQ,
      key: 'k'.repeat(MAX_UPLOAD_KEY_LENGTH),
      itemCount: seg.itemCount,
      bytes: seg.bytes.length,
      blocks: seg.blocks,
    };
    const v = validateSegmentReport(probe);
    if (!v.ok) return { ok: false, code: 'invalid_report' };
    if (Buffer.byteLength(JSON.stringify(probe)) > RUNNER_FRAME_CAP_BYTES)
      return { ok: false, code: 'frame_too_large' };

    let giveUpFrom: number | null = null;
    let giveUpPaused = 0;
    let retryLaterCount = 0;
    let badBody = 0;
    let putBumps = 0;
    try {
      for (;;) {
        await this.connected();
        try {
          return await this.attempt(seg, {
            retryLater: async (code) => {
              const now = d.now();
              if (giveUpFrom === null) {
                giveUpFrom = now;
                giveUpPaused = this.pausedMs;
              }
              if (now - giveUpFrom - (this.pausedMs - giveUpPaused) >= UPLOAD_GIVE_UP_MS)
                throw new Permanent(code);
              const wait =
                RETRY_LATER_BACKOFF_MS[
                  Math.min(retryLaterCount, RETRY_LATER_BACKOFF_MS.length - 1)
                ]!;
              retryLaterCount++;
              await d.sleep(wait);
              throw new Restart();
            },
            badBody: () => {
              if (++badBody >= MAX_BAD_BODY) throw new Permanent('bad_body');
            },
            putBump: () => {
              if (++putBumps > MAX_PUT_BUMPS) throw new Permanent('put_failed');
            },
            granted: () => {
              retryLaterCount = 0;
              giveUpFrom = null;
            },
          });
        } catch (e) {
          if (e instanceof Restart) continue;
          throw e;
        }
      }
    } catch (e) {
      if (e instanceof LeaseLost) {
        this.dead = true;
        return { ok: false, leaseLost: true };
      }
      if (e instanceof Permanent) return { ok: false, code: e.code };
      if (e instanceof SeqExhausted) return { ok: false, code: 'seq_exhausted' };
      throw e;
    }
  }

  /** Classifies a host refusal: returns normally for `bump`, throws for the rest. */
  private async refusal(code: string, retryLater: (c: string) => Promise<never>): Promise<never> {
    switch (classifyUploadError(code)) {
      case 'bump':
        if (code === 'stale_seq') this.d.store.escalate();
        throw new Restart();
      case 'retry_later':
        return retryLater(code);
      case 'lease_lost':
        throw new LeaseLost();
      default:
        throw new Permanent(code);
    }
  }

  private async attempt(
    seg: EncodedSegment,
    h: {
      retryLater(code: string): Promise<never>;
      badBody(): void;
      putBump(): void;
      granted(): void;
    }
  ): Promise<UploadOutcome> {
    const d = this.d;
    const seq = await d.store.next();
    const req = validateSegmentUpload({
      type: 'segment_upload',
      runId: d.runId,
      epoch: d.epoch,
      datasetId: d.datasetId,
      seq,
      bytes: seg.bytes.length,
      sha256: seg.sha256,
    });
    if (!req.ok) throw new Permanent('invalid_upload');
    const a = await this.exchange(req.value as unknown as Record<string, unknown>, {
      phase: 'grant',
      seq,
      bytes: seg.bytes.length,
    });
    if (a.kind === 'timeout' || a.kind === 'lost') throw new Restart();
    if (a.kind === 'bad_grant') throw new Permanent('invalid_grant');
    if (a.kind === 'error') return this.refusal(a.code, h.retryLater);
    if (a.kind !== 'grant') throw new Restart();
    d.store.settle();
    h.granted();
    const grant = a.grant;
    const receivedAt = d.now();
    const lifetime = Math.min(Math.max(grant.expiresAt - receivedAt, 0), GRANT_TTL_MS);
    const deadline = receivedAt + lifetime - DEADLINE_MARGIN_MS;

    // PUT
    for (let attempt = 0; ; attempt++) {
      if (d.now() >= deadline) throw new Restart();
      const r = await d.put({ url: grant.url, headers: grant.headers, body: seg.bytes });
      if (r.kind === 'refused') throw new Permanent('refused_address');
      if (r.kind === 'network' || r.status === 500 || r.status === 503) {
        const backoff = Math.min(
          Math.max(r.kind === 'status' ? (r.retryAfterMs ?? 0) : 0, 1_000 * 2 ** attempt),
          PUT_BACKOFF_MAX_MS
        );
        if (d.now() + backoff >= deadline) {
          await d.sleep(Math.max(0, deadline - d.now()));
          throw new Restart();
        }
        await d.sleep(backoff);
        continue;
      }
      if (r.status === 201 || r.status === 409) break;
      if (r.status === 400) {
        h.badBody();
        throw new Restart();
      }
      if (r.status === 411) throw new Permanent('length_required');
      // 403 (invalid or expired link), any redirect, anything else: a fresh seq
      h.putBump();
      throw new Restart();
    }

    // report
    const reportBy = deadline + REPORT_WINDOW_MS;
    const report = validateSegmentReport({
      type: 'segment_report',
      runId: d.runId,
      epoch: d.epoch,
      datasetId: d.datasetId,
      seq,
      key: grant.key,
      itemCount: seg.itemCount,
      bytes: seg.bytes.length,
      blocks: seg.blocks,
    });
    if (!report.ok) throw new Permanent('invalid_report');
    if (Buffer.byteLength(JSON.stringify(report.value)) > RUNNER_FRAME_CAP_BYTES)
      throw new Permanent('frame_too_large');
    for (;;) {
      if (d.now() >= reportBy) throw new Restart();
      await this.connected();
      const ans = await this.exchange(report.value as unknown as Record<string, unknown>, {
        phase: 'report',
        seq,
        bytes: seg.bytes.length,
        key: grant.key,
      });
      if (ans.kind === 'timeout' || ans.kind === 'lost') continue;
      if (ans.kind === 'reported')
        return {
          ok: true,
          seq,
          key: grant.key,
          firstItem: ans.firstItem,
          itemCount: ans.itemCount,
          created: ans.created,
        };
      if (ans.kind === 'error') return this.refusal(ans.code, h.retryLater);
      throw new Restart();
    }
  }
}
