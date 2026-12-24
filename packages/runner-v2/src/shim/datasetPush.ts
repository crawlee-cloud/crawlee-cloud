/**
 * Takes over the Actor's item pushes to its run's default dataset while the run uploads segments: each push becomes
 * one or more segments, stored and reported before the Actor is answered 201.
 *
 *  - Only `POST /v2/datasets/<defaultDatasetId>/items` (the query is ignored) is taken, and only while segment mode
 *    is on. Anything else returns `undefined` before a byte of the body is read, so it is forwarded untouched.
 *  - One push, one grant, one PUT, one report, then the answer: nothing is acknowledged that is not stored, and
 *    nothing is left to flush at the end. The uploader holds one grant at a time, so pushes queue in arrival order
 *    (at most `MAX_QUEUED` of them, and `MAX_HELD_BYTES` of decoded bodies; past that, 503).
 *  - A push is never forwarded once the run is in segment mode: the API and segment paths must not interleave.
 *  - The body rules are the host's push route's: at most 9 MiB decoded, 100 000 items, 64 levels of nesting, a
 *    JSON object or an array of objects.
 *  - Answers carry fixed texts, never the host's address, key or headers.
 */
import type { IncomingMessage } from 'node:http';
import { PassThrough, pipeline, type Readable, type Transform, Writable } from 'node:stream';
import { MAX_ITEMS, classifyUploadError } from '@crawlee-cloud/runner-protocol';
import { encodeSegments, type EncodeLimits } from '../segments/format.js';
import type { UploadOutcome } from '../segments/uploader.js';
import { bodyDecoder, limit } from './forward.js';
import { errorBody, type ShimInterceptor, type ShimRequest } from './server.js';

/** The decoded body limit of one push. */
export const MAX_PUSH_BYTES = 9 * 1024 * 1024;
/** Items in one push. */
export const MAX_PUSH_ITEMS = 100_000;
/** Nesting levels of a pushed body. */
export const MAX_JSON_DEPTH = 64;
/** Requests waiting or being uploaded at once. */
export const MAX_QUEUED = 32;
/** Decoded bodies held at once, waiting for their turn. */
export const MAX_HELD_BYTES = 64 * 1024 * 1024;
/** How long a push waits for the host connection to be usable again. */
export const FEATURE_WAIT_MS = 30_000;
const FEATURE_POLL_MS = 500;
const BODY_IDLE_MS = 60_000;
/** An encoded body may be a little larger than what it decodes to (incompressible data). */
const RAW_SLACK_BYTES = 1024 * 1024;
const DRAIN_MS = 2_000;
const DRAIN_BYTES = 16 * 1024 * 1024;

export interface DatasetPushOptions {
  /** The run's default dataset: the only one taken over. */
  datasetId: string;
  /** The run's uploader. */
  uploader: { upload(segment: ReturnType<typeof encodeSegments>[number]): Promise<UploadOutcome> };
  /** Whether the host connection can send a segment now (connected, feature listed). */
  canSend(): boolean;
  /** Whether the run is in segment mode; default always. Checked before the body is read. */
  active?: () => boolean;
  /** Tests only. */
  encodeLimits?: EncodeLimits;
  featureWaitMs?: number;
  maxPushBytes?: number;
  maxQueued?: number;
  maxHeldBytes?: number;
  bodyIdleMs?: number;
}

/** Whether `body` nests deeper than `max` levels or closes a level it never opened. Strings are skipped. */
export function nestsTooDeep(body: Buffer, max = MAX_JSON_DEPTH): boolean {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      if (++depth > max) return true;
    } else if (c === 0x7d || c === 0x5d) {
      if (--depth < 0) return true;
    }
  }
  return false;
}

