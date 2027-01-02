/**
 * Hostile request bodies and query strings for the input robustness suite.
 *
 * Everything here is deterministic: the random cases draw from mulberry32
 * (the same generator as the runner-protocol fuzz test) seeded per route, so
 * a failure names a case ID that reproduces with the same seed, and adding a
 * route does not change the cases of the others.
 */
import { brotliCompressSync, constants as zlibConstants, gzipSync } from 'node:zlib';
import { API_BODY_LIMIT } from '../../src/http-setup.js';

export type Expect = '4xx' | 'not-5xx';

export interface Payload {
  /** Stable case name, part of the case ID in expected-failures.json. */
  name: string;
  /** Raw bytes to send; undefined sends no body at all. */
  body?: Buffer;
  contentType?: string;
  contentEncoding?: string;
  /** Send with `Transfer-Encoding: chunked` instead of a Content-Length. */
  chunked?: boolean;
  /**
   * `4xx`: the input is invalid whatever the route, so anything but a 4xx is
   * a failure. `not-5xx`: some routes legitimately accept it (an Actor input
   * or a dataset item can be any JSON), so only a 5xx, a hang or a crash is.
   */
  expect: Expect;
  /**
   * The body is over the limit, so the server may answer 413 and close the
   * socket while it is still being written; whether the client then reads
   * the 413 or gets EPIPE/ECONNRESET is timing. Either is a refusal.
   */
  mayReset?: boolean;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** FNV-1a, to derive a per-route seed from its method and path. */
export function hashString(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

const json = (value: unknown): Buffer => Buffer.from(JSON.stringify(value));
const JSON_TYPE = 'application/json';

/** Bytes of a body that is `n` bytes over the global body limit. */
export const OVER_LIMIT_BYTES = API_BODY_LIMIT + 1;

// 1M small items, about 2 MB: inside the 10 MiB body limit, so it reaches
// validation. zod 3 records one issue per invalid item, even after `.max()`
// has failed (GHSA-mrhx-c7xc-m3w5, fixed by #216).
const HUGE_ARRAY_ITEMS = 1_000_000;
// About 4 MB serialized.
const HUGE_RECORD_KEYS = 300_000;
// Leaves room for the rest of the body under the 10 MiB limit.
const HUGE_STRING_BYTES = 9 * 1024 * 1024;

let cache: Record<string, Buffer> | undefined;

/** Large buffers, built once: each is sent to many routes. */
function big(): Record<string, Buffer> {
  if (cache) return cache;
  const depth = (n: number, open: string, close: string) =>
    Buffer.from(open.repeat(n) + close.repeat(n));
  // 64 MiB of JSON whitespace inside an array: a valid document once
  // decompressed, far over the limit, and about 64 KiB compressed.
  const bomb = Buffer.concat([
    Buffer.from('['),
    Buffer.alloc(64 * 1024 * 1024, 0x20),
    Buffer.from(']'),
  ]);
  cache = {
    hugeArray: Buffer.from(`[${Array<string>(HUGE_ARRAY_ITEMS).fill('0').join(',')}]`),
    overLimit: Buffer.concat([
      Buffer.from('["'),
      Buffer.alloc(OVER_LIMIT_BYTES - 4, 0x61),
      Buffer.from('"]'),
    ]),
    deepArrays10k: depth(10_000, '[', ']'),
    deepObjects10k: Buffer.from('{"a":'.repeat(10_000) + '1' + '}'.repeat(10_000)),
    deepArrays200k: depth(200_000, '[', ']'),
    gzipBomb: gzipSync(bomb, { level: 9 }),
    brotliBomb: brotliCompressSync(bomb, {
      params: { [zlibConstants.BROTLI_PARAM_QUALITY]: 1 },
    }),
  };
  return cache;
}

/** Cases that don't depend on the route's body shape. */
export function bodyPayloads(): Payload[] {
  const b = big();
  return [
    { name: 'no-body', expect: 'not-5xx' },
    { name: 'empty-json', body: Buffer.alloc(0), contentType: JSON_TYPE, expect: '4xx' },
    {
      name: 'wrong-content-type-xml',
      body: Buffer.from('<a>1</a>'),
      contentType: 'application/xml',
      expect: '4xx',
    },
    {
      name: 'wrong-content-type-multipart',
      body: Buffer.from('--x\r\n\r\n--x--'),
      contentType: 'multipart/form-data; boundary=x',
      expect: '4xx',
    },
    { name: 'invalid-json', body: Buffer.from('{"a":'), contentType: JSON_TYPE, expect: '4xx' },
    {
      name: 'invalid-json-trailing',
      body: Buffer.from('{}x'),
      contentType: JSON_TYPE,
      expect: '4xx',
    },
    {
      name: 'invalid-utf8-json',
      body: Buffer.from([0x7b, 0x22, 0x61, 0x22, 0x3a, 0x22, 0xff, 0xfe, 0x22, 0x7d]),
      contentType: JSON_TYPE,
      expect: 'not-5xx',
    },
    { name: 'json-null', body: json(null), contentType: JSON_TYPE, expect: 'not-5xx' },
    { name: 'json-string', body: json('x'), contentType: JSON_TYPE, expect: 'not-5xx' },
    { name: 'json-number', body: json(42), contentType: JSON_TYPE, expect: 'not-5xx' },
    { name: 'json-empty-array', body: json([]), contentType: JSON_TYPE, expect: 'not-5xx' },
    { name: 'deep-arrays-10k', body: b.deepArrays10k, contentType: JSON_TYPE, expect: 'not-5xx' },
    { name: 'deep-objects-10k', body: b.deepObjects10k, contentType: JSON_TYPE, expect: 'not-5xx' },
    { name: 'deep-arrays-200k', body: b.deepArrays200k, contentType: JSON_TYPE, expect: 'not-5xx' },
    { name: 'huge-array', body: b.hugeArray, contentType: JSON_TYPE, expect: 'not-5xx' },
    {
      name: 'proto-key',
      body: Buffer.from('{"__proto__":{"polluted":true}}'),
      contentType: JSON_TYPE,
      expect: '4xx',
    },
    {
      name: 'constructor-prototype-key',
      body: Buffer.from('{"constructor":{"prototype":{"polluted":true}}}'),
      contentType: JSON_TYPE,
      expect: '4xx',
    },
    {
      name: 'over-body-limit',
      mayReset: true,
      body: b.overLimit,
      contentType: JSON_TYPE,
      expect: '4xx',
    },
    {
      name: 'over-body-limit-chunked',
      mayReset: true,
      body: b.overLimit,
      contentType: JSON_TYPE,
      chunked: true,
      expect: '4xx',
    },
    {
      name: 'over-body-limit-octet-stream',
      mayReset: true,
      body: b.overLimit,
      contentType: 'application/octet-stream',
      expect: '4xx',
    },
    {
      name: 'gzip-bomb',
      body: b.gzipBomb,
      contentType: JSON_TYPE,
      contentEncoding: 'gzip',
      expect: '4xx',
    },
    {
      name: 'brotli-bomb',
      body: b.brotliBomb,
      contentType: JSON_TYPE,
      contentEncoding: 'br',
      expect: '4xx',
    },
    {
      name: 'invalid-gzip',
      body: Buffer.from('not gzip at all'),
      contentType: JSON_TYPE,
      contentEncoding: 'gzip',
      expect: '4xx',
    },
    {
      name: 'unknown-content-encoding',
      body: json({}),
      contentType: JSON_TYPE,
      contentEncoding: 'x-unknown',
      expect: '4xx',
    },
  ];
}

/**
 * Values every field of a route's seed body is replaced with, one at a time,
 * as raw JSON text: the deep ones can't go through JSON.stringify (it
 * overflows the stack), and building the big ones as text keeps them cheap.
 */
export function fieldValues(): { name: string; json: () => string }[] {
  return [
    { name: 'null', json: () => 'null' },
    { name: 'true', json: () => 'true' },
    { name: 'zero', json: () => '0' },
    { name: 'negative', json: () => '-1' },
    { name: 'float', json: () => '1.5' },
    { name: 'max-double', json: () => '1.7976931348623157e308' },
    { name: 'string', json: () => '"x"' },
    { name: 'empty-string', json: () => '""' },
    { name: 'nul-string', json: () => '"a\\u0000b"' },
    { name: 'lone-surrogate', json: () => '"a\\ud800b"' },
    { name: 'empty-array', json: () => '[]' },
    { name: 'empty-object', json: () => '{}' },
    { name: 'nested-array', json: () => '[[[]]]' },
    { name: 'huge-array', json: () => `[${Array<string>(HUGE_ARRAY_ITEMS).fill('0').join(',')}]` },
    { name: 'huge-string-array', json: () => `[${Array<string>(500_000).fill('"x"').join(',')}]` },
    {
      name: 'huge-record',
      json: () =>
        `{${Array.from({ length: HUGE_RECORD_KEYS }, (_, i) => `"k${String(i)}":0`).join(',')}}`,
    },
    { name: 'huge-string', json: () => `"${'a'.repeat(HUGE_STRING_BYTES)}"` },
    { name: 'deep-10k', json: () => '['.repeat(10_000) + ']'.repeat(10_000) },
  ];
}

/** A random JSON value, biased toward the shapes validation has to handle. */
export function randomJson(rnd: () => number, depth = 0): unknown {
  const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
  const r = rnd();
  if (depth > 4 || r < 0.35) {
    return pick<() => unknown>([
      () => null,
      () => rnd() < 0.5,
      () => Math.floor(rnd() * 2 ** 31) * (rnd() < 0.5 ? -1 : 1),
      () => rnd() * 1e6,
      () => pick([0, -0, 1e308, -1e308, Number.MIN_VALUE, 2 ** 53 + 1]),
      () => randomString(rnd),
    ])();
  }
  if (r < 0.65) {
    const n = Math.floor(rnd() * 6);
    return Array.from({ length: n }, () => randomJson(rnd, depth + 1));
  }
  const n = Math.floor(rnd() * 6);
  const o: Record<string, unknown> = {};
  for (let i = 0; i < n; i++) o[randomKey(rnd)] = randomJson(rnd, depth + 1);
  return o;
}

const INTERESTING_STRINGS = [
  '',
  ' ',
  '0',
  '-1',
  'NaN',
  'true',
  'null',
  'undefined',
  '[object Object]',
  '__proto__',
  'constructor',
  'toString',
  "'; DROP TABLE runs; --",
  '%00',
  '\u0000',
  '\ud800',
  '\u202e',
  '../../etc/passwd',
  'http://169.254.169.254/latest/meta-data/',
  'https://example.com',
  '2026-13-45T25:61:61Z',
  '0 0 * * *',
  '* * * * * * *',
  'ACTOR.RUN.FAILED',
  'SUCCEEDED',
  '{{resource}}',
  '😀',
];

function randomString(rnd: () => number): string {
  const r = rnd();
  if (r < 0.5) return INTERESTING_STRINGS[Math.floor(rnd() * INTERESTING_STRINGS.length)];
  if (r < 0.6) return 'x'.repeat(Math.floor(rnd() * 20_000));
  const n = Math.floor(rnd() * 24);
  let s = '';
  for (let i = 0; i < n; i++) s += String.fromCharCode(Math.floor(rnd() * 0x3000));
  return s;
}

function randomKey(rnd: () => number): string {
  return rnd() < 0.3
    ? INTERESTING_STRINGS[Math.floor(rnd() * INTERESTING_STRINGS.length)]
    : randomString(rnd).slice(0, 40);
}

/** Changes one random field of `seed` (recursively), or replaces it. */
export function mutate(seed: unknown, rnd: () => number): unknown {
  if (seed === null || typeof seed !== 'object' || rnd() < 0.15) return randomJson(rnd);
  const copy: unknown = structuredClone(seed);
  const keys = Object.keys(copy as object);
  if (keys.length === 0 || rnd() < 0.2) {
    (copy as Record<string, unknown>)[randomKey(rnd)] = randomJson(rnd);
    return copy;
  }
  const key = keys[Math.floor(rnd() * keys.length)];
  const target = copy as Record<string, unknown>;
  target[key] = rnd() < 0.5 ? mutate(target[key], rnd) : randomJson(rnd);
  return copy;
}

export function randomBytes(rnd: () => number, n: number): Buffer {
  const out = Buffer.alloc(n);
  for (let i = 0; i < n; i++) out[i] = Math.floor(rnd() * 256);
  return out;
}

/** Query parameters the API reads somewhere (routes, contract query schemas, Apify). */
export const QUERY_PARAMS = [
  'limit',
  'offset',
  'desc',
  'q',
  'my',
  'name',
  'status',
  'actorId',
  'since',
  'until',
  'startedAfter',
  'startedBefore',
  'hours',
  'force',
  'forefront',
  'clientKey',
  'lockSecs',
  'exclusiveStartKey',
  'presigned',
  'tail',
  'ids',
  'scope',
  'timeout',
  'memory',
  'webhooks',
  'envVars',
  'build',
  'maxItems',
  'maxTotalChargeUsd',
  'restartOnError',
  'fields',
  'omit',
  'clean',
  'format',
  'attachment',
  'disableRedirect',
  'waitForFinish',
  'token',
] as const;

/**
 * Hostile values for one query parameter. `waitForFinish` only gets values
 * that can't legitimately hold the request open (a long-poll is by design).
 */
export function queryValues(param: string): { name: string; qs: string }[] {
  const p = encodeURIComponent(param);
  const values: { name: string; qs: string }[] = [
    { name: 'negative', qs: `${p}=-1` },
    { name: 'not-a-number', qs: `${p}=abc` },
    { name: 'empty', qs: `${p}=` },
    { name: 'repeated', qs: `${p}=1&${p}=2` },
    { name: 'nul', qs: `${p}=%00` },
    { name: 'long', qs: `${p}=${'a'.repeat(8000)}` },
  ];
  if (param !== 'waitForFinish') {
    values.push({ name: 'overflow', qs: `${p}=1e309` });
    values.push({ name: 'huge-int', qs: `${p}=99999999999999999999` });
  }
  return values;
}

/**
 * Over Node's 16 KiB header limit. Node and Fastify answer it before any
 * route runs, so it is sent once, not per route.
 */
export const OVERSIZED_QUERY = `q=${'a'.repeat(20_000)}`;

/** Query cases for the whole query string, not one parameter. */
export const WHOLE_QUERY_CASES: { name: string; qs: string }[] = [
  { name: 'proto-keys', qs: '__proto__=1&constructor=1&__proto__[polluted]=1&toString=1' },
  { name: 'bracket-keys', qs: 'a[b][c]=1&limit[]=1&offset[$gt]=0' },
  { name: 'many-params', qs: Array.from({ length: 2000 }, (_, i) => `p${String(i)}=1`).join('&') },
  { name: 'bad-percent-encoding', qs: 'limit=%E0%A4%A&q=%' },
];
