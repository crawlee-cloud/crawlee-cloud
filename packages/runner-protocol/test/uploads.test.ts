import { describe, expect, it } from 'vitest';
import {
  RUNNER_FEATURES,
  BUCKET_SELF_TEST_CODES,
  parseStorageMode,
  segmentKey,
  validateBucketSelfTest,
  RUNNER_FRAME_CAP_BYTES,
  UPLOAD_ERROR_CODES,
  classifyUploadError,
  parseSegmentReported,
  parseSegmentUploadUrl,
  parseUploadError,
  parseWelcomeFeatures,
  validateSegmentReport,
  validateSegmentUpload,
  isPlainId,
} from '../src/index.js';

const SHA = 'a'.repeat(64);
const up = () => ({
  type: 'segment_upload',
  runId: 'run1',
  epoch: 2,
  datasetId: 'ds1',
  seq: 0,
  bytes: 1000,
  sha256: SHA,
});
const base = { runId: 'run1', epoch: 2, datasetId: 'ds1', seq: 0, bytes: 1000 };
const exp = { ...base, allowLoopbackHttp: true };
const urlFrame = () => ({
  type: 'segment_upload_url',
  runId: 'run1',
  epoch: 2,
  datasetId: 'ds1',
  seq: 0,
  key: 'ws1/datasets/ds1/run1/2/0.jsonl.gz',
  url: 'https://store.example.net/obj?sig=abc',
  headers: { 'content-length': '1000' },
  expiresAt: 1_700_000_300_000,
});
const block = (offset: number, firstItem: number, n = 2, len = 10) => ({
  offset,
  compressedLength: len,
  uncompressedLength: 50,
  firstItem,
  itemCount: n,
});
const rep = () => ({
  type: 'segment_report',
  runId: 'run1',
  epoch: 2,
  datasetId: 'ds1',
  seq: 0,
  key: 'ws1/datasets/ds1/run1/2/0.jsonl.gz',
  itemCount: 4,
  bytes: 1000,
  blocks: [block(0, 0), block(10, 2)],
});

describe('validateSegmentUpload', () => {
  it('round-trips and strips unknown fields', () => {
    expect(validateSegmentUpload({ ...up(), extra: 1 })).toEqual({ ok: true, value: up() });
  });
  const bad: [string, Record<string, unknown>, string][] = [
    ['runId slash', { runId: 'a/b' }, 'runId'],
    ['runId 65', { runId: 'a'.repeat(65) }, 'runId'],
    ['datasetId slash', { datasetId: 'a/b' }, 'datasetId'],
    ['seq -1', { seq: -1 }, 'seq'],
    ['seq 1e10', { seq: 1e10 }, 'seq'],
    ['bytes 0', { bytes: 0 }, 'bytes'],
    ['bytes over', { bytes: 16 * 1024 * 1024 + 1 }, 'bytes'],
    ['upper sha', { sha256: 'A'.repeat(64) }, 'sha256'],
    ['non-hex sha', { sha256: 'g'.repeat(64) }, 'sha256'],
    ['epoch float', { epoch: 1.5 }, 'epoch'],
  ];
  for (const [name, patch, field] of bad)
    it(`refuses ${name}`, () => {
      const r = validateSegmentUpload({ ...up(), ...patch });
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.error).toContain(`"${field}"`);
    });
  it('accepts bytes at the cap and seq at the max', () => {
    expect(validateSegmentUpload({ ...up(), bytes: 16 * 1024 * 1024, seq: 9_999_999_999 }).ok).toBe(
      true
    );
  });
});

