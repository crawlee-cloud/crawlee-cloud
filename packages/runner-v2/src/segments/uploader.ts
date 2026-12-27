/**
 * The upload pipeline of one run and epoch: an encoded segment goes to a host as `segment_upload`, to the granted
 * URL as a PUT, and back to the host as `segment_report`; only a `segment_reported` counts as stored.
 *
 * One grant at a time, so answers need no reordering and the host's cap of open grants is never reached by a healthy
 * runner. Every request uses a fresh seq above every seq this run and epoch ever sent (the seq store keeps that across
 * restarts), because a refusal never says what the host's high mark is. The class knows nothing of sockets: frames go
 * out through `send`, come in through `onFrame`.
 *
 * Nothing here loops without waiting. Every fresh start of a segment (a `Restart`) counts against one budget per
 * segment, a grant does not reset it, and waits at least a second; once a segment has used 20 restarts or 30 minutes
 * of connected time it is given up with `gave_up`. A report that was sent is sent again until the host answers, but
 * only for 20 consecutive timeouts or losses with no answer; then the upload ends with `report_timeout` (the segment
 * is never uploaded again).
 */
import {
  MAX_SEGMENT_SEQ,
  MAX_UPLOAD_KEY_LENGTH,
  RUNNER_FRAME_CAP_BYTES,
  segmentKey,
  classifyUploadError,
  parseSegmentReported,
  parseSegmentUploadUrl,
  parseUploadError,
  validateSegmentReport,
  validateSegmentUpload,
  type SegmentReport,
  type SegmentUploadUrl,
} from '@crawlee-cloud/runner-protocol';
import { BucketError } from '../bucket/client.js';
import type { EncodedSegment } from './format.js';
import type { PutRequest, PutResult } from './put.js';
import { SeqExhausted, type SeqStore } from './seqStore.js';

/** The host's grant lifetime (control plane TTL): the URL's life is this long from receipt, whatever the host's clock says. */
export const GRANT_TTL_MS = 300_000;
/** A grant stays reportable this long after it expires. */
export const REPORT_WINDOW_MS = 600_000;
/** Taken off the local deadline to tolerate latency and clock skew. */
export const DEADLINE_MARGIN_MS = 15_000;
export const ANSWER_TIMEOUT_MS = 30_000;
/** Retry-later refusals for this long, then permanent with the last code. */
export const UPLOAD_GIVE_UP_MS = 600_000;
/** Fresh starts one segment may use, whatever a grant does in between. */
export const SEGMENT_MAX_RESTARTS = 20;
/** Connected time one segment may use before it is given up. */
export const SEGMENT_MAX_ELAPSED_MS = 1_800_000;
/** Default wall-clock limit of one PUT attempt. */
export const PUT_TIMEOUT_MS = 120_000;
const RETRY_LATER_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 60_000];
/** Slots free up slowly (a grant is open for 15 minutes), so waiting for one backs off further. */
const TOO_MANY_BACKOFF_MS = [5_000, 10_000, 20_000, 40_000, 80_000, 120_000];
const PUT_BACKOFF_MAX_MS = 30_000;
const RESTART_BACKOFF_MIN_MS = 1_000;
const RESTART_BACKOFF_MAX_MS = 60_000;
const SEND_BACKOFF_MAX_MS = 30_000;
/** A grant the host may still count as open: its URL life plus the report window. */
const OPEN_GRANT_MS = GRANT_TTL_MS + REPORT_WINDOW_MS;
const OPEN_GRANT_MARGIN_MS = 10_000;
/** Fresh-seq retries caused by anything else the data host says; a hostile or broken host cannot loop us forever. */
const MAX_PUT_BUMPS = 8;
/** Consecutive report timeouts or losses, with no answer from the host, before the upload ends with `report_timeout`. */
export const MAX_SILENT_REPORTS = 20;
const MAX_BAD_BODY = 2;

export type UploadOutcome =
  | { ok: true; seq: number; key: string; firstItem: number; itemCount: number; created: boolean }
  | { ok: false; leaseLost: true }
  | { ok: false; code: string };

