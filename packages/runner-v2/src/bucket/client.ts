/**
 * The runner's client for its owner's S3-compatible bucket (AWS S3, R2, MinIO, Wasabi, Backblaze B2, Hetzner).
 *
 * Settings every store accepts: path-style by default, checksums only when an operation requires them, and bodies
 * that are always a Buffer, so a PUT is a plain `content-length` request with no `aws-chunked` Content-Encoding and
 * no `x-amz-checksum-*`. A last request middleware deletes any `content-encoding` header, and a response with one
 * (other than identity) is refused: the host reads objects the same way. Credentials come only from the runner's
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
import type { BucketSelfTestCode } from '@crawlee-cloud/runner-protocol';
import type { BucketConfig } from '../config.js';

/** As the host's own bucket timeout. */
export const BUCKET_TIMEOUT_MS = 10_000;
/** A PUT over this size gets the long timeout. */
export const LARGE_PUT_BYTES = 1024 * 1024;
export const LARGE_PUT_TIMEOUT_MS = 120_000;

export type BucketOp = 'put' | 'get' | 'head' | 'delete' | 'list';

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
  /** Per-request timeout (default 10 s; 120 s for a PUT over 1 MiB). */
  timeoutMs?: number;
  /** Tests only: the HTTP agent (for example a pinned DNS lookup). */
  httpAgent?: HttpAgent;
}

export interface BucketObject {
  body: Buffer;
  /** True when the store answered 206. */
  partial: boolean;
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
      ...(cfg.credentials ? { credentials: { ...cfg.credentials } } : {}),
      ...(opts.httpAgent ? { requestHandler: { httpAgent: opts.httpAgent } } : {}),
    });
    // Last guard: no Content-Encoding on the wire, whatever an operation or the SDK would add.
    this.s3.middlewareStack.add(
      (next) => async (args) => {
        const req = args.request as { headers?: Record<string, string> };
        if (req.headers)
          for (const k of Object.keys(req.headers))
            if (k.toLowerCase() === 'content-encoding') delete req.headers[k];
        return next(args);
      },
      { step: 'finalizeRequest', name: 'noContentEncoding', priority: 'low' }
    );
  }

  private async send<T>(op: BucketOp, run: (signal: AbortSignal) => Promise<T>, ms: number) {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), this.timeoutMs ?? ms);
    try {
      return await run(ctl.signal);
    } catch (e) {
      throw this.toError(op, e, ctl.signal.aborted);
    } finally {
      clearTimeout(timer);
    }
  }

  private toError(op: BucketOp, e: unknown, timedOut: boolean): BucketError {
    if (e instanceof BucketError) return e;
    if (timedOut) return new BucketError('timeout', op, null);
    const err = e as {
      name?: string;
      Code?: string;
      $metadata?: { httpStatusCode?: number };
    };
    const status = err.$metadata?.httpStatusCode ?? null;
    if (status === null) {
      if (err.name === 'TimeoutError' || err.name === 'AbortError')
        return new BucketError('timeout', op, null);
      return new BucketError('network_error', op, null);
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

  async put(key: string, body: Buffer, contentType?: string): Promise<void> {
    const ms = body.length > LARGE_PUT_BYTES ? LARGE_PUT_TIMEOUT_MS : BUCKET_TIMEOUT_MS;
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
      ms
    );
  }

  /** The whole object. */
  async get(key: string): Promise<Buffer> {
    return (await this.read(key, undefined)).body;
  }

  /** Bytes `start` to `end`, both inclusive. A store that ignores the range gives `range_ignored`. */
  async getRange(key: string, start: number, end: number): Promise<Buffer> {
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start)
      throw new BucketError('bad_range', 'get', null);
    return (await this.read(key, `bytes=${start}-${end}`, start, end)).body;
  }

  private read(key: string, range: string | undefined, start = 0, end = -1): Promise<BucketObject> {
    return this.send(
      'get',
      async (signal) => {
        const out = await this.s3.send(
          new GetObjectCommand({
            Bucket: this.bucket,
            Key: key,
            ...(range ? { Range: range } : {}),
          }),
          { abortSignal: signal }
        );
        const enc = out.ContentEncoding?.trim().toLowerCase();
        if (enc && enc !== 'identity') throw new BucketError('content_encoded', 'get', 200);
        const status = out.$metadata.httpStatusCode ?? 200;
        // 200 for a range request: the store sent the whole object
        if (range && status !== 206 && (start > 0 || (out.ContentLength ?? 0) > end - start + 1))
          throw new BucketError('range_ignored', 'get', status);
        const body = Buffer.from((await out.Body?.transformToByteArray()) ?? new Uint8Array());
        if (range && body.length > end - start + 1)
          throw new BucketError('range_ignored', 'get', status);
        return { body, partial: status === 206 };
      },
      BUCKET_TIMEOUT_MS
    );
  }

  /** Size and content encoding of an object, or throws `not_found`. */
  async head(key: string): Promise<{ size: number }> {
    return this.send(
      'head',
      async (signal) => {
        const out = await this.s3.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }), {
          abortSignal: signal,
        });
        const enc = out.ContentEncoding?.trim().toLowerCase();
        if (enc && enc !== 'identity') throw new BucketError('content_encoded', 'head', 200);
        return { size: out.ContentLength ?? 0 };
      },
      BUCKET_TIMEOUT_MS
    );
  }

  async delete(key: string): Promise<void> {
    await this.send(
      'delete',
      (signal) =>
        this.s3.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }), {
          abortSignal: signal,
        }),
      BUCKET_TIMEOUT_MS
    );
  }

  /** Keys under a prefix, at most `limit` (default 1000), one page. */
  async list(prefix: string, limit = 1000): Promise<{ key: string; size: number }[]> {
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

  destroy(): void {
    this.s3.destroy();
  }
}
