/**
 * The runner's client for its owner's S3-compatible bucket (AWS S3, R2, MinIO, Wasabi, Backblaze B2, Hetzner).
 *
 * Settings every store accepts: path-style by default, checksums only when an operation requires them, and bodies
 * that are always a Buffer, so a PUT is a plain `content-length` request with no `aws-chunked` Content-Encoding and
 * no `x-amz-checksum-*`. A last request guard refuses (`bad_request`) any request that carries a `content-encoding` header or a
 * streaming payload, and a response with a Content-Encoding (other than identity) is refused: the host reads objects
 * the same way. Credentials come only from the runner's
 * config; they never reach a log line, an error or a frame.
 */
import {
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import type { Agent as HttpAgent } from 'node:http';
import type { Readable } from 'node:stream';
import type { BucketSelfTestCode } from '@crawlee-cloud/runner-protocol';
import type { BucketConfig } from '../config.js';

/** As the host's own bucket timeout. */
export const BUCKET_TIMEOUT_MS = 10_000;
/** A PUT over this size gets the long timeout. */
export const LARGE_PUT_BYTES = 1024 * 1024;
export const LARGE_PUT_TIMEOUT_MS = 120_000;

export const MAX_KEY_BYTES = 1024;

/** Limits a caller can put on one call, on top of the client's own: an abort signal and a shorter time limit. */
export interface CallOptions {
  signal?: AbortSignal;
  /** Never longer than this, whatever the size-based timeout says. */
  timeoutMs?: number;
}

/** Time allowed for a transfer of this size (as for a PUT: long over 1 MiB). */
export const timeoutFor = (bytes: number | null): number =>
  bytes !== null && bytes > LARGE_PUT_BYTES ? LARGE_PUT_TIMEOUT_MS : BUCKET_TIMEOUT_MS;

// eslint-disable-next-line no-control-regex
const CONTROL_RE = /[\u0000-\u001f\u007f\\]/;
const LONE_SURROGATE_RE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** One guard for every object key: refuses anything a store or a path could read as something else. */
function checkKey(op: BucketOp, key: string, prefix = false): void {
  const bad = () => new BucketError('bad_request', op, null);
  if (typeof key !== 'string') throw bad();
  const bare = prefix && key.endsWith('/') ? key.slice(0, -1) : key;
  if (prefix && key === '') return;
  if (
    Buffer.byteLength(key, 'utf8') > MAX_KEY_BYTES ||
    bare === '' ||
    CONTROL_RE.test(key) ||
    LONE_SURROGATE_RE.test(key)
  )
    throw bad();
  if (key.startsWith('/')) throw bad();
  for (const seg of bare.split('/')) if (seg === '' || seg === '.' || seg === '..') throw bad();
}

/** Node transport failures carry a string `code` (ECONNREFUSED, ENOTFOUND, ERR_TLS_...); anything else without a status is a setup error. */
const isTransportError = (e: { name?: string; code?: unknown }): boolean =>
  e.name === 'TimeoutError' || e.name === 'AbortError' || typeof e.code === 'string';

/** Stops reading a response so its socket is freed. */
function discard(body: unknown): void {
  try {
    (body as Readable | undefined)?.destroy?.();
  } catch {
    // already closed
  }
}

export type BucketOp = 'put' | 'get' | 'head' | 'delete' | 'list';

const COMMAND_OPS: Record<string, BucketOp> = {
  PutObjectCommand: 'put',
  GetObjectCommand: 'get',
  HeadObjectCommand: 'head',
  DeleteObjectCommand: 'delete',
  ListObjectsV2Command: 'list',
};

/** Carries a fixed code and the HTTP status; the text never includes credentials, a signature or a response body. */
export class BucketError extends Error {
  constructor(
    readonly code: BucketSelfTestCode,
    readonly op: BucketOp,
    readonly status: number | null
  ) {
    super(`bucket ${op} failed: ${code}${status !== null ? ` (HTTP ${status})` : ''}`);
    this.name = 'BucketError';
  }
}

export interface BucketClientOptions {
  /** Per-request timeout (default 10 s; 120 s for a transfer over 1 MiB). */
  timeoutMs?: number;
  /** Tests only: the HTTP agent (for example a pinned DNS lookup). */
  httpAgent?: HttpAgent;
}

export interface GetOptions extends CallOptions {
  /** Refuse an object (or a body) larger than this: `too_large`. */
  maxBytes?: number;
}

export interface BucketObject {
  body: Buffer;
  /** True when the store answered 206. */
  partial: boolean;
  /** The object's stored content type, when the store sent one. */
  contentType?: string;
}

const quiet = { debug() {}, info() {}, warn() {}, error() {} };

export class BucketClient {
  /** The normalised origin, for the self-test frame. */
  readonly endpoint: string;
  readonly bucket: string;
  readonly region: string;
  readonly pathStyle: boolean;
  private readonly s3: S3Client;
  private readonly timeoutMs: number | undefined;

  constructor(cfg: BucketConfig, opts: BucketClientOptions = {}) {
    // never fall back to the SDK's ambient chain: explicit keys or no client
    if (!cfg.credentials?.accessKeyId || !cfg.credentials.secretAccessKey)
      throw new Error('bucket credentials are required');
    this.endpoint = new URL(cfg.endpoint).origin;
    this.bucket = cfg.bucket;
    this.region = cfg.region;
    this.pathStyle = cfg.pathStyle;
    this.timeoutMs = opts.timeoutMs;
    this.s3 = new S3Client({
      endpoint: this.endpoint,
      region: cfg.region,
      forcePathStyle: cfg.pathStyle,
      requestChecksumCalculation: 'WHEN_REQUIRED',
      responseChecksumValidation: 'WHEN_REQUIRED',
      // one attempt: the caller owns retries and their timing
      maxAttempts: 1,
      logger: quiet,
      // explicit static credentials only: never the SDK's ambient chain (environment, profile, instance role)
      credentials: {
        accessKeyId: cfg.credentials.accessKeyId,
        secretAccessKey: cfg.credentials.secretAccessKey,
      },
      useFipsEndpoint: false,
      useDualstackEndpoint: false,
      ...(opts.httpAgent ? { requestHandler: { httpAgent: opts.httpAgent } } : {}),
    });
    // Last guard before signing: no Content-Encoding and no chunked/streaming payload, whatever the SDK would add.
    this.s3.middlewareStack.add(
      (next, context) => async (args) => {
        const req = args.request as { headers?: Record<string, string> };
        for (const [k, v] of Object.entries(req.headers ?? {}))
          if (
            k.toLowerCase() === 'content-encoding' ||
            (k.toLowerCase() === 'x-amz-content-sha256' && String(v).startsWith('STREAMING'))
          )
            throw new BucketError(
              'bad_request',
              COMMAND_OPS[context.commandName ?? ''] ?? 'put',
              null
            );
        return next(args);
      },
      { step: 'build', name: 'noContentEncoding', priority: 'low' }
    );
  }

  private async send<T>(
    op: BucketOp,
    run: (signal: AbortSignal, rearm: (ms: number) => void) => Promise<T>,
    ms: number,
    extra: CallOptions = {}
  ) {
    const ctl = new AbortController();
    const cap = (n: number): number =>
      extra.timeoutMs === undefined ? n : Math.max(1, Math.min(n, extra.timeoutMs));
    const abort = (): void => ctl.abort();
    if (extra.signal?.aborted) abort();
    else extra.signal?.addEventListener('abort', abort, { once: true });
    let timer = setTimeout(abort, cap(this.timeoutMs ?? ms));
    // a transfer whose size is learnt from the headers gets the time for that size, counted from now
    const rearm = (next: number) => {
      clearTimeout(timer);
      timer = setTimeout(abort, cap(this.timeoutMs ?? next));
    };
    try {
      return await run(ctl.signal, rearm);
    } catch (e) {
      throw this.toError(op, e, ctl.signal.aborted);
    } finally {
      clearTimeout(timer);
      extra.signal?.removeEventListener('abort', abort);
    }
  }

  private toError(op: BucketOp, e: unknown, timedOut: boolean): BucketError {
    if (e instanceof BucketError) return e;
    if (timedOut) return new BucketError('timeout', op, null);
    const err = e as {
      name?: string;
      code?: unknown;
      Code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const status = err.$metadata?.httpStatusCode ?? null;
    if (status === null) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError')
        return new BucketError('timeout', op, null);
      // transport failures are network errors; credential, endpoint and other client-side errors are setup errors
      return new BucketError(isTransportError(err) ? 'network_error' : 'bad_endpoint', op, null);
    }
    if (status >= 300 && status < 400) return new BucketError('redirect', op, status);
    if (status === 401 || status === 403) return new BucketError('access_denied', op, status);
    if (status === 404)
      return new BucketError(
        err.name === 'NoSuchBucket' || err.Code === 'NoSuchBucket' ? 'no_such_bucket' : 'not_found',
        op,
        status
      );
    if (status === 416) return new BucketError('bad_range', op, status);
    if (status === 413) return new BucketError('too_large', op, status);
    if (status === 400) return new BucketError('bad_request', op, status);
    if (op === 'put') return new BucketError('put_failed', op, status);
    if (op === 'delete') return new BucketError('delete_failed', op, status);
    return new BucketError('network_error', op, status);
  }

  async put(
    key: string,
    body: Buffer,
    contentType?: string,
    opts: CallOptions = {}
  ): Promise<void> {
    checkKey('put', key);
    const ms = timeoutFor(body.length);
    await this.send(
      'put',
      (signal) =>
        this.s3.send(
          new PutObjectCommand({
            Bucket: this.bucket,
            Key: key,
            Body: body,
            ContentLength: body.length,
            ...(contentType ? { ContentType: contentType } : {}),
          }),
          { abortSignal: signal }
        ),
      ms,
      opts
    );
  }

  /** The whole object. */
  async get(key: string, opts: GetOptions = {}): Promise<Buffer> {
    checkKey('get', key);
    return (await this.read(key, undefined, 0, -1, opts)).body;
  }

  /** The whole object and its stored content type. */
  async getObject(key: string, opts: GetOptions = {}): Promise<BucketObject> {
    checkKey('get', key);
    return this.read(key, undefined, 0, -1, opts);
  }

  /** Bytes `start` to `end`, both inclusive. A store that ignores the range gives `range_ignored`. */
  async getRange(key: string, start: number, end: number, opts: GetOptions = {}): Promise<Buffer> {
    checkKey('get', key);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start)
      throw new BucketError('bad_range', 'get', null);
    return (await this.read(key, `bytes=${start}-${end}`, start, end, opts)).body;
  }

  private read(
    key: string,
    range: string | undefined,
    start: number,
    end: number,
    opts: GetOptions
  ): Promise<BucketObject> {
    const max = opts.maxBytes;
    const expected = range ? end - start + 1 : (max ?? null);
    return this.send(
      'get',
      async (signal, rearm) => {
        const out = await this.s3.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            ...(range ? { Range: range } : {}),
          }),
          { abortSignal: signal }
        );
        const refuse = (code: BucketSelfTestCode, status: number): never => {
          discard(out.Body);
          throw new BucketError(code, 'get', status);
        };
        const status = out.$metadata.httpStatusCode ?? 200;
        if (out.ContentLength !== undefined) rearm(timeoutFor(out.ContentLength));
        const enc = out.ContentEncoding?.trim().toLowerCase();
        if (enc && enc !== 'identity') return refuse('content_encoded', status);
        if (max !== undefined && (out.ContentLength ?? 0) > max) return refuse('too_large', status);
        let span: number | null = null;
        if (range) {
          const want = end - start + 1;
          // 200: the store sent the whole object
          if (status !== 206 && (start > 0 || (out.ContentLength ?? 0) > want))
            return refuse('range_ignored', status);
          if (status === 206) {
            const m = /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(out.ContentRange ?? '');
            if (!m) return refuse('range_ignored', status);
            const a = Number(m[1]);
            const b = Number(m[2]);
            const total = m[3] === '*' ? null : Number(m[3]);
            // a short end is only the end of the object, and that needs a known total
            const shortOk = b < end && total !== null && b === total - 1;
            if (a !== start || b < start || b > end || (b < end && !shortOk))
              return refuse('range_ignored', status);
            span = b - a + 1;
          }
        }
        const limit = span ?? (range ? end - start + 1 : max);
        // with a known size the body is copied piece by piece into one buffer allocated up front: the pieces are not
        // kept, so held memory never doubles (a body past the size is refused)
        const cap = limit !== undefined ? Math.min(limit, out.ContentLength ?? limit) : undefined;
        const chunks: Buffer[] = [];
        const whole = cap !== undefined ? Buffer.allocUnsafe(cap) : undefined;
        let n = 0;
        if (out.Body)
          for await (const c of out.Body as Readable) {
            const buf = Buffer.isBuffer(c) ? c : Buffer.from(c as Uint8Array);
            if (limit !== undefined && n + buf.length > limit)
              return refuse(range ? 'range_ignored' : 'too_large', status);
            if (whole) {
              if (n + buf.length > whole.length)
                return refuse(range ? 'range_ignored' : 'too_large', status);
              buf.copy(whole, n);
            } else chunks.push(buf);
            n += buf.length;
          }
        // a 206 body must be exactly the span its Content-Range names
        if (span !== null && n !== span) return refuse('range_ignored', status);
        return {
          body: whole ? whole.subarray(0, n) : Buffer.concat(chunks),
          partial: status === 206,
          ...(out.ContentType ? { contentType: out.ContentType } : {}),
        };
      },
      timeoutFor(expected),
      opts
    );
  }

  /** Size and content type of an object (a stored content encoding is refused), or throws `not_found`. */
  async head(key: string, opts: CallOptions = {}): Promise<{ size: number; contentType?: string }> {
    checkKey('head', key);
    return this.send(
      'head',
      async (signal) => {
        const out = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
          abortSignal: signal,
        });
        const enc = out.ContentEncoding?.trim().toLowerCase();
        if (enc && enc !== 'identity') throw new BucketError('content_encoded', 'head', 200);
        return {
          size: out.ContentLength ?? 0,
          ...(out.ContentType ? { contentType: out.ContentType } : {}),
        };
      },
      BUCKET_TIMEOUT_MS,
      opts
    );
  }

  async delete(key: string, opts: CallOptions = {}): Promise<void> {
    checkKey('delete', key);
    await this.send(
      'delete',
      (signal) =>
        this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
          abortSignal: signal,
        }),
      BUCKET_TIMEOUT_MS,
      opts
    );
  }

  /** Keys under a prefix, at most `limit` (default 1000), one page. */
  async list(prefix: string, limit = 1000): Promise<{ key: string; size: number }[]> {
    checkKey('list', prefix, true);
    return this.send(
      'list',
      async (signal) => {
        const out = await this.s3.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            MaxKeys: Math.min(Math.max(1, limit), 1000),
          }),
          { abortSignal: signal }
        );
        return (out.Contents ?? []).flatMap((o) =>
          o.Key === undefined ? [] : [{ key: o.Key, size: o.Size ?? 0 }]
        );
      },
      BUCKET_TIMEOUT_MS
    );
  }

  /**
   * One page of keys under a prefix, in key order, after `startAfter` (a full key, itself checked). `truncated` says
   * more follow the last key returned.
   */
  async listPage(
    prefix: string,
    opts: { limit?: number; startAfter?: string; signal?: AbortSignal } = {}
  ): Promise<{ items: { key: string; size: number }[]; truncated: boolean }> {
    checkKey('list', prefix, true);
    // a start key may be a key the bucket itself listed, including a folder-like `x/` object
    if (opts.startAfter !== undefined) {
      if (opts.startAfter === '') throw new BucketError('bad_request', 'list', null);
      checkKey('list', opts.startAfter, true);
    }
    const max = Math.min(Math.max(1, opts.limit ?? 1000), 1000);
    return this.send(
      'list',
      async (signal) => {
        const out = await this.s3.send(
          new ListObjectsV2Command({
            Bucket: this.bucket,
            Prefix: prefix,
            MaxKeys: max,
            ...(opts.startAfter !== undefined ? { StartAfter: opts.startAfter } : {}),
          }),
          { abortSignal: signal }
        );
        return {
          items: (out.Contents ?? []).flatMap((o) =>
            o.Key === undefined ? [] : [{ key: o.Key, size: o.Size ?? 0 }]
          ),
          truncated: out.IsTruncated === true,
        };
      },
      BUCKET_TIMEOUT_MS,
      opts.signal ? { signal: opts.signal } : {}
    );
  }

  destroy(): void {
    this.s3.destroy();
  }
}