describe('parseSegmentUploadUrl', () => {
  it('accepts a good frame', () => {
    expect(parseSegmentUploadUrl(urlFrame(), exp)).toEqual({ ok: true, value: urlFrame() });
  });
  it('refuses a mismatched echo', () => {
    for (const patch of [{ seq: 1 }, { runId: 'other' }, { epoch: 3 }, { datasetId: 'x' }])
      expect(parseSegmentUploadUrl({ ...urlFrame(), ...patch }, exp).ok).toBe(false);
  });
  it('requires https, except http to the literal loopback addresses', () => {
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'http://example.com/x' }, exp).ok).toBe(
      false
    );
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'http://127.0.0.1:9000/x' }, exp).ok).toBe(
      true
    );
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'http://[::1]:9000/x' }, exp).ok).toBe(true);
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'http://localhost:9000/x' }, exp).ok).toBe(
      false
    );
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'ftp://example.com/x' }, exp).ok).toBe(
      false
    );
  });
  it('refuses loopback http unless the caller allows it', () => {
    for (const url of ['http://127.0.0.1:9000/x', 'http://[::1]/x', 'http://localhost/x'])
      expect(parseSegmentUploadUrl({ ...urlFrame(), url }, base).ok).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://127.0.0.1/x' }, exp).ok).toBe(
      false
    );
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://localhost/x' }, exp).ok).toBe(
      false
    );
  });
  it('refuses non-canonical IPv4 spellings, with and without a trailing dot', () => {
    const hosts = [
      '127.0x0.0.1',
      '127.0.0.0x1',
      '127.0.0.0X1',
      '169.254.0xa9.0xfe',
      '10.0.0.0x1',
      '0X7F.1',
      '8.8.8.0x8',
      '1.2.3.0x4',
      '2130706433',
      '0x7f.1',
      '127.1',
      '010.0.0.1',
    ];
    for (const h of hosts)
      for (const dot of ['', '.'])
        expect(
          parseSegmentUploadUrl({ ...urlFrame(), url: `https://${h}${dot}/` }, exp).ok,
          h + dot
        ).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://8.8.8.8./x' }, exp).ok).toBe(true);
  });
  it('refuses bracketed non-IPv6 hosts and repeated trailing dots', () => {
    for (const h of [
      '[foo.com]',
      '[example.com]:443',
      '[1.2.3.4]',
      '[2606:4700::1111.]',
      'ex.com..',
      '8.8.8.8..',
    ])
      expect(parseSegmentUploadUrl({ ...urlFrame(), url: `https://${h}/x` }, exp).ok, h).toBe(
        false
      );
    expect(
      parseSegmentUploadUrl({ ...urlFrame(), url: 'https://[2606:4700::1111]:443/x' }, exp).ok
    ).toBe(true);
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://ex.com./x' }, exp).ok).toBe(true);
  });
  it('refuses zone ids and ports over 65535', () => {
    expect(
      parseSegmentUploadUrl({ ...urlFrame(), url: 'https://[fe80::1%25eth0]/x' }, exp).ok
    ).toBe(false);
    expect(
      parseSegmentUploadUrl({ ...urlFrame(), url: 'https://example.com:65536/x' }, exp).ok
    ).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://example.com:0/x' }, exp).ok).toBe(
      false
    );
    expect(
      parseSegmentUploadUrl({ ...urlFrame(), url: 'https://example.com:65535/x' }, exp).ok
    ).toBe(true);
  });
  it('refuses userinfo, literal refused addresses and long urls', () => {
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://u:p@example.com/x' }, exp).ok).toBe(
      false
    );
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://u@example.com/x' }, exp).ok).toBe(
      false
    );
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://169.254.169.254/x' }, exp).ok).toBe(
      false
    );
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://10.0.0.1/x' }, exp).ok).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'https://127.0.0.1/x' }, exp).ok).toBe(
      false
    );
    expect(
      parseSegmentUploadUrl({ ...urlFrame(), url: 'https://[::ffff:10.0.0.1]/x' }, exp).ok
    ).toBe(false);
    expect(
      parseSegmentUploadUrl({ ...urlFrame(), url: `https://example.com/${'a'.repeat(4096)}` }, exp)
        .ok
    ).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), url: 'not a url' }, exp).ok).toBe(false);
    for (const h of ['2130706433', '0x7f.1', '127.1', 'a b', 'ex\\ample.com', 'example.com:99x'])
      expect(parseSegmentUploadUrl({ ...urlFrame(), url: `https://${h}/x` }, exp).ok).toBe(false);
    expect(
      parseSegmentUploadUrl(
        { ...urlFrame(), url: 'https://bucket.s3.example.com:443/x?a=b#c' },
        exp
      ).ok
    ).toBe(true);
  });
  it('refuses forbidden headers in any case', () => {
    for (const name of [
      'content-encoding',
      'Content-Encoding',
      'host',
      'authorization',
      'cookie',
      'transfer-encoding',
      'connection',
      'te',
      'upgrade',
      'expect',
      'keep-alive',
      'proxy-authorization',
      'proxy-connection',
      'trailer',
    ])
      expect(
        parseSegmentUploadUrl(
          { ...urlFrame(), headers: { 'content-length': '1000', [name]: 'x' } },
          exp
        ).ok
      ).toBe(false);
  });
  it('requires content-length to equal bytes', () => {
    expect(
      parseSegmentUploadUrl({ ...urlFrame(), headers: { 'content-length': '999' } }, exp).ok
    ).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), headers: {} }, exp).ok).toBe(false);
  });
  it('keeps an unknown extra header', () => {
    const headers = { 'content-length': '1000', 'x-amz-content-sha256': 'abc' };
    const r = parseSegmentUploadUrl({ ...urlFrame(), headers }, exp);
    expect(r.ok && r.value.headers).toEqual(headers);
  });
  it('bounds headers', () => {
    const many: Record<string, string> = { 'content-length': '1000' };
    for (let i = 0; i < 16; i++) many[`x-h${i}`] = 'v';
    expect(parseSegmentUploadUrl({ ...urlFrame(), headers: many }, exp).ok).toBe(false);
    expect(
      parseSegmentUploadUrl(
        { ...urlFrame(), headers: { 'content-length': '1000', 'x-a': 'a\nb' } },
        exp
      ).ok
    ).toBe(false);
    expect(
      parseSegmentUploadUrl(
        { ...urlFrame(), headers: { 'content-length': '1000', 'x-a': 'a'.repeat(1025) } },
        exp
      ).ok
    ).toBe(false);
    expect(
      parseSegmentUploadUrl(
        { ...urlFrame(), headers: { 'content-length': '1000', 'X-Upper': 'a' } },
        exp
      ).ok
    ).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), headers: [] }, exp).ok).toBe(false);
  });
  it('validates the key generically', () => {
    for (const key of ['a/../b', 'a/./b', '/a/b', 'a//b', 'a/b c', '', 'a/b/', 'a'.repeat(1025)])
      expect(parseSegmentUploadUrl({ ...urlFrame(), key }, exp).ok).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), key: 'any/other.layout_1-x' }, exp).ok).toBe(
      true
    );
  });
  it('needs a finite expiresAt and strips unknown fields', () => {
    expect(parseSegmentUploadUrl({ ...urlFrame(), expiresAt: Infinity }, exp).ok).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), expiresAt: '1' }, exp).ok).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), expiresAt: 1.5 }, exp).ok).toBe(false);
    expect(parseSegmentUploadUrl({ ...urlFrame(), extra: 'x' }, exp)).toEqual({
      ok: true,
      value: urlFrame(),
    });
  });
});