/** The runner's own bucket as a write target (linked and private storage). */
export interface BucketTarget {
  put(
    key: string,
    body: Buffer,
    contentType: string,
    opts?: { signal?: AbortSignal; timeoutMs?: number }
  ): Promise<void>;
  /** A permanent bucket error met on the write path (`access_denied`, `no_such_bucket`, `redirect`, `bad_endpoint`). */
  onPermanent?(code: string): void;
}

/** Content type of a segment object written to the runner's bucket. */
export const BUCKET_CONTENT_TYPE = 'application/x-ndjson';
/** Bucket errors that need the bucket's setup looked at, not a retry. */
const BUCKET_SETUP_CODES = new Set(['access_denied', 'no_such_bucket', 'redirect', 'bad_endpoint']);

export interface UploaderDeps {
  runId: string;
  epoch: number;
  datasetId: string;
  /** The runner's workspace: the first part of every key the host may grant. */
  workspaceId: string;
  store: SeqStore;
  /** Queue the frame on the connection; false when it could not be sent. */
  send(frame: Record<string, unknown>): boolean;
  /** Connected, and the host listed `segment_upload`. */
  canSend(): boolean;
  put(req: PutRequest): Promise<PutResult>;
  /**
   * Set for the whole run when its storage is `linked` or `private`: the segment is written to this bucket under the
   * granted key and the grant's URL and headers are ignored. Chosen once, never switched, no fallback to the URL.
   */
  bucket?: BucketTarget;
  now(): number;
  /** Resolves after `ms`, or at once when `signal` aborts. */
  sleep(ms: number, signal?: AbortSignal): Promise<void>;
  /** From the runner's own config; tests only. Passed to the grant check. */
  allowLoopbackHttp?: boolean;
  answerTimeoutMs?: number;
  /** Upper bound of one PUT attempt; the attempt gets the lesser of this and the time left on the grant. */
  putTimeoutMs?: number;
  /** Default `RUNNER_FRAME_CAP_BYTES`. */
  frameCapBytes?: number;
  /** Aborting it is `close()`. */
  signal?: AbortSignal;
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
  | { kind: 'lost' }
  /** `send` refused the frame although `canSend` said yes. */
  | { kind: 'unsent' }
  | { kind: 'closed' };

interface Pending {
  phase: 'grant' | 'report';
  seq: number;
  bytes: number;
  key?: string;
  resolve(a: Answer): void;
}

class LeaseLost extends Error {}
class Closed extends Error {}
class Permanent extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}
/** Abandon this seq and start over with a fresh one. Counts against the segment's budget. */
class Restart extends Error {
  /** The caller already waited for its own reason; no minimum backoff on top. */
  constructor(readonly waited = false) {
    super('restart');
  }
}

export class SegmentUploader {
  private pending: Pending | null = null;
  private dead = false;
  private closed = false;
  private readonly closeAc = new AbortController();
  /** Time spent waiting for a connection; not counted against the give-up timers. */
  private pausedMs = 0;
  private queue: Promise<unknown> = Promise.resolve();
  /** Grants this runner asked for and never saw reported: seq to the time it was asked. The host may still count them. */
  private readonly openGrants = new Map<number, number>();

  constructor(private readonly d: UploaderDeps) {
    if (d.signal?.aborted) this.close();
    else d.signal?.addEventListener('abort', () => this.close(), { once: true });
  }

  /** Uploads run one after another: a second call waits for the first. */
  upload(segment: EncodedSegment): Promise<UploadOutcome> {
    const run = this.queue.then(() => this.uploadOne(segment));
    this.queue = run.catch(() => undefined);
    return run;
  }

  /** Stop: a pending or queued `upload()` settles `{ ok: false, code: 'closed' }`, polling and waiting end. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.closeAc.abort();
    this.settle({ kind: 'closed' });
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
      // an error frame names a runId and a seq but no epoch; the runId must be ours, so a frame without one (or from a
      // log line) never answers an upload
      const e = parseUploadError(m);
      if (e && e.seq === p.seq && e.runId === this.d.runId)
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

  private checkOpen(): void {
    if (this.closed) throw new Closed();
  }

  /** A wait that `close()` cuts short. */
  private async wait(ms: number): Promise<void> {
    await this.d.sleep(ms, this.closeAc.signal);
    this.checkOpen();
  }

