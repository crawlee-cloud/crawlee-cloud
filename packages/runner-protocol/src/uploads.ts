import { ipKind, normalizeHost } from './addresses.js';
import { isProxyUpstreamHost } from './runner-guards.js';

/**
 * Segment uploads: frames a runner and a host exchange so a run's dataset items reach object storage. Gated by the
 * `segment_upload` welcome feature. The frames never reach the state machine; like `pull_report`, each has its own
 * validator, nothing throws, and unknown fields are stripped.
 *
 * Flow: runner `segment_upload` -> host `segment_upload_url` (or `error`) -> runner PUTs the object ->
 * runner `segment_report` -> host `segment_reported` (or `error`).
 */

export const MAX_SEGMENT_BYTES = 16 * 1024 * 1024;
export const MAX_SEGMENT_SEQ = 9_999_999_999;
/** The most blocks a runner puts in one report, so the frame stays under its 60 000 byte cap. */
export const MAX_REPORT_BLOCKS = 400;
/** Bounds on a report's numbers; with the block cap they keep a report frame under the runner's frame cap. */
export const MAX_BLOCK_UNCOMPRESSED = 64 * 1024 * 1024;
export const MAX_ITEMS = 1_000_000_000;
export const MAX_UPLOAD_URL_LENGTH = 4096;
export const MAX_UPLOAD_KEY_LENGTH = 1024;
export const MAX_UPLOAD_HEADERS = 16;
export const MAX_UPLOAD_HEADER_VALUE_LENGTH = 1024;
/** A host refuses frames over this size. */
export const HOST_FRAME_CAP_BYTES = 80 * 1024;
/** A runner keeps its own frames under this size. */
export const RUNNER_FRAME_CAP_BYTES = 60_000;

/**
 * The one plain-id rule for run, dataset, key-value store and workspace ids in a file name or an object key: letters,
 * digits, `_` and `-` (the alphabet of the stock API's nanoid ids), 1 to 64 characters. No `.`, `/` or `\\`, so an id is
 * safe as one path segment and as one key segment.
 */
