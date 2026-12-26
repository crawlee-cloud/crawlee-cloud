/**
 * Takes over the Actor's item pushes to its run's default dataset while the run uploads segments: each push becomes
 * one or more segments, stored and reported before the Actor is answered 201.
 *
 *  - `POST /v2/datasets/<defaultDatasetId>/items` and `POST /v2/actor-runs/<ownRunId>/dataset/items` (the query is
 *    ignored) carrying THIS run's own token are taken: both reach the same dataset, so neither may go to the API.
 *    `POST /v2/acts/<id>/runs/last/dataset/items` and `POST /v2/actor-tasks/<id>/runs/last/dataset/items` with the
 *    run's own token cannot be resolved here ("last" is the host's to say), so they answer 503 and are never
 *    forwarded. Anything else (another dataset or run id, no or another token) returns `undefined` before a byte of
 *    the body is read, so it is forwarded untouched. A blocked run (`blockAll`) answers every push path 503
 *    whatever the token.
 *  - One push, one grant, one PUT, one report, then the answer: nothing is acknowledged that is not stored, and
 *    nothing is left to flush at the end. The uploader holds one grant at a time, so pushes queue in arrival order
 *    (at most `MAX_QUEUED` of them, and `MAX_HELD_BYTES` of bodies for the whole process; past that, 503). A push
 *    that fails early still keeps its place until the push ahead of it has finished.
 *  - A push waits for its turn and for the host connection for at most `DEADLINE_MS` from its arrival; one whose
 *    client went away, or whose deadline passed, is dropped at its turn without being uploaded. Once an upload has
 *    started it is not cancelled: delivery is at-least-once, so a client that retries after a timeout (or a push
 *    of several segments that failed part-way) can store items twice.
 *  - A push is never forwarded once the run is in segment mode: the API and segment paths must not interleave.
 *  - The wait for the host connection is bounded by the push deadline.
 *  - The body rules are the host's push route's: at most 9 MiB decoded, 100 000 items, 64 levels of nesting, a
 *    JSON object or an array of objects.
 *  - Answers carry fixed texts, never the host's address, key or headers.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { PassThrough, pipeline, type Readable, Transform, Writable } from 'node:stream';
import { MAX_ITEMS, classifyUploadError } from '@crawlee-cloud/runner-protocol';
import { encodeSegments, type EncodeLimits } from '../segments/format.js';
import type { UploadOutcome } from '../segments/uploader.js';
import { bodyDecoder, limit } from './forward.js';
import { onSocketClose } from './socketClose.js';
import { errorBody, type ShimInterceptor, type ShimRequest } from './server.js';

/** The decoded body limit of one push. */
export const MAX_PUSH_BYTES = 9 * 1024 * 1024;
/** Items in one push. */
export const MAX_PUSH_ITEMS = 100_000;
/** Nesting levels of a pushed body. */
export const MAX_JSON_DEPTH = 64;
/** Requests waiting or being uploaded at once, per run. */
export const MAX_QUEUED = 32;
/** Bytes of bodies held at once by the whole process, waiting for their turn or being sent. */
export const MAX_HELD_BYTES = 64 * 1024 * 1024;
/** Of those, what one run's pushes may hold: one run cannot starve the others. */
// Two full 9 MiB pushes per run, plus the per-chunk overhead they are charged.
export const MAX_HELD_PER_RUN = 20 * 1024 * 1024;
/** From a push's arrival: its wait in the queue and for the connection (the wait for the connection ends here too). */
export const DEADLINE_MS = 25_000;
const FEATURE_POLL_MS = 500;
/** Charged per chunk held, on top of its bytes. */
const CHUNK_OVERHEAD = 64;
/** The largest brotli window the host's route takes: 2^22 bytes. */
const MAX_BROTLI_WINDOW_BITS = 22;
const BODY_IDLE_MS = 60_000;
const DRAIN_MS = 2_000;
const DRAIN_BYTES = 16 * 1024 * 1024;

/** Bytes held by pushes waiting or being sent; one counter is shared by every interceptor of the process. */
export class HeldBytes {
  used = 0;
  /** The most `used` ever was (tests). */
  peak = 0;
  constructor(readonly cap: number = MAX_HELD_BYTES) {}
  /** Takes `n` more bytes; false (and nothing taken) when that would pass the cap. */
  tryAdd(n: number): boolean {
    if (this.used + n > this.cap) return false;
    this.used += n;
    if (this.used > this.peak) this.peak = this.used;
    return true;
  }
  sub(n: number): void {
    this.used -= n;
  }
}
export const processHeld = new HeldBytes();

