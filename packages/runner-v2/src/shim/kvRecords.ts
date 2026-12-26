/**
 * Serves the Actor's records and key listing for its run's default key-value store from the runner's own bucket,
 * for a private run (the platform holds none of that data).
 *
 *  - `GET`, `HEAD`, `PUT` and `DELETE` on `/v2/key-value-stores/<defaultKvsId>/records/<key>` and
 *    `GET /v2/key-value-stores/<defaultKvsId>/keys`, and the same two forms under
 *    `/v2/actor-runs/<ownRunId>/key-value-store/`, carrying THIS run's own token, are answered here. The object key
 *    is built from the run's own identity (`<workspace>/key-value-stores/<store>/records/<key>`); the request names
 *    only the record key, decoded once and held to the platform's rule (1..256 characters of letters, digits and
 *    `!-_.'()`), so a host-supplied or hostile key cannot reach another object.
 *  - A record body is decoded (gzip, br, deflate) and stored as identity bytes with the request's content type as
 *    object metadata; at most 9 MiB.
 *  - The `/v2/acts|actor-tasks/<id>/runs/<id>/key-value-store/...` forms cannot be resolved here and answer 503 for
 *    any run id; they are never forwarded. Every other record route (`.../records/<key>` of another store or run)
 *    answers 503 locally, for any method, before the body is read: a private run's records never reach the API.
 *    Metadata routes (the store itself, its `records` list, other stores' `keys`) return `undefined` and go to the
 *    API untouched.
 *    With `blockAll` (no usable bucket) every record and key route of the run answers 503.
 *  - Answers carry fixed texts: never a credential, a signed URL, an object key or a bucket's own message.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { PassThrough, pipeline, type Readable, type Transform, Writable } from 'node:stream';
import { BucketError } from '../bucket/client.js';
import { bodyDecoder, limit } from './forward.js';
import type { HeldBytes } from './datasetPush.js';
import {
  MAX_HELD_PER_RUN,
  RunHeld,
  joinChunks,
  brotliWindowGuard,
  dropBody,
  invalid,
  json,
  processHeld,
  requestToken,
  tooLarge,
  unavailable,
  unescapeUnreserved,
} from './datasetPush.js';
import { responseDone, type ShimInterceptor, type ShimRequest } from './server.js';

/** The largest record. */
export const MAX_RECORD_BYTES = 9 * 1024 * 1024;
/** Keys in one listing. */
export const MAX_LIST_KEYS = 1000;
/** Record writes read at once, per run. */
export const MAX_RECORD_WRITES = 8;
const BODY_IDLE_MS = 60_000;
const BODY_DEADLINE_MS = 5 * 60_000;
const CHUNK_OVERHEAD = 64;
/** Extra bucket pages one key listing reads past stray objects before it answers 503. */
const MAX_SKIP_PAGES = 5;
/** What a key listing is charged per key it may return, and on top of that, until its answer is written. */
const LIST_KEY_ESTIMATE = 1024;
const LIST_BASE_ESTIMATE = 64 * 1024;
/** Record keys: 1..256 characters of letters, digits and `!-_.'()`. */
const RECORD_KEY = /^[a-zA-Z0-9!\-_.'()]{1,256}$/;
const PRINTABLE = /^[\x20-\x7e]{1,200}$/;

/** What the interceptor needs of the bucket. */
export interface RecordStore {
  put(
    key: string,
    body: Buffer,
    contentType?: string,
    opts?: { signal?: AbortSignal }
  ): Promise<void>;
  getObject(
    key: string,
    opts?: { maxBytes?: number; signal?: AbortSignal }
  ): Promise<{ body: Buffer; contentType?: string }>;
  head(
    key: string,
    opts?: { signal?: AbortSignal }
  ): Promise<{ size: number; contentType?: string }>;
  delete(key: string, opts?: { signal?: AbortSignal }): Promise<void>;
  listPage(
    prefix: string,
    opts?: { limit?: number; startAfter?: string; signal?: AbortSignal }
  ): Promise<{ items: { key: string; size: number }[]; truncated: boolean }>;
}

export interface KvRecordsOptions {
  /** The run's default store: the only one served. */
  storeId: string;
  /** The run's id: `/v2/actor-runs/<runId>/key-value-store/...` is the same store. */
  runId: string;
  /** The workspace the run belongs to (a part of every object key). */
  workspaceId: string;
  /** The run's own API token: only a request carrying it is served. */
  token: string;
  /** The bucket; absent (or `blockAll`) answers 503. */
  store?: RecordStore | undefined;
  /** Every record and key route of the run answers 503, whatever the token. */
  blockAll?: boolean;
  /** The run's held-bytes counter, shared with its dataset push interceptor (default: one of its own). */
  runHeld?: RunHeld;
  /** The bucket answered with a permanent refusal (credentials, bucket, redirect): the owner may retest it. */
  onPermanent?: (code: string) => void;
  /** @internal Tests only. */
  testing?: {
    maxRecordBytes?: number;
    maxWrites?: number;
    maxReads?: number;
    bodyIdleMs?: number;
    held?: HeldBytes;
    maxHeldPerRun?: number;
  };
}

const STORE_RECORD = /^\/v2\/key-value-stores\/([^/]+)\/records\/([^/]+)$/;
const STORE_KEYS = /^\/v2\/key-value-stores\/([^/]+)\/keys$/;
const RUN_RECORD = /^\/v2\/actor-runs\/([^/]+)\/key-value-store\/records\/([^/]+)$/;
const RUN_KEYS = /^\/v2\/actor-runs\/([^/]+)\/key-value-store\/keys$/;
/** Any record route of any store or run: the ones this run does not own are never forwarded. */
const ANY_RECORD =
  /^\/v2\/(?:key-value-stores\/[^/]+|actor-runs\/[^/]+\/key-value-store|(?:acts|actor-tasks)\/[^/]+\/runs\/[^/]+\/key-value-store)\/records\/[^/]+$/;
const LAST_RUN =
  /^\/v2\/(?:acts|actor-tasks)\/[^/]+\/runs\/[^/]+\/key-value-store\/(?:records\/[^/]+|keys)$/;

const digest = (v: string) => createHash('sha256').update(v).digest();
const stopping = () => unavailable(5, 'record storage is not available right now');
const notFound = () => json(404, 'record-not-found', 'Record was not found');
const methodNotAllowed = (allow: string) =>
  json(405, 'method-not-allowed', 'the method is not supported here', { allow });

type Target =
  | { kind: 'record'; key: string }
  | { kind: 'keys' }
  | { kind: 'badKey' }
  | { kind: 'last' }
  | { kind: 'other' }
  | undefined;

type Read = { ok: true; body: Buffer } | { ok: false; answer: Response };

export class KvRecordsInterceptor implements ShimInterceptor {
  private readonly tokenDigest: Buffer;
  private readonly held: HeldBytes;
  private readonly run: RunHeld;
  private readonly abort = new AbortController();
  private writes = 0;
  private reads = 0;
  private closed = false;
  /** Releases of the answers not yet written out. */
  private readonly open = new Set<() => void>();

  constructor(private readonly o: KvRecordsOptions) {
    this.tokenDigest = digest(o.token);
    this.held = o.testing?.held ?? processHeld;
    this.run = o.runHeld ?? new RunHeld();
  }

  /** The shim is closing: every answer still unwritten gives its charge and slot back. */
  close(): void {
    this.closed = true;
    // calls to the bucket still in flight stop, and nothing more lands from them
    this.abort.abort();
    for (const r of [...this.open]) r();
  }

  private ownRequest(req: ShimRequest, query: string): boolean {
    const t = requestToken(req.headers, query);
    return t !== undefined && timingSafeEqual(digest(t), this.tokenDigest);
  }

  /**
   * `<name>~<id>` reaches store `<id>` through the API, so it is served here. (`<name>%2F<id>` is refused by the
   * server and never reaches it; here it is not the own store.)
   */
  private ownStore(seg: string): boolean {
    let id: string;
    try {
      id = decodeURIComponent(seg);
    } catch {
      return false;
    }
    if (id === this.o.storeId) return true;
    const at = id.lastIndexOf('~');
    return at >= 0 && id.slice(at + 1) === this.o.storeId;
  }

  private target(decoded: string): Target {
    if (LAST_RUN.test(decoded)) return { kind: 'last' };
    const rec = STORE_RECORD.exec(decoded);
    if (rec && this.ownStore(rec[1]!)) return this.recordTarget(rec[2]!);
    const keys = STORE_KEYS.exec(decoded);
    if (keys && this.ownStore(keys[1]!)) return { kind: 'keys' };
    const run = RUN_RECORD.exec(decoded);
    if (run && run[1] === this.o.runId) return this.recordTarget(run[2]!);
    const runKeys = RUN_KEYS.exec(decoded);
    if (runKeys && runKeys[1] === this.o.runId) return { kind: 'keys' };
    return ANY_RECORD.test(decoded) ? { kind: 'other' } : undefined;
  }

  private recordTarget(seg: string): Target {
    let key: string;
    try {
      key = decodeURIComponent(seg);
    } catch {
      return { kind: 'badKey' };
    }
    return RECORD_KEY.test(key) ? { kind: 'record', key } : { kind: 'badKey' };
  }

  async beforeForward(req: ShimRequest): Promise<Response | undefined> {
    const q = req.url.indexOf('?');
    const path = q < 0 ? req.url : req.url.slice(0, q);
    const query = q < 0 ? '' : req.url.slice(q + 1);
    const decoded = unescapeUnreserved(path)
      .replace(/\/{2,}/g, '/')
      .replace(/(.)\/$/, '$1');
    const target = this.target(decoded);
    if (!target) return undefined;
    const raw = req.body as IncomingMessage;
    if (target.kind === 'last' || target.kind === 'other' || this.o.blockAll || !this.o.store) {
      dropBody(raw);
      return stopping();
    }
    // a request without the run's token is not the Actor's: a private run's records are never the API's
    if (!this.ownRequest(req, query)) {
      dropBody(raw);
      return stopping();
    }
    if (target.kind === 'badKey') {
      dropBody(raw);
      return invalid('the record key is not valid');
    }
    const store = this.o.store;
    if (target.kind === 'keys') {
      dropBody(raw);
      if (req.method !== 'GET') return methodNotAllowed('GET');
      return this.listKeys(store, query);
    }
    const objectKey = this.objectKey(target.key);
    switch (req.method) {
      case 'GET':
        dropBody(raw);
        return this.guard(() => this.get(store, objectKey));
      case 'HEAD':
        dropBody(raw);
        return this.guard(() => this.head(store, objectKey));
      case 'DELETE':
        dropBody(raw);
        return this.guard(async () => {
          const signal = this.abort.signal;
          // a missing record is a 404, as on the API
          await store.head(objectKey, { signal });
          await store.delete(objectKey, { signal });
          return new Response(null, { status: 204, headers: { 'cache-control': 'no-store' } });
        });
      case 'PUT':
        return this.put(store, objectKey, req);
      default:
        dropBody(raw);
        return methodNotAllowed('GET, HEAD, PUT, DELETE');
    }
  }

  private prefix(): string {
    return `${this.o.workspaceId}/key-value-stores/${this.o.storeId}/records/`;
  }

  private objectKey(key: string): string {
    return this.prefix() + key;
  }

  private async guard(f: () => Promise<Response>): Promise<Response> {
    try {
      return await f();
    } catch (e) {
      return this.failure(e);
    }
  }

  /** Fixed answers for a bucket failure: nothing of the error's text, the bucket or its keys is passed on. */
  private failure(e: unknown): Response {
    if (!(e instanceof BucketError))
      return unavailable(5, 'the record could not be stored right now');
    switch (e.code) {
      case 'not_found':
        return notFound();
      case 'access_denied':
      case 'no_such_bucket':
      case 'redirect':
        try {
          this.o.onPermanent?.(e.code);
        } catch {
          // a hook of the owner must not break the answer
        }
        return json(403, 'storage-refused', `record storage refused the request (${e.code})`);
      case 'bad_endpoint':
        // a setup fault of the bucket: the owner may retest it, and the Actor is told to try again
        try {
          this.o.onPermanent?.(e.code);
        } catch {
          // a hook of the owner must not break the answer
        }
        return unavailable(5, 'the record could not be stored right now');
      case 'bad_request':
        // refused by the client's key guard before any request
        if (e.status === null) return invalid('the record key is not valid');
        return unavailable(5, 'the record could not be stored right now');
      case 'too_large':
      case 'content_encoded':
        return json(500, 'internal-error', 'the record could not be read');
      default:
        return unavailable(5, 'the record could not be stored right now');
    }
  }

  /**
   * The record's size is charged to the run's and the process's held budgets before it is buffered (503 past
   * either, or past the run's concurrent reads), and released once the answer is sent or the client is gone.
   */
  private async get(store: RecordStore, key: string): Promise<Response> {
    const lease = this.lease();
    if (!lease) return unavailable(1, 'too many records are being read');
    const { release } = lease;
    // after any await: the shim closed or the answer was given up, so nothing more is charged
    const gone = lease.gone;
    let owned = false;
    try {
      const max = this.o.testing?.maxRecordBytes ?? MAX_RECORD_BYTES;
      const { size } = await store.head(key, { signal: this.abort.signal });
      if (gone()) return stopping();
      if (size > max) return json(500, 'internal-error', 'the record could not be read');
      if (!lease.charge(size + CHUNK_OVERHEAD))
        return unavailable(1, 'too many records are being read');
      let obj: { body: Buffer; contentType?: string };
      try {
        obj = await store.getObject(key, { maxBytes: size, signal: this.abort.signal });
      } catch (e) {
        if (gone()) return stopping();
        // the record grew after the size was read: the next read sees the new size
        if (e instanceof BucketError && e.code === 'too_large')
          return unavailable(1, 'the record changed while it was read');
        throw e;
      }
      if (gone()) return stopping();
      // a view of the buffer, not a copy
      const bytes = new Uint8Array(obj.body.buffer, obj.body.byteOffset, obj.body.length);
      let sent = false;
      const body = new ReadableStream<Uint8Array>({
        pull(ctl) {
          if (sent) return ctl.close();
          sent = true;
          if (bytes.length > 0) ctl.enqueue(bytes);
        },
        cancel: release,
      });
      const response = new Response(body, {
        status: 200,
        headers: { 'content-type': safeType(obj.contentType), 'cache-control': 'no-store' },
      });
      // the budget and the read slot are held until the answer has been written out or the client is gone (the
      // server runs this), not until the stream is drained: the bytes may still sit in the socket's buffer
      responseDone.set(response, release);
      owned = true;
      return response;
    } finally {
      if (!owned) release();
    }
  }

  /**
   * A read slot of the run (503 past `maxReads`) and the means to charge bytes to the run's and the process's held
   * budgets. `release` gives back the slot and every byte charged; it is safe to call again.
   */
  private lease():
    | { charge: (n: number) => boolean; release: () => void; gone: () => boolean }
    | undefined {
    if (this.reads >= (this.o.testing?.maxReads ?? MAX_RECORD_WRITES)) return undefined;
    this.reads++;
    let charged = 0;
    let released = false;
    let slot = true;
    const release = () => {
      if (slot) {
        slot = false;
        this.reads--;
      }
      released = true;
      this.held.sub(charged);
      this.run.used -= charged;
      charged = 0;
      this.open.delete(release);
    };
    this.open.add(release);
    const charge = (n: number): boolean => {
      if (
        this.run.used + n > (this.o.testing?.maxHeldPerRun ?? MAX_HELD_PER_RUN) ||
        !this.held.tryAdd(n)
      )
        return false;
      charged += n;
      this.run.used += n;
      return true;
    };
    return { charge, release, gone: () => released || this.closed };
  }

  private async head(store: RecordStore, key: string): Promise<Response> {
    try {
      const h = await store.head(key, { signal: this.abort.signal });
      return new Response(null, {
        status: 200,
        headers: {
          'content-type': safeType(h.contentType),
          'content-length': String(h.size),
          'cache-control': 'no-store',
        },
      });
    } catch (e) {
      // HEAD answers carry no body
      if (e instanceof BucketError && e.code === 'not_found')
        return new Response(null, { status: 404, headers: { 'cache-control': 'no-store' } });
      return this.failure(e);
    }
  }

  private async listKeys(store: RecordStore, query: string): Promise<Response> {
    const params = new URLSearchParams(query);
    const rawLimit = params.get('limit');
    let lim = MAX_LIST_KEYS;
    if (rawLimit !== null && rawLimit !== '') {
      if (!/^\d{1,9}$/.test(rawLimit) || Number(rawLimit) < 1)
        return invalid('limit must be a positive integer');
      lim = Math.min(Number(rawLimit), MAX_LIST_KEYS);
    }
    const start = params.get('exclusiveStartKey');
    if (start !== null && start !== '' && !listedKey(start))
      return invalid('exclusiveStartKey is not a valid record key');
    const userPrefix = params.get('prefix') ?? '';
    if (userPrefix !== '' && !RECORD_KEY.test(userPrefix))
      return invalid('prefix is not a valid record key prefix');
    const prefix = this.prefix();
    // the answer is held (as a record read is) until it has been written out: a fixed estimate of its size
    const lease = this.lease();
    if (!lease) return unavailable(1, 'too many records are being read');
    if (!lease.charge(lim * LIST_KEY_ESTIMATE + LIST_BASE_ESTIMATE)) {
      lease.release();
      return unavailable(1, 'too many records are being read');
    }
    let owned = false;
    const answer = await this.guard(async () => {
      const items: { key: string; size: number }[] = [];
      let after = start ? prefix + start : undefined;
      let next: string | null = null;
      // a truncated page that holds no key the client may send back is skipped inside the shim (the raw last key is
      // a start key for the bucket), so the listing never claims to be complete while records remain
      for (let extra = 0; ; extra++) {
        const page = await store.listPage(prefix + userPrefix, {
          signal: this.abort.signal,
          limit: lim,
          ...(after !== undefined ? { startAfter: after } : {}),
        });
        for (const it of page.items) {
          if (!it.key.startsWith(prefix)) continue;
          const k = it.key.slice(prefix.length);
          if (RECORD_KEY.test(k)) items.push({ key: k, size: it.size });
        }
        if (!page.truncated) break;
        // continue after the last key the bucket listed, not the last one kept
        // (the last one the client accepts as a start key: a stray object like `x/` cannot be one)
        for (let i = page.items.length - 1; i >= 0; i--) {
          const k = page.items[i]!.key;
          if (!k.startsWith(prefix)) continue;
          if (listedKey(k.slice(prefix.length))) {
            next = k.slice(prefix.length);
            break;
          }
        }
        if (next !== null) break;
        const last = page.items[page.items.length - 1];
        // a truncated page with nothing on it cannot be continued: never claim the listing is complete
        if (!last) return unavailable(5, 'the listing could not be completed right now');
        if (extra >= MAX_SKIP_PAGES)
          return unavailable(5, 'the listing could not be completed right now');
        after = last.key;
      }
      if (lease.gone()) return stopping();
      const response = new Response(
        JSON.stringify({
          data: {
            items,
            count: items.length,
            limit: lim,
            exclusiveStartKey: start || null,
            isTruncated: next !== null,
            nextExclusiveStartKey: next,
          },
        }),
        {
          status: 200,
          headers: { 'content-type': 'application/json', 'cache-control': 'no-store' },
        }
      );
      responseDone.set(response, lease.release);
      owned = true;
      return response;
    });
    if (!owned) lease.release();
    return answer;
  }

  private async put(store: RecordStore, key: string, req: ShimRequest): Promise<Response> {
    const raw = req.body as IncomingMessage;
    const ct = req.headers['content-type'];
    let type = 'application/octet-stream';
    if (ct !== undefined) {
      const v = Array.isArray(ct) ? ct[0]! : ct;
      if (v.trim() !== '') {
        if (!PRINTABLE.test(v.trim())) {
          dropBody(raw);
          return invalid('the content type is not valid');
        }
        type = v.trim();
      }
    }
    if (this.writes >= (this.o.testing?.maxWrites ?? MAX_RECORD_WRITES)) {
      dropBody(raw);
      return unavailable(1, 'too many records are being written');
    }
    this.writes++;
    let charged = 0;
    try {
      const read = await this.read(raw, req.headers['content-encoding'], (n) => {
        if (n < 0) {
          this.held.sub(-n);
          this.run.used += n;
          charged += n;
          return true;
        }
        const c = n + CHUNK_OVERHEAD;
        if (this.run.used + c > (this.o.testing?.maxHeldPerRun ?? MAX_HELD_PER_RUN)) return false;
        if (!this.held.tryAdd(c)) return false;
        charged += c;
        this.run.used += c;
        return true;
      });
      if (!read.ok) {
        if (!raw.complete) dropBody(raw);
        return read.answer;
      }
      try {
        await store.put(key, read.body, type, { signal: this.abort.signal });
      } catch (e) {
        return this.failure(e);
      }
      return new Response(null, { status: 201, headers: { 'cache-control': 'no-store' } });
    } finally {
      this.held.sub(charged);
      this.run.used -= charged;
      this.writes--;
    }
  }

  /** Reads and decodes the body, within the size, held-memory and idle limits. */
  private read(
    req: IncomingMessage,
    encoding: string | undefined,
    hold: (n: number) => boolean
  ): Promise<Read> {
    const max = this.o.testing?.maxRecordBytes ?? MAX_RECORD_BYTES;
    const decoder = bodyDecoder(encoding);
    if (decoder === undefined)
      return Promise.resolve({
        ok: false,
        answer: json(415, 'unsupported-media-type', 'the content encoding is not supported'),
      });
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
      const cut = setTimeout(() => source.destroy(new Error('deadline')), BODY_DEADLINE_MS);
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
                : { ok: false, answer: unavailable(1, 'too many records are being written') }
            );
          }
          if (busy)
            return resolve({
              ok: false,
              answer: unavailable(1, 'too many records are being written'),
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
}

/**
 * A start key may be any key the bucket client accepts: a listing continues after the last key the bucket listed,
 * which need not be a valid record key.
 */
function listedKey(k: string): boolean {
  return (
    Buffer.byteLength(k, 'utf8') <= 1024 - 256 &&
    // eslint-disable-next-line no-control-regex
    !/[\u0000-\u001f\u007f\\]/.test(k) &&
    !/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(k) &&
    !k.startsWith('/') &&
    !k.split('/').some((seg) => seg === '' || seg === '.' || seg === '..')
  );
}

/** A stored content type is answered only when it is plain printable text. */
function safeType(t: string | undefined): string {
  return t && PRINTABLE.test(t) ? t : 'application/octet-stream';
}