describe('validateSegmentReport', () => {
  it('accepts a good report and strips unknown fields', () => {
    const r = validateSegmentReport({
      ...rep(),
      extra: 1,
      blocks: [{ ...block(0, 0), x: 1 }, block(10, 2)],
    });
    expect(r).toEqual({ ok: true, value: rep() });
  });
  it('caps blocks at 400', () => {
    const mk = (n: number) => ({
      ...rep(),
      itemCount: n,
      bytes: 100000,
      blocks: Array.from({ length: n }, (_, i) => block(i * 10, i, 1)),
    });
    expect(validateSegmentReport(mk(400)).ok).toBe(true);
    expect(validateSegmentReport(mk(401)).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), blocks: [] }).ok).toBe(false);
  });
  it('refuses non-contiguous offsets or firstItem', () => {
    expect(validateSegmentReport({ ...rep(), blocks: [block(0, 0), block(11, 2)] }).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), blocks: [block(0, 0), block(10, 3)] }).ok).toBe(false);
  });
  it('refuses an itemCount that is not the sum, and blocks larger than bytes', () => {
    expect(validateSegmentReport({ ...rep(), itemCount: 5 }).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), bytes: 15 }).ok).toBe(false);
  });
  it('bounds block fields', () => {
    const one = (b: Record<string, number>) => ({
      ...rep(),
      itemCount: b.itemCount ?? 2,
      blocks: [{ ...block(0, 0), ...b }],
    });
    expect(validateSegmentReport(one({ compressedLength: 1001 })).ok).toBe(false);
    expect(validateSegmentReport(one({ uncompressedLength: 64 * 1024 * 1024 + 1 })).ok).toBe(false);
    expect(validateSegmentReport(one({ itemCount: 1e9 + 1 })).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), itemCount: 1e9 + 1 }).ok).toBe(false);
    expect(validateSegmentReport(one({ uncompressedLength: 64 * 1024 * 1024 })).ok).toBe(true);
  });
  it('keeps a maximal report under the runner frame cap', () => {
    const big = {
      ...rep(),
      key: 'a'.repeat(1024),
      runId: 'r'.repeat(64),
      datasetId: 'd'.repeat(64),
      seq: 9_999_999_999,
      epoch: 9_007_199_254_740_991,
      itemCount: 999_999_999,
      bytes: 16 * 1024 * 1024,
      blocks: Array.from({ length: 400 }, () => ({
        offset: 16 * 1024 * 1024,
        compressedLength: 16 * 1024 * 1024,
        uncompressedLength: 64 * 1024 * 1024,
        firstItem: 999_999_999,
        itemCount: 999_999_999,
      })),
    };
    expect(JSON.stringify(big).length).toBeLessThan(RUNNER_FRAME_CAP_BYTES);
  });
  it('refuses bad block fields and ids', () => {
    expect(
      validateSegmentReport({ ...rep(), blocks: [{ ...block(0, 0), compressedLength: 0 }] }).ok
    ).toBe(false);
    expect(
      validateSegmentReport({ ...rep(), blocks: [{ ...block(0, 0), itemCount: 1.5 }] }).ok
    ).toBe(false);
    expect(validateSegmentReport({ ...rep(), blocks: [null] }).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), runId: 'a/b' }).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), key: '../x' }).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), bytes: 16 * 1024 * 1024 + 1 }).ok).toBe(false);
  });
});