/**
 * The chunks as one buffer: a single chunk is used as it is; otherwise the copy is charged (a second time over) while
 * it exists. `hold(n)` charges `n` (plus the per-chunk overhead) and `hold(-m)` gives `m` back exactly; undefined when
 * the copy does not fit.
 */
export function joinChunks(chunks: Buffer[], hold: (n: number) => boolean): Buffer | undefined {
  if (chunks.length === 1) return chunks[0]!;
  if (chunks.length === 0) return Buffer.alloc(0);
  let total = 0;
  for (const c of chunks) total += c.length;
  if (!hold(total)) return undefined;
  try {
    return Buffer.concat(chunks, total);
  } finally {
    hold(-(total + CHUNK_OVERHEAD));
  }
}

/** What one run holds, across its dataset pushes and its record requests: one counter per run. */
export class RunHeld {
  used = 0;
}

export interface DatasetPushOptions {
  /** The run's default dataset: the only one taken over. */
  datasetId: string;
  /** The run's id: `POST /v2/actor-runs/<runId>/dataset/items` is the same dataset. */
  runId: string;
  /** The run's own API token: only a request carrying it (header or `?token=`) is taken. */
  token: string;
  /** A blocked run: every push path answers 503 whatever the token, nothing is uploaded or forwarded. */
  blockAll?: boolean;
  /**
   * A private run: a dataset-items push this interceptor does not take over (another dataset or run, a named dataset,
   * another or no token) answers 503 instead of being forwarded to the API.
   */
  blockOthers?: boolean;
  /** The run's uploader. */
  uploader: { upload(segment: ReturnType<typeof encodeSegments>[number]): Promise<UploadOutcome> };
  /** Whether the host connection can send a segment now (connected, feature listed). */
  canSend(): boolean;
  /** An upload found the lease gone: the run is no longer this runner's. */
  onLeaseLost?: () => void;
  /** All segments of a push were stored and reported: the push's items, in order (for a preview of the first ones). */
  onStored?: (items: object[]) => void;
  /** An upload failed for a reason on this side (not the Actor's input, not the host's answer): for logging. */
  onFault?: (code: string) => void;
  /** @internal Tests only. */
  testing?: {
    encodeLimits?: EncodeLimits;
    maxPushBytes?: number;
    maxQueued?: number;
    bodyIdleMs?: number;
    deadlineMs?: number;
    held?: HeldBytes;
    maxHeldPerRun?: number;
  };
  /** The run's counter, shared with its record interceptor (default: one of its own). */
  runHeld?: RunHeld;
}

/** What a scan of a body found before it is parsed. */
export interface BodyScan {
  /** The body ends inside a string or an open level: truncated. */
  open: boolean;
  /** Nesting past the limit, or a closer that never had an opener. */
  tooDeep: boolean;
  /** Items at the top level when the body is an array (commas + 1), else 1. */
  items: number;
}

/** Scans `body` once, skipping strings: its depth against `max`, and how many items its top-level array holds. */
export function scanBody(body: Buffer, max = MAX_JSON_DEPTH): BodyScan {
  let depth = 0;
  let inString = false;
  let escaped = false;
  let root = 0;
  let commas = 0;
  for (let i = 0; i < body.length; i++) {
    const c = body[i];
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (root === 0 && c !== 0x20 && c !== 0x09 && c !== 0x0a && c !== 0x0d) root = c ?? 0;
    if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) {
      if (++depth > max) return { tooDeep: true, open: false, items: 1 };
    } else if (c === 0x7d || c === 0x5d) {
      if (--depth < 0) return { tooDeep: true, open: false, items: 1 };
    } else if (c === 0x2c && depth === 1 && root === 0x5b) commas++;
  }
  return { tooDeep: false, open: inString || depth !== 0, items: root === 0x5b ? commas + 1 : 1 };
}

/** The window of a brotli stream in bits (RFC 7932, section 9.1), or `large` for the large-window extension. */
function brotliWindowBits(first: number): number | 'large' {
  if ((first & 1) === 0) return 16;
  const n = (first >> 1) & 7;
  if (n !== 0) return 17 + n;
  const m = (first >> 4) & 7;
  if (m === 1) return 'large';
  return m === 0 ? 17 : 8 + m;
}