  private async exchange(
    frame: Record<string, unknown>,
    p: Omit<Pending, 'resolve'>
  ): Promise<Answer> {
    this.checkOpen();
    const ac = new AbortController();
    const answer = new Promise<Answer>((resolve) => {
      this.pending = { ...p, resolve };
    });
    const timer = this.d
      .sleep(this.d.answerTimeoutMs ?? ANSWER_TIMEOUT_MS, ac.signal)
      .then((): Answer => ({ kind: 'timeout' }));
    if (!this.d.send(frame)) this.settle({ kind: 'unsent' });
    const a = await Promise.race([answer, timer]);
    ac.abort();
    this.pending = null;
    return a;
  }

  /** Waits for a connection without counting the wait against the give-up timers. */
  private async connected(): Promise<void> {
    this.checkOpen();
    if (this.d.canSend()) return;
    const from = this.d.now();
    while (!this.closed && !this.d.canSend()) await this.d.sleep(1_000, this.closeAc.signal);
    this.pausedMs += Math.max(0, this.d.now() - from);
    this.checkOpen();
  }

  /** The time until the host can no longer count a grant of ours as open, or null when none of them can be. */
  private ownGrantsFreeAt(): number | null {
    const now = this.d.now();
    let oldest: number | null = null;
    for (const [seq, at] of this.openGrants) {
      const until = at + OPEN_GRANT_MS + OPEN_GRANT_MARGIN_MS;
      if (until <= now) this.openGrants.delete(seq);
      else if (oldest === null || until < oldest) oldest = until;
    }
    return oldest;
  }

