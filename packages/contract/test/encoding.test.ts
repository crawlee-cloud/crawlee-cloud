import { describe, expect, it } from 'vitest';
import { decodeBase64, decodeBase64Utf8, utf8ByteLength } from '../src/encoding.js';

// Deterministic PRNG so failures reproduce.
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

describe('utf8ByteLength', () => {
  it.each(['', 'abc', 'é', '€', '😀', '\ud800', 'a\udc00b', '😀\ud83d'])(
    'matches Buffer.byteLength for %j',
    (s) => {
      expect(utf8ByteLength(s)).toBe(Buffer.byteLength(s));
    }
  );

  it('matches Buffer.byteLength on random UTF-16 strings', () => {
    const r = rng(1);
    for (let n = 0; n < 2000; n++) {
      const units = Array.from({ length: Math.floor(r() * 12) }, () => Math.floor(r() * 0x10000));
      const s = String.fromCharCode(...units);
      expect(utf8ByteLength(s)).toBe(Buffer.byteLength(s));
    }
  });
});

describe('decodeBase64', () => {
  it.each([
    '',
    'eyJhIjoxfQ==',
    'eyJhIjoxfQ',
    'eyJhIjox fQ==',
    'eyJh\nIjoxfQ==',
    'ab=cd',
    'a',
    'ab',
    'abc',
    '-_-_',
    '+/+/',
    '!!!!',
    'é\u00ff',
    '====',
  ])('matches Buffer for %j', (s) => {
    expect(Array.from(decodeBase64(s))).toEqual(Array.from(Buffer.from(s, 'base64')));
  });

  // Buffer agrees with itself on every supported Node line only for characters
  // below U+0100, so that is all the host comparison covers.
  it('matches Buffer on random strings over a mixed Latin-1 alphabet', () => {
    const chars = 'ABCxyz019+/-_= \n\t!.é\u00ff\u0000';
    const r = rng(2);
    for (let n = 0; n < 5000; n++) {
      const s = Array.from(
        { length: Math.floor(r() * 24) },
        () => chars[Math.floor(r() * chars.length)]
      ).join('');
      expect(Array.from(decodeBase64(s)), JSON.stringify(s)).toEqual(
        Array.from(Buffer.from(s, 'base64'))
      );
    }
  });

  it('decodes to the same text as Buffer, including invalid UTF-8', () => {
    const r = rng(3);
    for (let n = 0; n < 2000; n++) {
      const bytes = Buffer.from(
        Array.from({ length: Math.floor(r() * 16) }, () => Math.floor(r() * 256))
      );
      const b64 = bytes.toString('base64');
      expect(decodeBase64Utf8(b64)).toBe(Buffer.from(b64, 'base64').toString('utf8'));
    }
  });

  it.each([
    ['eyJhIjoxfQ==', '{"a":1}'],
    ['eyJhIjoxfQ', '{"a":1}'],
    ['eyJh IjoxfQ==', '{"a":1}'],
    ['eyJhIjoxfQ==garbage', '{"a":1}'],
    ['eyJh!IjoxfQ', '{"a":1}'],
    ['P_8-', '?\u00ff>'],
    ['P/8+', '?\u00ff>'],
  ])('decodes %j to pinned bytes', (s, latin1) => {
    expect(Array.from(decodeBase64(s))).toEqual(Array.from(latin1, (c) => c.charCodeAt(0)));
  });

  // Buffer's handling of these varies by Node release (20.20.2 reads the low
  // byte, so U+0141 "Ł" is "A"; 22.24, 24.24 and 26.15 skip them). They are
  // never base64, so reject instead of picking one.
  it.each([
    '\u0100',
    'Ł',
    'eyJh\u0141IjoxfQ',
    '€',
    '中OA',
    'eyJh😀IjoxfQ',
    '\ud800',
    '\ufeffe30=',
    'e30=中',
    'e30==Ł',
  ])('rejects %j (a character at or above U+0100)', (s) => {
    expect(() => decodeBase64(s)).toThrow(TypeError);
  });
});

describe('decodeBase64Utf8', () => {
  it('keeps a leading byte order mark, as Buffer does', () => {
    expect(decodeBase64Utf8('77u/e30=')).toBe('\ufeff{}');
  });

  it('matches Buffer on random bytes, half of them BOM-prefixed', () => {
    const r = rng(4);
    for (let n = 0; n < 2000; n++) {
      const body = Array.from({ length: Math.floor(r() * 16) }, () => Math.floor(r() * 256));
      const bytes = Buffer.from(n % 2 ? [0xef, 0xbb, 0xbf, ...body] : body);
      const b64 = bytes.toString('base64');
      expect(decodeBase64Utf8(b64), b64).toBe(bytes.toString('utf8'));
    }
  });
});
