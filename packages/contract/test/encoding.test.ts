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
    'é€😀',
    '====',
  ])('matches Buffer for %j', (s) => {
    expect(Array.from(decodeBase64(s))).toEqual(Array.from(Buffer.from(s, 'base64')));
  });

  it('matches Buffer on random strings over a mixed alphabet', () => {
    const chars = 'ABCxyz019+/-_= \n!é';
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
});