const json = (
  status: number,
  type: string,
  message: string,
  headers: Record<string, string> = {}
) =>
  new Response(errorBody(type, message), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
const invalid = (message: string) => json(400, 'invalid-input', message);
const unavailable = (retryAfter: number, message: string) =>
  json(503, 'unavailable', message, { 'retry-after': String(retryAfter) });

/** Local failures and the host's retry-later codes: the Actor is told to try again. */
const TRY_AGAIN = new Set([
  'gave_up',
  'put_failed',
  'seq_store',
  'seq_exhausted',
  'bad_body',
  'invalid_grant',
  'refused_address',
  'length_required',
]);
/** The segment could not be made valid: the push is at fault. */
const BAD_PUSH = new Set(['invalid_report', 'frame_too_large', 'invalid_upload']);

function refusal(out: Extract<UploadOutcome, { ok: false }>): Response {
  if ('leaseLost' in out) return unavailable(5, 'the run is being stopped');
  const code = out.code;
  if (code === 'closed') return unavailable(5, 'the run is being stopped');
  if (BAD_PUSH.has(code)) return invalid('the items could not be stored as a segment');
  if (TRY_AGAIN.has(code) || classifyUploadError(code) === 'retry_later')
    return unavailable(30, 'dataset items could not be stored right now');
  const safe = /^[a-z][a-z0-9_]{0,39}$/.test(code) ? code : 'refused';
  return json(403, 'storage-refused', `dataset items could not be stored (${safe})`);
}

type Read = { ok: true; body: Buffer } | { ok: false; answer: Response };

export class DatasetPushInterceptor implements ShimInterceptor {
  private tail: Promise<unknown> = Promise.resolve();
  private queued = 0;
  private held = 0;

  constructor(private readonly o: DatasetPushOptions) {}

  async beforeForward(req: ShimRequest): Promise<Response | undefined> {
    if (req.method !== 'POST') return undefined;
    const path = req.url.split('?')[0];
    if (path !== `/v2/datasets/${this.o.datasetId}/items`) return undefined;
    if (this.o.active && !this.o.active()) return undefined;
    const raw = req.body as IncomingMessage;
    if (this.queued >= (this.o.maxQueued ?? MAX_QUEUED)) {
      this.drop(raw);
      return unavailable(1, 'too many pushes are waiting');
    }
    this.queued++;
    // the place in line is taken on arrival; the body is read meanwhile
    const before = this.tail;
    let release: () => void = () => {};
    this.tail = new Promise<void>((r) => (release = r));
    let heldHere = 0;
    try {
      const read = await this.read(raw, req.headers['content-encoding'], (n) => {
        this.held += n;
        heldHere += n;
      });
      if (!read.ok) {
        // the rest of an unread body is read and dropped, so the answer reaches a client still sending
        if (!raw.complete) this.drop(raw);
        return read.answer;
      }
      const parsed = this.parse(read.body);
      if (parsed instanceof Response) return parsed;
      if (parsed.length === 0) return created();
      let segments: ReturnType<typeof encodeSegments>;
      try {
        segments = encodeSegments(parsed, this.o.encodeLimits);
      } catch {
        return invalid('the items could not be stored as a segment');
      }
      await before;
      if (!(await this.featureUp())) return unavailable(5, 'dataset storage is not reachable');
      for (const seg of segments) {
        const out = await this.o.uploader.upload(seg);
        if (!out.ok) return refusal(out);
      }
      return created();
    } finally {
      this.held -= heldHere;
      this.queued--;
      release();
    }
  }

  private parse(body: Buffer): object[] | Response {
    if (nestsTooDeep(body)) return invalid('the body is nested too deeply');
    let v: unknown;
    try {
      v = JSON.parse(body.toString('utf8'));
    } catch {
      return invalid('the body is not valid JSON');
    }
    const items = Array.isArray(v) ? v : [v];
    if (items.length > Math.min(MAX_PUSH_ITEMS, MAX_ITEMS)) return invalid('too many items');
    for (const it of items)
      if (typeof it !== 'object' || it === null || Array.isArray(it))
        return invalid('each item must be an object');
    return items as object[];
  }

  /** Waits for the connection; false when it did not come back in time. */
  private async featureUp(): Promise<boolean> {
    const until = Date.now() + (this.o.featureWaitMs ?? FEATURE_WAIT_MS);
    while (!this.o.canSend()) {
      if (Date.now() >= until) return false;
      await new Promise((r) =>
        setTimeout(r, Math.min(FEATURE_POLL_MS, Math.max(1, until - Date.now())))
      );
    }
    return true;
  }

  /** Reads and decodes the body, within the size, held-memory and idle limits. */
  private read(
    req: IncomingMessage,
    encoding: string | undefined,
    hold: (n: number) => void
  ): Promise<Read> {
    const max = this.o.maxPushBytes ?? MAX_PUSH_BYTES;
    const decoder = bodyDecoder(encoding);
    if (decoder === undefined)
      return Promise.resolve({
        ok: false,
        answer: json(415, 'unsupported-media-type', 'the content encoding is not supported'),
      });
    const cl = Number(req.headers['content-length']);
    if (decoder === null && Number.isFinite(cl) && cl > max)
      return Promise.resolve({ ok: false, answer: tooLarge() });
    return new Promise<Read>((resolve) => {
      const chunks: Buffer[] = [];
      let busy = false;
      let idle: NodeJS.Timeout | undefined;
      const arm = () => {
        clearTimeout(idle);
        idle = setTimeout(
          () => req.destroy(new Error('stalled')),
          this.o.bodyIdleMs ?? BODY_IDLE_MS
        ).unref();
      };
      const heldMax = this.o.maxHeldBytes ?? MAX_HELD_BYTES;
      const sink = new Writable({
        write: (c: Buffer, _e, cb) => {
          if (this.held + c.length > heldMax) {
            busy = true;
            return cb(new Error('too much held'));
          }
          hold(c.length);
          chunks.push(c);
          cb();
        },
      });
      // a stage failing destroys what the pipeline holds: the request itself must survive to carry the answer back
      const source = new PassThrough();
      req.on('error', (e) => source.destroy(e));
      req.once('close', () => {
        if (!req.complete) source.destroy(new Error('aborted'));
      });
      req.pipe(source);
      const stages: Array<Readable | Transform | Writable> = [
        source,
        limit(max + (decoder ? RAW_SLACK_BYTES : 0)),
      ];
      if (decoder) stages.push(decoder, limit(max));
      stages.push(sink);
      let done = false;
      arm();
      req.on('data', () => {
        if (!done) arm();
      });
      pipeline(
        stages as [Readable, ...Transform[], Writable],
        (e: NodeJS.ErrnoException | null) => {
          done = true;
          clearTimeout(idle);
          if (!e) return resolve({ ok: true, body: Buffer.concat(chunks) });
          if (busy)
            return resolve({
              ok: false,
              answer: unavailable(1, 'too many pushes are waiting'),
            });
          if (e.code === 'ERR_DECODED_TOO_LARGE') return resolve({ ok: false, answer: tooLarge() });
          if (
            !req.complete &&
            (req.destroyed || e.message === 'stalled' || e.code === 'ECONNRESET')
          )
            return resolve({
              ok: false,
              answer: json(408, 'request-timeout', 'the request body stalled'),
            });
          resolve({ ok: false, answer: invalid('the body could not be decoded') });
        }
      );
    });
  }

  /** The rest of an unread body is read and dropped for a short while, so the answer reaches a client still sending. */
  private drop(req: IncomingMessage): void {
    if (req.complete || req.destroyed) return;
    let dropped = 0;
    const sock = req.socket;
    const cut = () => {
      clearTimeout(t);
      sock.destroy();
    };
    const t = setTimeout(cut, DRAIN_MS);
    t.unref();
    req.on('data', (c: Buffer) => {
      dropped += c.length;
      if (dropped > DRAIN_BYTES) cut();
    });
    req.once('end', () => clearTimeout(t));
    sock.once('close', () => clearTimeout(t));
    req.resume();
  }
}

function created(): Response {
  return new Response(null, { status: 201, headers: { 'cache-control': 'no-store' } });
}

function tooLarge(): Response {
  return json(413, 'payload-too-large', 'the request body is too large');
}