describe('parseSegmentReported', () => {
  const good = {
    type: 'segment_reported',
    runId: 'run1',
    epoch: 2,
    seq: 0,
    key: 'ws1/datasets/ds1/run1/2/0.jsonl.gz',
    firstItem: 10,
    itemCount: 4,
    created: false,
  };
  const want = { runId: 'run1', epoch: 2, seq: 0, key: good.key };
  it('refuses a receipt for another report', () => {
    for (const patch of [{ runId: 'r2' }, { epoch: 3 }, { seq: 1 }, { key: 'other/key' }])
      expect(parseSegmentReported({ ...good, ...patch }, want).ok).toBe(false);
  });
  it('accepts and strips', () => {
    expect(parseSegmentReported({ ...good, extra: 1 }, want)).toEqual({ ok: true, value: good });
  });
  it('refuses bad fields', () => {
    expect(parseSegmentReported({ ...good, created: 'yes' }, want).ok).toBe(false);
    expect(parseSegmentReported({ ...good, firstItem: -1 }, want).ok).toBe(false);
    expect(parseSegmentReported({ ...good, key: 'a/../b' }, { ...want, key: 'a/../b' }).ok).toBe(
      false
    );
  });
});

describe('parseUploadError / classifyUploadError', () => {
  it('reads an upload error', () => {
    expect(
      parseUploadError({ type: 'error', code: 'stale_seq', runId: 'run1', seq: 3, x: 1 })
    ).toEqual({
      type: 'error',
      code: 'stale_seq',
      runId: 'run1',
      seq: 3,
    });
    expect(
      parseUploadError({ type: 'error', code: 'invalid_message', runId: null, seq: 0 })?.runId
    ).toBeNull();
  });
  it('ignores errors that are not ours', () => {
    expect(parseUploadError({ type: 'error', code: 'backpressure', runId: 'x' })).toBeNull();
    expect(
      parseUploadError({ type: 'error', code: 'stale_seq', runId: 'x', seq: null })
    ).toBeNull();
    expect(parseUploadError({ type: 'other', code: 'stale_seq', runId: 'x', seq: 1 })).toBeNull();
    expect(parseUploadError({ type: 'error', code: 'stale_seq', runId: 'a/b', seq: 1 })).toBeNull();
    for (const code of ['Stale', 'a b', 'x'.repeat(65), '', 'a\nb'])
      expect(parseUploadError({ type: 'error', code, runId: 'x', seq: 1 })).toBeNull();
  });
  it('classifies every code', () => {
    const want: Record<string, string> = {
      stale_seq: 'bump',
      segment_exists: 'bump',
      grant_expired: 'bump',
      too_many_uploads: 'retry_later',
      storage_unavailable: 'retry_later',
      read_only: 'retry_later',
      frozen: 'retry_later',
      not_lease_holder: 'lease_lost',
      wrong_dataset: 'permanent',
      invalid_message: 'permanent',
      storage_limit: 'permanent',
      segment_conflict: 'permanent',
    };
    for (const c of UPLOAD_ERROR_CODES) expect(classifyUploadError(c)).toBe(want[c]);
    expect(Object.keys(want).sort()).toEqual([...UPLOAD_ERROR_CODES].sort());
    expect(classifyUploadError('mystery')).toBe('permanent');
  });
});