  private async uploadOne(seg: EncodedSegment): Promise<UploadOutcome> {
    if (this.closed) return { ok: false, code: 'closed' };
    if (this.dead) return { ok: false, leaseLost: true };
    const d = this.d;
    const cap = Math.min(d.frameCapBytes ?? RUNNER_FRAME_CAP_BYTES, RUNNER_FRAME_CAP_BYTES);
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
    if (Buffer.byteLength(JSON.stringify(probe)) > cap)
      return { ok: false, code: 'frame_too_large' };

    // one budget for the whole segment: a grant does not reset it, only the segment being reported ends it
    const startedAt = d.now();
    const pausedAtStart = this.pausedMs;
    let restarts = 0;
    let giveUpFrom: number | null = null;
    let giveUpPaused = 0;
    let retryLaterCount = 0;
    let badBody = 0;
    let putBumps = 0;
    try {
      for (;;) {
        await this.connected();
        try {
          return await this.attempt(seg, cap, {
            retryLater: async (code) => {
              const now = d.now();
              if (giveUpFrom === null) {
                giveUpFrom = now;
                giveUpPaused = this.pausedMs;
              }
              // grants of ours the host may still count: wait for the oldest to lapse rather than give up before it does
              const tooMany = code === 'too_many_uploads';
              const freeAt = tooMany ? this.ownGrantsFreeAt() : null;
              // The host counts an open grant for 15 minutes, and a grant this process does not know of (a predecessor
              // that crashed, an answer that came late) is not in the local list. So too_many_uploads is never
              // permanent before that long has passed since its first refusal, whatever the list says.
              const limit = tooMany ? OPEN_GRANT_MS + OPEN_GRANT_MARGIN_MS : UPLOAD_GIVE_UP_MS;
              if (now - giveUpFrom - (this.pausedMs - giveUpPaused) >= limit && freeAt === null)
                throw new Permanent(code);
              const steps = tooMany ? TOO_MANY_BACKOFF_MS : RETRY_LATER_BACKOFF_MS;
              let wait = steps[Math.min(retryLaterCount, steps.length - 1)]!;
              retryLaterCount++;
              if (freeAt !== null) wait = Math.max(wait, freeAt - now);
              await this.wait(wait);
              throw new Restart(true);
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
          if (!(e instanceof Restart)) throw e;
          restarts++;
          const spent = d.now() - startedAt - (this.pausedMs - pausedAtStart);
          if (restarts > SEGMENT_MAX_RESTARTS || spent >= SEGMENT_MAX_ELAPSED_MS)
            throw new Permanent('gave_up');
          if (!e.waited)
            await this.wait(
              Math.min(RESTART_BACKOFF_MIN_MS * 2 ** (restarts - 1), RESTART_BACKOFF_MAX_MS)
            );
        }
      }
    } catch (e) {
      if (e instanceof LeaseLost) {
        this.dead = true;
        return { ok: false, leaseLost: true };
      }
      if (e instanceof Closed) return { ok: false, code: 'closed' };
      if (e instanceof Permanent) return { ok: false, code: e.code };
      if (e instanceof SeqExhausted) return { ok: false, code: 'seq_exhausted' };
      throw e;
    }
  }

  /**
   * One write to the runner's bucket, as a `PutResult`: 201 stored, `network` for what is worth trying again
   * (timeout, transport, 5xx, 429). Anything else is permanent and ends the upload with the bucket's error code.
   */
  private async bucketPut(
    b: BucketTarget,
    key: string,
    body: Buffer,
    timeoutMs: number
  ): Promise<PutResult> {
    try {
      // the close signal and the grant's deadline end a slow write too
      await b.put(key, body, BUCKET_CONTENT_TYPE, { signal: this.closeAc.signal, timeoutMs });
      return { kind: 'status', status: 201, retryAfterMs: null };
    } catch (e) {
      if (!(e instanceof BucketError)) throw new Permanent('bucket_error');
      const retry =
        e.code === 'timeout' ||
        e.code === 'network_error' ||
        (e.code === 'put_failed' && (e.status === null || e.status >= 500 || e.status === 429));
      if (retry) return { kind: 'network' };
      if (BUCKET_SETUP_CODES.has(e.code)) {
        try {
          b.onPermanent?.(e.code);
        } catch {
          // a hook of the owner must not change the outcome
        }
      }
      // only the client's own key guard (no HTTP status) is a bad key; a store that answers 400 failed the write
      throw new Permanent(
        e.code === 'bad_request' && e.status === null
          ? 'bad_key'
          : e.code === 'bad_request'
            ? 'put_failed'
            : e.code
      );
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
    cap: number,
    h: {
      retryLater(code: string): Promise<never>;
      badBody(): void;
      putBump(): void;
      granted(): void;
    }
  ): Promise<UploadOutcome> {
    const d = this.d;
    let seq: number;
    try {
      seq = await d.store.next();
    } catch (e) {
      if (e instanceof SeqExhausted) throw e;
      // the counter cannot be made durable: sending a seq that might be sent again after a restart is not an option
      throw new Permanent('seq_store');
    }
    this.checkOpen();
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
    const askedAt = d.now();
    const a = await this.exchange(req.value as unknown as Record<string, unknown>, {
      phase: 'grant',
      seq,
      bytes: seg.bytes.length,
    });
    // unless the host said no, it may have granted: it counts the grant until the report window closes
    if (a.kind !== 'error' && a.kind !== 'unsent') this.openGrants.set(seq, askedAt);
    if (a.kind === 'closed') throw new Closed();
    if (a.kind === 'timeout' || a.kind === 'lost' || a.kind === 'unsent') throw new Restart();
    if (a.kind === 'bad_grant') throw new Permanent('invalid_grant');
    if (a.kind === 'error') return this.refusal(a.code, h.retryLater);
    if (a.kind !== 'grant') throw new Restart();
    d.store.settle();
    h.granted();
    const grant = a.grant;
    // a host decides where a segment goes, but only inside this run's own prefix: nothing is written anywhere else
    if (
      grant.key !==
      segmentKey({
        workspaceId: d.workspaceId,
        datasetId: d.datasetId,
        runId: d.runId,
        epoch: d.epoch,
        seq,
      })
    )
      throw new Permanent('invalid_grant');
    const receivedAt = d.now();
    // The frame carries no issue time and the host's clock may be skewed. The host's lifetime counts from when it
    // answered, which is not later than receipt and not earlier than the request, so it is counted from the request.
    // A late answer shortens it (expiresAt - receipt) when that is plausible (a minute or more); a value that is not
    // (clock skew) is replaced by the fixed lifetime.
    const left = grant.expiresAt - receivedAt;
    const life = left >= 60_000 ? Math.min(GRANT_TTL_MS, left) : GRANT_TTL_MS;
    const deadline = askedAt + life - DEADLINE_MARGIN_MS;

    // PUT
    for (let attempt = 0; ; attempt++) {
      this.checkOpen();
      if (d.now() >= deadline) throw new Restart();
      const r = d.bucket
        ? await this.bucketPut(
            d.bucket,
            grant.key,
            seg.bytes,
            Math.max(1, Math.min(d.putTimeoutMs ?? PUT_TIMEOUT_MS, deadline - d.now()))
          )
        : await d.put({
            url: grant.url,
            headers: grant.headers,
            body: seg.bytes,
            timeoutMs: Math.max(1, Math.min(d.putTimeoutMs ?? PUT_TIMEOUT_MS, deadline - d.now())),
            signal: this.closeAc.signal,
          });
      this.checkOpen();
      if (r.kind === 'refused') throw new Permanent('refused_address');
      if (r.kind === 'network' || r.status === 500 || r.status === 503) {
        const backoff = Math.min(
          Math.max(r.kind === 'status' ? (r.retryAfterMs ?? 0) : 0, 1_000 * 2 ** attempt),
          PUT_BACKOFF_MAX_MS
        );
        if (d.now() + backoff >= deadline) {
          await this.wait(Math.max(0, deadline - d.now()));
          throw new Restart();
        }
        await this.wait(backoff);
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
    if (Buffer.byteLength(JSON.stringify(report.value)) > cap)
      throw new Permanent('frame_too_large');
    // Once a report frame went out, the same report is sent again until the host answers: a second upload would store
    // the segment twice. Only an explicit refusal (grant_expired) starts over. The report window decides only before
    // the first report is sent.
    let sentOnce = false;
    let unsent = 0;
    let silent = 0;
    for (;;) {
      await this.connected();
      if (!sentOnce && d.now() >= reportBy) throw new Restart();
      const ans = await this.exchange(report.value as unknown as Record<string, unknown>, {
        phase: 'report',
        seq,
        bytes: seg.bytes.length,
        key: grant.key,
      });
      if (ans.kind === 'closed') throw new Closed();
      if (ans.kind === 'unsent') {
        // canSend said yes and send said no: back off instead of spinning
        await this.wait(Math.min(1_000 * 2 ** unsent, SEND_BACKOFF_MAX_MS));
        unsent++;
        continue;
      }
      sentOnce = true;
      unsent = 0;
      if (ans.kind === 'timeout' || ans.kind === 'lost') {
        // the host never answered: after this many tries the upload ends (the segment is never uploaded again)
        if (++silent >= MAX_SILENT_REPORTS) throw new Permanent('report_timeout');
        continue;
      }
      silent = 0;
      if (ans.kind === 'reported') {
        this.openGrants.delete(seq);
        return {
          ok: true,
          seq,
          key: grant.key,
          firstItem: ans.firstItem,
          itemCount: ans.itemCount,
          created: ans.created,
        };
      }
      if (ans.kind === 'error') {
        // A segment counts as stored only on a segment_reported receipt. The host is expected to answer a re-report
        // of a key it already holds with segment_reported created:false; segment_conflict means it holds different
        // content, so the upload ends for good and the seq is no longer open.
        if (ans.code === 'segment_conflict') this.openGrants.delete(seq);
        return this.refusal(ans.code, h.retryLater);
      }
      throw new Restart();
    }
  }
}