/** Fails a brotli stream whose first byte asks for a window past the limit, before any of it is decoded. */
export function brotliWindowGuard(): Transform {
  let checked = false;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      if (!checked && chunk.length > 0) {
        checked = true;
        const bits = brotliWindowBits(chunk[0] ?? 0);
        if (bits === 'large' || bits > MAX_BROTLI_WINDOW_BITS) {
          const e: NodeJS.ErrnoException = new Error('brotli window too large');
          e.code = 'ERR_BROTLI_WINDOW';
          return cb(e);
        }
      }
      cb(null, chunk);
    },
  });
}

export const json = (
  status: number,
  type: string,
  message: string,
  headers: Record<string, string> = {}
) =>
  new Response(errorBody(type, message), {
    status,
    headers: { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers },
  });
export const invalid = (message: string) => json(400, 'invalid-input', message);
export const unavailable = (retryAfter: number, message: string) =>
  json(503, 'service-unavailable', message, { 'retry-after': String(retryAfter) });
const stopping = () => unavailable(5, 'the run is being stopped');

/** Failures on this side: the Actor is told to try later, and the owner of the interceptor hears of them. */
const FAULTS = new Set(['seq_exhausted', 'refused_address', 'invalid_grant', 'seq_store']);
/** Local failures and the host's retry-later codes: the Actor is told to try again. */
const TRY_AGAIN = new Set([
  'gave_up',
  'put_failed',
  'bad_body',
  'length_required',
  'report_timeout',
  ...FAULTS,
]);

/** The "last run" forms of the push route: they name no run, so the host decides what they mean. */
const DATASET_PUSH_PATH = /^\/v2\/datasets\/([^/]+)\/items$/;
const LAST_RUN_PATH = /^\/v2\/(?:acts|actor-tasks)\/[^/]+\/runs\/last\/dataset\/items$/;
/** Any route that pushes dataset items (a private run may use none the interceptor does not take over). */
const ANY_PUSH_PATH =
  /^\/v2\/(?:datasets\/[^/]+\/items|actor-runs\/[^/]+\/dataset\/items|(?:acts|actor-tasks)\/[^/]+\/runs\/[^/]+\/dataset\/items)$/;

const digest = (v: string) => createHash('sha256').update(v).digest();

/**
 * The credential a request carries: its bearer token, else `?token=`. Deliberately a little more lenient than the
 * APIs (any-case scheme, query beside a non-Bearer header): it only decides whether a push is the run's own, and the
 * caller must hold that run's token either way.
 */
export function requestToken(headers: ShimRequest['headers'], query: string): string | undefined {
  const auth = (headers.authorization ?? '').trim();
  if (auth) {
    const bearer = /^bearer\s+(\S+)$/i.exec(auth);
    if (bearer) return bearer[1];
    // a raw value is the token itself; another scheme (Basic ...) carries none
    if (!/\s/.test(auth)) return auth;
  }
  return new URLSearchParams(query).get('token') || undefined;
}

/** Unreserved characters (RFC 3986, section 2.3) written as escapes mean the same as the characters. */
export function unescapeUnreserved(path: string): string {
  return path.replace(/%([0-9a-f]{2})/gi, (m, h: string) => {
    const c = String.fromCharCode(parseInt(h, 16));
    return /[A-Za-z0-9\-._~]/.test(c) ? c : m;
  });
}

type Read = { ok: true; body: Buffer } | { ok: false; answer: Response };
type Turn = 'ok' | 'late' | 'closed';

export class DatasetPushInterceptor implements ShimInterceptor {
  private tail: Promise<void> = Promise.resolve();
  /** Pushes taken and not yet through their place in line. */
  private live = 0;
  private idleWaiters: Array<() => void> = [];
  private closed = false;
  private readonly closeWaiters = new Set<() => void>();
  private readonly sleepers = new Set<() => void>();
  private readonly want: string;
  private readonly wantRun: string;
  private readonly tokenDigest: Buffer;
  private readonly held: HeldBytes;
  /** Bytes this run's pushes (and records) hold. */
  private readonly run: RunHeld;

  constructor(private readonly o: DatasetPushOptions) {
    this.want = `/v2/datasets/${o.datasetId}/items`;
    this.wantRun = `/v2/actor-runs/${o.runId}/dataset/items`;
    this.tokenDigest = digest(o.token);
    this.held = o.testing?.held ?? processHeld;
    this.run = o.runHeld ?? new RunHeld();
  }