describe('features', () => {
  it('lists segment_upload and leaves parseWelcomeFeatures alone', () => {
    expect(RUNNER_FEATURES).toContain('segment_upload');
    expect(parseWelcomeFeatures(['segment_upload', 5, 'x'])).toEqual(['segment_upload', 'x']);
  });
});

describe('hostile input', () => {
  const boom = {
    get type(): string {
      throw new Error('boom');
    },
  };
  const proto = JSON.parse('{"__proto__":{"a":1},"type":"segment_upload","runId":"__proto__"}');
  const hostile: unknown[] = [
    boom,
    proto,
    [],
    null,
    undefined,
    'x',
    5,
    () => 1,
    Object.create(null),
  ];
  it('never throws', () => {
    for (const h of hostile) {
      expect(() => validateSegmentUpload(h)).not.toThrow();
      expect(() => validateSegmentReport(h)).not.toThrow();
      expect(() => parseSegmentUploadUrl(h, exp)).not.toThrow();
      expect(() =>
        parseSegmentReported(h, { runId: 'a', epoch: 1, seq: 0, key: 'k' })
      ).not.toThrow();
      expect(() => parseUploadError(h)).not.toThrow();
      expect(validateSegmentUpload(h).ok).toBe(false);
      expect(parseUploadError(h)).toBeNull();
    }
  });
  it('survives hostile headers, blocks and url getters', () => {
    const hdrs = JSON.parse('{"__proto__":"x","content-length":"1000"}');
    expect(parseSegmentUploadUrl({ ...urlFrame(), headers: hdrs }, exp).ok).toBe(false);
    const throwing = {
      ...urlFrame(),
      get url(): string {
        throw new Error('x');
      },
    };
    expect(parseSegmentUploadUrl(throwing, exp).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), blocks: [boom] }).ok).toBe(false);
    expect(validateSegmentReport({ ...rep(), blocks: {} }).ok).toBe(false);
  });
});

describe('parseStorageMode', () => {
  it('reads linked and private, anything else is host', () => {
    expect(parseStorageMode('linked')).toBe('linked');
    expect(parseStorageMode('private')).toBe('private');
    for (const v of ['anything-else', 'x', undefined, '']) expect(parseStorageMode(v)).toBe('host');
    for (const v of [5, null, {}, true]) expect(parseStorageMode(v)).toBeNull();
    for (const v of ['Linked', 'LINKED', 'private ', ' linked', 'Private', '\tPRIVATE\n'])
      expect(parseStorageMode(v)).toBeNull();
  });
});