export const PLAIN_ID_RE = /^[A-Za-z0-9_-]{1,64}$/;
/** True for a string that is a plain id (see {@link PLAIN_ID_RE}). */
export const isPlainId = (v: unknown): v is string => typeof v === 'string' && PLAIN_ID_RE.test(v);
const ID_RE = PLAIN_ID_RE;
const SHA256_RE = /^[0-9a-f]{64}$/;
const KEY_RE = /^[A-Za-z0-9/._-]+$/;
const HEADER_NAME_RE = /^[a-z0-9!#$%&'*+.^_`|~-]{1,128}$/;
const PRINTABLE_RE = /^[ -~]*$/;
const REFUSED_HEADERS: readonly string[] = [
  'host',
  'authorization',
  'cookie',
  'content-encoding',
  'transfer-encoding',
  'connection',
  'te',
  'upgrade',
  'expect',
  'keep-alive',
  'proxy-authorization',
  'proxy-connection',
  'trailer',
];

type Result<T> = { ok: true; value: T } | { ok: false; error: string };

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const isInt = (v: unknown, min: number, max: number): v is number =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= min && v <= max;
const isId = (v: unknown): v is string => typeof v === 'string' && ID_RE.test(v);

// ---- runner to host: segment_upload ----

export interface SegmentUpload {
  type: 'segment_upload';
  runId: string;
  epoch: number;
  datasetId: string;
  seq: number;
  bytes: number;
  sha256: string;
}

/** Shared check for the runner (before sending) and the host (on receipt). */
export function validateSegmentUpload(input: unknown): Result<SegmentUpload> {
  try {
    if (!isObj(input)) return { ok: false, error: 'segment_upload must be an object' };
    const o = input;
    if (o.type !== 'segment_upload') return { ok: false, error: 'segment_upload: wrong type' };
    if (!isId(o.runId)) return { ok: false, error: 'segment_upload: invalid field "runId"' };
    if (!isInt(o.epoch, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))
      return { ok: false, error: 'segment_upload: invalid field "epoch"' };
    if (!isId(o.datasetId))
      return { ok: false, error: 'segment_upload: invalid field "datasetId"' };
    if (!isInt(o.seq, 0, MAX_SEGMENT_SEQ))
      return { ok: false, error: 'segment_upload: invalid field "seq"' };
    if (!isInt(o.bytes, 1, MAX_SEGMENT_BYTES))
      return { ok: false, error: 'segment_upload: invalid field "bytes"' };
    if (typeof o.sha256 !== 'string' || !SHA256_RE.test(o.sha256))
      return { ok: false, error: 'segment_upload: invalid field "sha256"' };
    return {
      ok: true,
      value: {
        type: 'segment_upload',
        runId: o.runId,
        epoch: o.epoch,
        datasetId: o.datasetId,
        seq: o.seq,
        bytes: o.bytes,
        sha256: o.sha256,
      },
    };
  } catch {
    return { ok: false, error: 'segment_upload: unreadable' };
  }
}

// ---- host to runner: segment_upload_url ----

export interface SegmentUploadUrl {
  type: 'segment_upload_url';
  runId: string;
  epoch: number;
  datasetId: string;
  seq: number;
  key: string;
  url: string;
  /** Opaque: the runner sends exactly these headers with the PUT. */
  headers: Record<string, string>;
  expiresAt: number;
}

export interface SegmentUploadExpectation {
  runId: string;
  epoch: number;
  datasetId: string;
  seq: number;
  bytes: number;
  /** Accept http to the literal 127.0.0.1 or [::1] (not the name localhost). For tests only; default false. */
  allowLoopbackHttp?: boolean;
}

// The package is pure (no URL global), so the authority is read by hand and anything unusual is refused.
const URL_RE = /^(https?):\/\/([^/?#\\\s]*)(?:[/?#][^\s\\]*)?$/i;
const portOk = (rest: string): boolean =>
  rest === '' ||
  (/^:\d{1,5}$/.test(rest) && Number(rest.slice(1)) >= 1 && Number(rest.slice(1)) <= 65535);

/**
 * Sees literals only: a host name that resolves to a refused address passes here. The PUT client must resolve the
 * name, check every address with `isRefusedAddress` and connect to that same address.
 */
function checkUploadUrl(url: unknown, allowLoopbackHttp: boolean): string | null {
  if (typeof url !== 'string' || url.length === 0 || url.length > MAX_UPLOAD_URL_LENGTH)
    return 'invalid field "url"';
  // eslint-disable-next-line no-control-regex
  if (/[\u0000- \u007f-\u009f]/.test(url)) return 'invalid field "url"';
  const m = URL_RE.exec(url);
  if (!m) return 'url must be https';
  const https = m[1]!.toLowerCase() === 'https';
  const authority = m[2]!;
  if (authority.includes('@')) return 'url must not carry credentials';
  let hostPart = authority;
  if (authority.startsWith('[')) {
    const end = authority.indexOf(']');
    if (end < 0) return 'invalid field "url"';
    hostPart = authority.slice(0, end + 1);
    if (!portOk(authority.slice(end + 1))) return 'invalid field "url"';
  } else {
    const c = authority.indexOf(':');
    if (c >= 0) {
      if (!portOk(authority.slice(c))) return 'invalid field "url"';
      hostPart = authority.slice(0, c);
    }
  }
  if (hostPart.includes('%')) return 'invalid field "url"';
  // brackets hold an IPv6 literal and nothing else; at most one trailing dot (normalizeHost strips them all)
  if (hostPart.startsWith('[')) {
    const inner = hostPart.slice(1, -1);
    if (inner.endsWith('.') || ipKind(inner) !== 6) return 'invalid field "url"';
  } else if (hostPart.endsWith('..')) return 'invalid field "url"';
  const host = normalizeHost(hostPart);
  if (host === '') return 'invalid field "url"';
  if (!https) {
    const local = host === '127.0.0.1' || host === '::1';
    return local && allowLoopbackHttp ? null : 'url must be https';
  }
  // One host policy with the proxy upstreams: a name needs a letter-initial last label (WHATWG "ends in a number":
  // 127.0x0.0.1, 127.0.0.0x1 and 0x7f.1 are addresses, not names), a literal must not be a refused address, and
  // localhost is out.
  if (!isProxyUpstreamHost(host)) return 'url points at a refused address';
  return null;
}

function checkUploadKey(key: unknown): boolean {
  if (typeof key !== 'string' || key.length === 0 || key.length > MAX_UPLOAD_KEY_LENGTH)
    return false;
  if (!KEY_RE.test(key) || key.startsWith('/')) return false;
  return key.split('/').every((s) => s !== '' && s !== '.' && s !== '..');
}

/**
 * Check a host's answer to a `segment_upload` before PUTting anything. `expected` is the request the runner sent;
 * the echoed ids must match it and `content-length` must equal its `bytes`. Headers other than the refused ones are kept.
 */
export function parseSegmentUploadUrl(
  input: unknown,
  expected: SegmentUploadExpectation
): Result<SegmentUploadUrl> {
  try {
    if (!isObj(input)) return { ok: false, error: 'segment_upload_url must be an object' };
    const o = input;
    if (o.type !== 'segment_upload_url')
      return { ok: false, error: 'segment_upload_url: wrong type' };
    if (o.runId !== expected.runId)
      return { ok: false, error: 'segment_upload_url: runId mismatch' };
    if (o.epoch !== expected.epoch)
      return { ok: false, error: 'segment_upload_url: epoch mismatch' };
    if (o.datasetId !== expected.datasetId)
      return { ok: false, error: 'segment_upload_url: datasetId mismatch' };
    if (o.seq !== expected.seq) return { ok: false, error: 'segment_upload_url: seq mismatch' };
    if (!checkUploadKey(o.key))
      return { ok: false, error: 'segment_upload_url: invalid field "key"' };
    const urlErr = checkUploadUrl(o.url, expected.allowLoopbackHttp === true);
    if (urlErr) return { ok: false, error: `segment_upload_url: ${urlErr}` };
    if (typeof o.expiresAt !== 'number' || !Number.isSafeInteger(o.expiresAt))
      return { ok: false, error: 'segment_upload_url: invalid field "expiresAt"' };
    const h = o.headers;
    if (
      !isObj(h) ||
      (Object.getPrototypeOf(h) !== Object.prototype && Object.getPrototypeOf(h) !== null)
    )
      return { ok: false, error: 'segment_upload_url: invalid field "headers"' };
    const names = Object.keys(h);
    if (names.length > MAX_UPLOAD_HEADERS)
      return { ok: false, error: 'segment_upload_url: too many headers' };
    const headers: Record<string, string> = {};
    for (const name of names) {
      const v = h[name];
      if (!HEADER_NAME_RE.test(name) || name === '__proto__')
        return { ok: false, error: 'segment_upload_url: invalid header name' };
      if (REFUSED_HEADERS.includes(name))
        return { ok: false, error: `segment_upload_url: header "${name}" is not allowed` };
      if (
        typeof v !== 'string' ||
        v.length > MAX_UPLOAD_HEADER_VALUE_LENGTH ||
        !PRINTABLE_RE.test(v)
      )
        return { ok: false, error: `segment_upload_url: invalid value for header "${name}"` };
      Object.defineProperty(headers, name, {
        value: v,
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
    if (headers['content-length'] !== String(expected.bytes))
      return { ok: false, error: 'segment_upload_url: content-length must equal the segment size' };
    return {
      ok: true,
      value: {
        type: 'segment_upload_url',
        runId: o.runId,
        epoch: o.epoch,
        datasetId: o.datasetId,
        seq: o.seq,
        key: o.key as string,
        url: o.url as string,
        headers,
        expiresAt: o.expiresAt,
      },
    };
  } catch {
    return { ok: false, error: 'segment_upload_url: unreadable' };
  }
}

// ---- runner to host: segment_report ----

export interface SegmentBlock {
  offset: number;
  compressedLength: number;
  uncompressedLength: number;
  firstItem: number;
  itemCount: number;
}

export interface SegmentReport {
  type: 'segment_report';
  runId: string;
  epoch: number;
  datasetId: string;
  seq: number;
  key: string;
  itemCount: number;
  bytes: number;
  blocks: SegmentBlock[];
}

/**
 * Shared check for the runner (before sending) and the host (on receipt). Blocks must be contiguous: each starts at the
 * previous offset plus its compressed length and at the previous `firstItem` plus its item count; `itemCount` is their
 * sum and their compressed lengths fit in `bytes`.
 */
export function validateSegmentReport(input: unknown): Result<SegmentReport> {
  try {
    if (!isObj(input)) return { ok: false, error: 'segment_report must be an object' };
    const o = input;
    if (o.type !== 'segment_report') return { ok: false, error: 'segment_report: wrong type' };
    if (!isId(o.runId)) return { ok: false, error: 'segment_report: invalid field "runId"' };
    if (!isInt(o.epoch, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))
      return { ok: false, error: 'segment_report: invalid field "epoch"' };
    if (!isId(o.datasetId))
      return { ok: false, error: 'segment_report: invalid field "datasetId"' };
    if (!isInt(o.seq, 0, MAX_SEGMENT_SEQ))
      return { ok: false, error: 'segment_report: invalid field "seq"' };
    if (!checkUploadKey(o.key)) return { ok: false, error: 'segment_report: invalid field "key"' };
    if (!isInt(o.itemCount, 1, MAX_ITEMS))
      return { ok: false, error: 'segment_report: invalid field "itemCount"' };
    if (!isInt(o.bytes, 1, MAX_SEGMENT_BYTES))
      return { ok: false, error: 'segment_report: invalid field "bytes"' };
    if (!Array.isArray(o.blocks) || o.blocks.length === 0)
      return { ok: false, error: 'segment_report: invalid field "blocks"' };
    if (o.blocks.length > MAX_REPORT_BLOCKS)
      return { ok: false, error: `segment_report: more than ${MAX_REPORT_BLOCKS} blocks` };
    const blocks: SegmentBlock[] = [];
    let at = 0;
    let items = 0;
    for (const raw of o.blocks as unknown[]) {
      if (!isObj(raw)) return { ok: false, error: 'segment_report: invalid block' };
      const { offset, compressedLength, uncompressedLength, firstItem, itemCount } = raw;
      if (
        !isInt(offset, 0, o.bytes) ||
        !isInt(compressedLength, 1, o.bytes) ||
        !isInt(uncompressedLength, 1, MAX_BLOCK_UNCOMPRESSED) ||
        !isInt(firstItem, 0, MAX_ITEMS) ||
        !isInt(itemCount, 1, MAX_ITEMS)
      )
        return { ok: false, error: 'segment_report: invalid block' };
      if (offset !== at)
        return { ok: false, error: 'segment_report: block offsets are not contiguous' };
      if (firstItem !== items)
        return { ok: false, error: 'segment_report: block firstItem values are not contiguous' };
      at += compressedLength;
      items += itemCount;
      if (!Number.isSafeInteger(at) || !Number.isSafeInteger(items))
        return { ok: false, error: 'segment_report: invalid block' };
      blocks.push({ offset, compressedLength, uncompressedLength, firstItem, itemCount });
    }
    if (items !== o.itemCount)
      return { ok: false, error: 'segment_report: itemCount does not equal the sum of the blocks' };
    if (at > o.bytes)
      return { ok: false, error: 'segment_report: blocks are larger than the segment' };
    return {
      ok: true,
      value: {
        type: 'segment_report',
        runId: o.runId,
        epoch: o.epoch,
        datasetId: o.datasetId,
        seq: o.seq,
        key: o.key as string,
        itemCount: o.itemCount,
        bytes: o.bytes,
        blocks,
      },
    };
  } catch {
    return { ok: false, error: 'segment_report: unreadable' };
  }
}

// ---- host to runner: segment_reported ----

export interface SegmentReported {
  type: 'segment_reported';
  runId: string;
  epoch: number;
  seq: number;
  key: string;
  firstItem: number;
  itemCount: number;
  /** False when the host already knew this key (a re-report). */
  created: boolean;
}

/** The report the runner sent; the receipt must answer exactly that one. */
export interface SegmentReportExpectation {
  runId: string;
  epoch: number;
  seq: number;
  key: string;
}

export function parseSegmentReported(
  input: unknown,
  expected: SegmentReportExpectation
): Result<SegmentReported> {
  try {
    if (!isObj(input)) return { ok: false, error: 'segment_reported must be an object' };
    const o = input;
    if (o.type !== 'segment_reported') return { ok: false, error: 'segment_reported: wrong type' };
    if (!isId(o.runId)) return { ok: false, error: 'segment_reported: invalid field "runId"' };
    if (
      o.runId !== expected.runId ||
      o.epoch !== expected.epoch ||
      o.seq !== expected.seq ||
      o.key !== expected.key
    )
      return { ok: false, error: 'segment_reported: does not answer this report' };
    if (!isInt(o.epoch, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER))
      return { ok: false, error: 'segment_reported: invalid field "epoch"' };
    if (!isInt(o.seq, 0, MAX_SEGMENT_SEQ))
      return { ok: false, error: 'segment_reported: invalid field "seq"' };
    if (!checkUploadKey(o.key))
      return { ok: false, error: 'segment_reported: invalid field "key"' };
    if (!isInt(o.firstItem, 0, Number.MAX_SAFE_INTEGER))
      return { ok: false, error: 'segment_reported: invalid field "firstItem"' };
    if (!isInt(o.itemCount, 1, Number.MAX_SAFE_INTEGER))
      return { ok: false, error: 'segment_reported: invalid field "itemCount"' };
    if (typeof o.created !== 'boolean')
      return { ok: false, error: 'segment_reported: invalid field "created"' };
    return {
      ok: true,
      value: {
        type: 'segment_reported',
        runId: o.runId,
        epoch: o.epoch,
        seq: o.seq,
        key: o.key,
        firstItem: o.firstItem,
        itemCount: o.itemCount,
        created: o.created,
      },
    };
  } catch {
    return { ok: false, error: 'segment_reported: unreadable' };
  }
}

// ---- host to runner: refusals ----

export const UPLOAD_ERROR_CODES = [
  'invalid_message',
  'stale_seq',
  'not_lease_holder',
  'wrong_dataset',
  'frozen',
  'read_only',
  'segment_exists',
  'too_many_uploads',
  'storage_limit',
  'storage_unavailable',
  'grant_expired',
  'segment_conflict',
] as const;
export type UploadErrorCode = (typeof UPLOAD_ERROR_CODES)[number];

export interface UploadError {
  type: 'error';
  code: string;
  runId: string | null;
  seq: number;
}

/**
 * An `error` frame that answers an upload or a report: it names a `seq`. Anything else (a log error carries no `seq`,
 * `seq: null`) is not ours and gives null. `code` is kept as sent, so an unknown code still classifies (as permanent).
 */
export function parseUploadError(input: unknown): UploadError | null {
  try {
    if (!isObj(input) || input.type !== 'error') return null;
    if (typeof input.code !== 'string' || !/^[a-z0-9_]{1,64}$/.test(input.code)) return null;
    if (!isInt(input.seq, 0, MAX_SEGMENT_SEQ)) return null;
    const runId = input.runId;
    if (runId !== null && !isId(runId)) return null;
    return { type: 'error', code: input.code, runId, seq: input.seq };
  } catch {
    return null;
  }
}

export type UploadErrorClass = 'bump' | 'retry_later' | 'lease_lost' | 'permanent';

/**
 * What a runner does with a refusal. `bump`: upload again under a new `seq`. `retry_later`: back off, then retry
 * under a fresh `seq`. `lease_lost`: stop, the run is no longer ours. `permanent`: give up on this segment.
 */
export function classifyUploadError(code: string): UploadErrorClass {
  switch (code) {
    case 'stale_seq':
    case 'segment_exists':
    case 'grant_expired':
      return 'bump';
    case 'too_many_uploads':
    case 'storage_unavailable':
    case 'read_only':
    case 'frozen':
      return 'retry_later';
    case 'not_lease_holder':
      return 'lease_lost';
    default:
      return 'permanent';
  }
}

/**
 * The one key a runner accepts for a segment grant: `<workspaceId>/datasets/<datasetId>/<runId>/<epoch>/<seq>.jsonl.gz`
 * (`epoch` and `seq` unpadded). A runner refuses any other key, in every storage mode.
 */
export function segmentKey(p: {
  workspaceId: string;
  datasetId: string;
  runId: string;
  epoch: number;
  seq: number;
}): string {
  return `${p.workspaceId}/datasets/${p.datasetId}/${p.runId}/${p.epoch}/${p.seq}.jsonl.gz`;
}

// ---- spec: storage mode ----

export type StorageMode = 'linked' | 'private' | 'host';

/**
 * The job spec's `storageMode` as a closed choice. `linked` and `private` mean the runner uses its own bucket
 * credentials; any other string, or an absent field, is `host` (the host's own storage). A value that is neither a
 * string nor absent is malformed and gives null. The spec carries no bucket and no credentials.
 *
 * Rule for hosts: send `linked` or `private` only to a runner that has sent `bucket_self_test` with `ok: true` on the
 * current connection. A runner without the feature never sends that frame and treats the value as the host's own
 * storage, so it would write everything to host storage.
 */
export function parseStorageMode(v: unknown): StorageMode | null {
  if (v === undefined) return 'host';
  if (typeof v !== 'string') return null;
  // A near-miss of a bucket mode ('Linked', 'private ') is refused, never silently read as the host's own storage.
  // A host must only send a new mode value to runners that advertise a feature for it: older runners read any
  // unknown value as `host`.
  const norm = v.trim().toLowerCase();
  if (v !== norm && (norm === 'linked' || norm === 'private')) return null;
  return v === 'linked' || v === 'private' ? v : 'host';
}

// ---- runner to host: bucket_self_test ----

export const BUCKET_SELF_TEST_STEPS = ['put', 'get', 'range', 'delete'] as const;
export type BucketSelfTestStep = (typeof BUCKET_SELF_TEST_STEPS)[number];

export const BUCKET_SELF_TEST_CODES = [
  'bad_request',
  'access_denied',
  'not_found',
  'bad_range',
  'timeout',
  'network_error',
  'redirect',
  'content_encoded',
  'too_large',
  'range_ignored',
  'no_such_bucket',
  'put_failed',
  'content_mismatch',
  'delete_failed',
  'bad_endpoint',
] as const;
export type BucketSelfTestCode = (typeof BUCKET_SELF_TEST_CODES)[number];

export const MAX_BUCKET_NAME_LENGTH = 255;
export const MAX_BUCKET_REGION_LENGTH = 64;
export const MAX_BUCKET_ENDPOINT_LENGTH = 255;

export interface BucketSelfTest {
  type: 'bucket_self_test';
  /** True when the runner wrote, read and deleted its test object. */
  ok: boolean;
  /** False when the runner has no bucket configured; then nothing was tested. */
  configured: boolean;
  at: number;
  /** The origin only: scheme, host and optional port. */
  endpoint?: string;
  bucket?: string;
  region?: string;
  pathStyle?: boolean;
  /** The step that failed; only with `ok: false`. */
  step?: BucketSelfTestStep;
  /** Why it failed; never with `ok: true`. */
  code?: BucketSelfTestCode;
  /** The bucket's HTTP status, or null. */
  status?: number | null;
}

const ENDPOINT_RE =
  /^https?:\/\/(?:[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?|\[[0-9A-Fa-f:.]+\])(?::\d{1,5})?$/;
const BUCKET_RE = /^[A-Za-z0-9._-]+$/;
const REGION_RE = /^[A-Za-z0-9._-]+$/;
const SECRET_FIELD_RE =
  /access|secret|credential|token|password|passwd|authorization|signature|session/i;

/**
 * Shared check for the runner (before sending) and the host (on receipt). A frame carrying a field named like key
 * material is refused outright, not stripped; other unknown fields are stripped.
 */
export function validateBucketSelfTest(input: unknown): Result<BucketSelfTest> {
  try {
    if (!isObj(input)) return { ok: false, error: 'bucket_self_test must be an object' };
    const o = input;
    if (o.type !== 'bucket_self_test') return { ok: false, error: 'bucket_self_test: wrong type' };
    for (const k of Object.keys(o))
      if (SECRET_FIELD_RE.test(k))
        return { ok: false, error: 'bucket_self_test: credential fields are not allowed' };
    if (typeof o.ok !== 'boolean')
      return { ok: false, error: 'bucket_self_test: invalid field "ok"' };
    if (typeof o.configured !== 'boolean')
      return { ok: false, error: 'bucket_self_test: invalid field "configured"' };
    if (!isInt(o.at, 0, Number.MAX_SAFE_INTEGER))
      return { ok: false, error: 'bucket_self_test: invalid field "at"' };
    const value: BucketSelfTest = {
      type: 'bucket_self_test',
      ok: o.ok,
      configured: o.configured,
      at: o.at,
    };
    if (o.ok && !o.configured)
      return { ok: false, error: 'bucket_self_test: ok requires a configured bucket' };
    if (o.endpoint !== undefined) {
      if (
        typeof o.endpoint !== 'string' ||
        o.endpoint.length > MAX_BUCKET_ENDPOINT_LENGTH ||
        !ENDPOINT_RE.test(o.endpoint)
      )
        return { ok: false, error: 'bucket_self_test: invalid field "endpoint"' };
      value.endpoint = o.endpoint;
    }
    if (o.bucket !== undefined) {
      if (
        typeof o.bucket !== 'string' ||
        o.bucket.length === 0 ||
        o.bucket.length > MAX_BUCKET_NAME_LENGTH ||
        !BUCKET_RE.test(o.bucket)
      )
        return { ok: false, error: 'bucket_self_test: invalid field "bucket"' };
      value.bucket = o.bucket;
    }
    if (o.region !== undefined) {
      if (
        typeof o.region !== 'string' ||
        o.region.length === 0 ||
        o.region.length > MAX_BUCKET_REGION_LENGTH ||
        !REGION_RE.test(o.region)
      )
        return { ok: false, error: 'bucket_self_test: invalid field "region"' };
      value.region = o.region;
    }
    if (o.pathStyle !== undefined) {
      if (typeof o.pathStyle !== 'boolean')
        return { ok: false, error: 'bucket_self_test: invalid field "pathStyle"' };
      value.pathStyle = o.pathStyle;
    }
    if (o.step !== undefined) {
      if (o.ok || !(BUCKET_SELF_TEST_STEPS as readonly unknown[]).includes(o.step))
        return { ok: false, error: 'bucket_self_test: invalid field "step"' };
      value.step = o.step as BucketSelfTestStep;
    }
    if (o.code !== undefined) {
      if (o.ok || !(BUCKET_SELF_TEST_CODES as readonly unknown[]).includes(o.code))
        return { ok: false, error: 'bucket_self_test: invalid field "code"' };
      value.code = o.code as BucketSelfTestCode;
    }
    if (o.status !== undefined) {
      if (o.status !== null && !isInt(o.status, 100, 599))
        return { ok: false, error: 'bucket_self_test: invalid field "status"' };
      value.status = o.status;
    }
    return { ok: true, value };
  } catch {
    return { ok: false, error: 'bucket_self_test: unreadable' };
  }
}