  /** @internal Tests: waiters left behind by finished pushes. */
  waiting(): number {
    return this.closeWaiters.size + this.sleepers.size;
  }

  /** Resolves when no push is queued or being uploaded. */
  idle(): Promise<void> {
    if (this.live === 0) return Promise.resolve();
    return new Promise<void>((r) => this.idleWaiters.push(r));
  }

  /** Stops taking pushes: queued ones and any waiting for the connection are answered 503 and never uploaded. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const wake of [...this.closeWaiters]) wake();
    for (const wake of [...this.sleepers]) wake();
  }

  /** `/v2/datasets/<name>~<id>/items` and `<name>%2F<id>/items` reach dataset `<id>` through the API. */
  private namedOwn(decoded: string): boolean {
    const m = DATASET_PUSH_PATH.exec(decoded);
    if (!m) return false;
    const seg = m[1]!;
    const at = Math.max(seg.lastIndexOf('~'), seg.toLowerCase().lastIndexOf('%2f'));
    if (at < 0) return false;
    return seg.slice(at + (seg[at] === '~' ? 1 : 3)) === this.o.datasetId;
  }

  private ownRequest(req: ShimRequest, query: string): boolean {
    const t = requestToken(req.headers, query);
    return t !== undefined && timingSafeEqual(digest(t), this.tokenDigest);
  }

  async beforeForward(req: ShimRequest): Promise<Response | undefined> {
    if (req.method !== 'POST') return undefined;
    const q = req.url.indexOf('?');
    const path = q < 0 ? req.url : req.url.slice(0, q);
    // `/v2//datasets/x/items/` is the same route to the API's router as the plain form
    const decoded = unescapeUnreserved(path)
      .replace(/\/{2,}/g, '/')
      .replace(/(.)\/$/, '$1');
    const own = decoded === this.want || decoded === this.wantRun || this.namedOwn(decoded);
    const last = LAST_RUN_PATH.test(decoded);
    if (!own && !last) {
      if (this.o.blockOthers && ANY_PUSH_PATH.test(decoded)) {
        this.drop(req.body as IncomingMessage);
        return stopping();
      }
      return undefined;
    }
    const raw = req.body as IncomingMessage;
    if (this.o.blockAll) {
      this.drop(raw);
      return stopping();
    }
    if (!this.ownRequest(req, q < 0 ? '' : req.url.slice(q + 1))) {
      if (this.o.blockOthers) {
        this.drop(raw);
        return stopping();
      }
      return undefined;
    }
    if (last) {
      this.drop(raw);
      return unavailable(
        30,
        'the latest run of an Actor cannot be pushed to here; use the run or dataset id'
      );
    }
    // a closed run's push is never forwarded: the API and segment paths must not interleave
    if (this.closed) {
      this.drop(raw);
      return stopping();
    }
    if (this.live >= (this.o.testing?.maxQueued ?? MAX_QUEUED)) {
      this.drop(raw);
      return unavailable(1, 'too many pushes are waiting');
    }
    const deadline = Date.now() + (this.o.testing?.deadlineMs ?? DEADLINE_MS);
    // the place in line is taken on arrival; the body is read meanwhile
    this.live++;
    const before = this.tail;
    let release: () => void = () => {};
    this.tail = new Promise<void>((r) => (release = r));
    let charged = 0;
    const giveBack = (n: number): boolean => {
      this.held.sub(n);
      this.run.used -= n;
      charged -= n;
      return true;
    };
    try {
      const read = await this.read(raw, req.headers['content-encoding'], deadline, (n) => {
        if (n < 0) return giveBack(-n);
        const c = n + CHUNK_OVERHEAD;
        if (this.run.used + c > (this.o.testing?.maxHeldPerRun ?? MAX_HELD_PER_RUN)) return false;
        if (!this.held.tryAdd(c)) return false;
        charged += c;
        this.run.used += c;
        return true;
      });
      if (!read.ok) {
        // the rest of an unread body is read and dropped, so the answer reaches a client still sending
        if (!raw.complete) this.drop(raw);
        return read.answer;
      }
      let body: Buffer | undefined = read.body;
      // a UTF-8 byte order mark is not part of the JSON (TextDecoder drops it too)
      if (body[0] === 0xef && body[1] === 0xbb && body[2] === 0xbf) body = body.subarray(3);
      const scan = scanBody(body);
      if (scan.tooDeep) return invalid('the body is nested too deeply');
      if (scan.open) return invalid('the body is not valid JSON');
      if (scan.items > Math.min(MAX_PUSH_ITEMS, MAX_ITEMS)) return invalid('too many items');
      const turn = await this.turn(before, deadline);
      if (turn !== 'ok') return lateOrClosed(turn);
      if (this.gone(raw)) return unavailable(5, 'the client is gone');
      const parsed = this.parse(body);
      body = undefined;
      if (parsed instanceof Response) return parsed;
      if (parsed.length === 0) return new Response(null, { status: 201 });
      let segments: ReturnType<typeof encodeSegments>;
      try {
        segments = encodeSegments(parsed, this.o.testing?.encodeLimits);
      } catch {
        return invalid('the items could not be stored as a segment');
      }
      const up = await this.featureUp(deadline);
      if (up === 'closed') return stopping();
      if (up === 'down') return unavailable(5, 'dataset storage is not reachable');
      for (const seg of segments) {
        if (this.closed) return stopping();
        const out = await this.o.uploader.upload(seg);
        if (!out.ok) return this.refusal(out);
      }
      // every segment of this push is stored: the items count for the preview
      this.tell(() => this.o.onStored?.(parsed));
      return created();
    } finally {
      this.held.sub(charged);
      this.run.used -= charged;
      // the next push goes on only when the one ahead is through, however this one ended
      void before.then(() => {
        release();
        if (--this.live === 0) for (const r of this.idleWaiters.splice(0)) r();
      });
    }
  }