describe('validateBucketSelfTest', () => {
  const good = () => ({
    type: 'bucket_self_test',
    ok: false,
    configured: true,
    at: 1_700_000_000_000,
    endpoint: 'https://s3.example.com:9000',
    bucket: 'my-bucket',
    region: 'eu-west-1',
    pathStyle: true,
    step: 'put',
    code: 'access_denied',
    status: 403,
  });
  it('accepts a failure and a success', () => {
    expect(validateBucketSelfTest(good())).toEqual({ ok: true, value: good() });
    const ok = { type: 'bucket_self_test', ok: true, configured: true, at: 1 };
    expect(validateBucketSelfTest(ok)).toEqual({ ok: true, value: ok });
    expect(
      validateBucketSelfTest({ type: 'bucket_self_test', ok: false, configured: false, at: 1 }).ok
    ).toBe(true);
    expect(validateBucketSelfTest({ ...good(), status: null }).ok).toBe(true);
  });
  it('accepts every code', () => {
    for (const code of BUCKET_SELF_TEST_CODES)
      expect(validateBucketSelfTest({ ...good(), code }).ok).toBe(true);
  });
  it('refuses an unknown code, a code or step on ok:true, and ok without a bucket', () => {
    expect(validateBucketSelfTest({ ...good(), code: 'boom' }).ok).toBe(false);
    expect(validateBucketSelfTest({ ...good(), step: 'list' }).ok).toBe(false);
    expect(validateBucketSelfTest({ ...good(), ok: true }).ok).toBe(false);
    expect(
      validateBucketSelfTest({
        type: 'bucket_self_test',
        ok: true,
        configured: true,
        at: 1,
        code: 'timeout',
      }).ok
    ).toBe(false);
    expect(
      validateBucketSelfTest({ type: 'bucket_self_test', ok: true, configured: false, at: 1 }).ok
    ).toBe(false);
  });
  it('refuses an endpoint with a path, userinfo, query or odd scheme', () => {
    for (const endpoint of [
      'https://s3.example.com/bucket',
      'https://s3.example.com/',
      'https://user:pw@s3.example.com',
      'https://s3.example.com?x=1',
      'ftp://s3.example.com',
      's3.example.com',
      'https://',
    ])
      expect(validateBucketSelfTest({ ...good(), endpoint }).ok).toBe(false);
    expect(validateBucketSelfTest({ ...good(), endpoint: 'http://[::1]:9000' }).ok).toBe(true);
  });
  it('bounds bucket, region, status and at', () => {
    expect(validateBucketSelfTest({ ...good(), bucket: 'a'.repeat(300) }).ok).toBe(false);
    expect(validateBucketSelfTest({ ...good(), bucket: 'a b' }).ok).toBe(false);
    expect(validateBucketSelfTest({ ...good(), region: 'r'.repeat(65) }).ok).toBe(false);
    expect(validateBucketSelfTest({ ...good(), status: 99 }).ok).toBe(false);
    expect(validateBucketSelfTest({ ...good(), at: -1 }).ok).toBe(false);
    expect(validateBucketSelfTest({ ...good(), pathStyle: 'yes' }).ok).toBe(false);
  });
  it('strips unknown fields', () => {
    const r = validateBucketSelfTest({ ...good(), extra: 1, body: '<xml/>' });
    expect(r.ok && Object.keys(r.value).sort()).toEqual(Object.keys(good()).sort());
  });
  it('refuses any field named like key material', () => {
    for (const k of ['accessKeyId', 'secretAccessKey', 'credentials', 'sessionToken', 'password'])
      expect(validateBucketSelfTest({ ...good(), [k]: 'x' }).ok).toBe(false);
  });
  it('never throws on hostile input', () => {
    for (const h of [
      null,
      1,
      'x',
      [],
      () => 1,
      Object.create(null),
      {
        get type(): string {
          throw new Error('x');
        },
      },
    ])
      expect(() => validateBucketSelfTest(h)).not.toThrow();
  });
  it('is listed with dataset_preview in the runner features', () => {
    expect(RUNNER_FEATURES).toContain('bucket_self_test');
    expect(RUNNER_FEATURES).toContain('dataset_preview');
  });
});

describe('segmentKey', () => {
  const base = { workspaceId: 'ws1', datasetId: 'ds1', runId: 'run1', epoch: 2, seq: 7 };
  it('is the exact layout, with an unpadded seq', () => {
    expect(segmentKey(base)).toBe('ws1/datasets/ds1/run1/2/7.jsonl.gz');
  });
  it.each([
    ['workspaceId', 'ws2'],
    ['datasetId', 'ds2'],
    ['runId', 'run2'],
    ['epoch', 3],
    ['seq', 8],
  ] as const)('changes with %s', (field, v) => {
    expect(segmentKey({ ...base, [field]: v })).not.toBe(segmentKey(base));
    expect(segmentKey({ ...base, [field]: v })).toContain(String(v));
  });
});

describe('isPlainId', () => {
  it.each(['a', 'aB_9-xQ_r2-Zk7_mN3-pL', 'x'.repeat(64)])('accepts %j', (v) => {
    expect(isPlainId(v)).toBe(true);
  });
  it.each(['', 'x'.repeat(65), 'a.b', 'a/b', 'a\\b', '../x', '..', 'a b', 5, null])(
    'refuses %j',
    (v) => {
      expect(isPlainId(v)).toBe(false);
    }
  );
});