  /** Waits for the push ahead; gives up at the deadline or when closed. */
  private async turn(before: Promise<void>, deadline: number): Promise<Turn> {
    let timer: NodeJS.Timeout | undefined;
    let wake: () => void = () => {};
    const closing = new Promise<'closed'>((r) => {
      wake = () => r('closed');
      this.closeWaiters.add(wake);
    });
    const late = new Promise<'late'>((r) => {
      timer = setTimeout(() => r('late'), Math.max(0, deadline - Date.now()));
      timer.unref();
    });
    try {
      const w = await Promise.race([before.then(() => 'ok' as const), late, closing]);
      if (w !== 'ok') return w;
    } finally {
      clearTimeout(timer);
      this.closeWaiters.delete(wake);
    }
    if (this.closed) return 'closed';
    return Date.now() >= deadline ? 'late' : 'ok';
  }

  /** Whether the client's connection is gone. */
  private gone(req: IncomingMessage): boolean {
    const s = req.socket;
    return !s || s.destroyed;
  }

  private parse(body: Buffer): object[] | Response {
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

  private refusal(out: Extract<UploadOutcome, { ok: false }>): Response {
    if ('leaseLost' in out) {
      this.tell(() => this.o.onLeaseLost?.());
      return stopping();
    }
    const code = out.code;
    if (code === 'closed') return stopping();
    if (code === 'storage_limit')
      return json(
        402,
        'plan-limit-reached',
        'The workspace has used its dataset storage. Delete stored data to make room, or raise its limit.'
      );
    if (code === 'invalid_report') return invalid('the items could not be stored as a segment');
    if (code === 'invalid_upload' || code === 'frame_too_large')
      return json(500, 'internal-error', 'the items could not be stored');
    if (FAULTS.has(code)) this.tell(() => this.o.onFault?.(code));
    if (TRY_AGAIN.has(code) || classifyUploadError(code) === 'retry_later')
      return unavailable(30, 'dataset items could not be stored right now');
    const safe = /^[a-z][a-z0-9_]{0,39}$/.test(code) ? code : 'refused';
    return json(403, 'storage-refused', `dataset items could not be stored (${safe})`);
  }

  /** A hook of the owner must not break the answer. */
  private tell(f: () => void): void {
    try {
      f();
    } catch {
      // ignored
    }
  }

  /** Waits for the connection until `until`. */
  private async featureUp(until: number): Promise<'up' | 'down' | 'closed'> {
    while (!this.o.canSend()) {
      if (this.closed) return 'closed';
      const left = until - Date.now();
      if (left <= 0) return 'down';
      await this.sleep(Math.min(FEATURE_POLL_MS, left));
    }
    return this.closed ? 'closed' : 'up';
  }

  /** A sleep that `close()` cuts short; its timer never keeps the process alive. */
  private sleep(ms: number): Promise<void> {
    return new Promise<void>((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.sleepers.delete(done);
        resolve();
      };
      const t = setTimeout(done, ms);
      t.unref();
      this.sleepers.add(done);
    });
  }

  /** Reads and decodes the body, within the size, held-memory and idle limits. */
  private read(
    req: IncomingMessage,
    encoding: string | undefined,
    deadline: number,
    hold: (n: number) => boolean
  ): Promise<Read> {
    const max = this.o.testing?.maxPushBytes ?? MAX_PUSH_BYTES;
    const decoder = bodyDecoder(encoding);
    if (decoder === undefined)
      return Promise.resolve({
        ok: false,
        answer: json(415, 'unsupported-media-type', 'the content encoding is not supported'),
      });
    // the encoded body is held to the same size as the decoded one
    const cl = Number(req.headers['content-length']);
    if (Number.isFinite(cl) && cl > max) return Promise.resolve({ ok: false, answer: tooLarge() });
    const brotli = (encoding ?? '').trim().toLowerCase() === 'br';
    return new Promise<Read>((resolve) => {
      const chunks: Buffer[] = [];
      let busy = false;
      let idle: NodeJS.Timeout | undefined;
      const arm = () => {
        clearTimeout(idle);
        idle = setTimeout(
          () => req.destroy(new Error('stalled')),
          this.o.testing?.bodyIdleMs ?? BODY_IDLE_MS
        ).unref();
      };
      const sink = new Writable({
        write: (c: Buffer, _e, cb) => {
          if (!hold(c.length)) {
            busy = true;
            return cb(new Error('too much held'));
          }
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
      const stages: Array<Readable | Transform | Writable> = [source, limit(max)];
      if (decoder) {
        if (brotli) stages.push(brotliWindowGuard());
        stages.push(decoder, limit(max));
      }
      stages.push(sink);
      let done = false;
      arm();
      // the deadline holds while the body is read too: a trickling client cannot keep its bytes held
      const cut = setTimeout(
        () => source.destroy(new Error('deadline')),
        Math.max(0, deadline - Date.now())
      );
      cut.unref();
      req.on('data', () => {
        if (!done) arm();
      });
      pipeline(
        stages as [Readable, ...Transform[], Writable],
        (e: NodeJS.ErrnoException | null) => {
          done = true;
          clearTimeout(idle);
          clearTimeout(cut);
          if (!e) {
            const body = joinChunks(chunks, hold);
            return resolve(
              body
                ? { ok: true, body }
                : { ok: false, answer: unavailable(1, 'too many pushes are waiting') }
            );
          }
          if (busy)
            return resolve({
              ok: false,
              answer: unavailable(1, 'too many pushes are waiting'),
            });
          if (e.code === 'ERR_DECODED_TOO_LARGE') return resolve({ ok: false, answer: tooLarge() });
          if (e.code === 'ERR_BROTLI_WINDOW')
            return resolve({
              ok: false,
              answer: json(413, 'payload-too-large', 'the brotli window is too large'),
            });
          if (
            !req.complete &&
            (req.destroyed ||
              e.message === 'stalled' ||
              e.message === 'deadline' ||
              e.code === 'ECONNRESET')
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
    dropBody(req);
  }
}

/** The rest of an unread body is read and dropped for a short while, so the answer reaches a client still sending. */
export function dropBody(req: IncomingMessage): void {
  if (req.complete || req.destroyed) return;
  let dropped = 0;
  const sock = req.socket;
  let offSock = () => {};
  const stop = () => {
    clearTimeout(t);
    offSock();
  };
  const cut = () => {
    stop();
    sock.destroy();
  };
  const t = setTimeout(cut, DRAIN_MS);
  t.unref();
  req.on('data', (c: Buffer) => {
    dropped += c.length;
    if (dropped > DRAIN_BYTES) cut();
  });
  // a keep-alive socket outlives the request: nothing of this drain stays on it
  req.once('end', stop);
  req.once('close', stop);
  offSock = onSocketClose(sock, stop);
  req.resume();
}

const lateOrClosed = (t: 'late' | 'closed'): Response =>
  t === 'closed' ? stopping() : unavailable(5, 'the push waited too long');

function created(): Response {
  return new Response(null, { status: 201, headers: { 'cache-control': 'no-store' } });
}

export function tooLarge(): Response {
  return json(413, 'payload-too-large', 'the request body is too large');
}
