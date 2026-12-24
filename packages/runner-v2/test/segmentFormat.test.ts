import { createHash, randomBytes } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { MAX_BLOCK_UNCOMPRESSED, validateSegmentReport } from '@crawlee-cloud/runner-protocol';
import {
  BLOCK_TARGET_UNCOMPRESSED_BYTES,
  MAX_REPORT_BLOCKS,
  MAX_SEGMENT_BYTES,
  encodeSegment,
  encodeSegments,
  type EncodedSegment,
} from '../src/segments/format.js';

const jsonl = (items: object[]): string => items.map((i) => JSON.stringify(i) + '\n').join('');
const pad = (n: number, c = 'a'): string => c.repeat(n);

function check(seg: EncodedSegment): void {
  const r = validateSegmentReport({
    type: 'segment_report',
    runId: 'r1',
    epoch: 1,
    datasetId: 'd1',
    seq: 0,
    key: 'o/d1/0.jsonl.gz',
    bytes: seg.bytes.length,
    sha256: seg.sha256,
    itemCount: seg.itemCount,
    blocks: seg.blocks,
  });
  expect(r).toMatchObject({ ok: true });
}

describe('encodeSegment', () => {
  it('one item gives one block that gunzips to the exact JSONL', () => {
    const items = [{ a: 1, b: 'x' }];
    const seg = encodeSegment(items);
    expect(seg.blocks).toHaveLength(1);
    expect(seg.itemCount).toBe(1);
    expect(gunzipSync(seg.bytes).toString()).toBe(jsonl(items));
    check(seg);
  });

  it('600 KiB of 10 KiB lines gives 3 blocks within 256 KiB, contiguous', () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ i, s: pad(10 * 1024 - 20) }));
    const seg = encodeSegment(items);
    expect(seg.blocks).toHaveLength(3);
    let off = 0;
    let first = 0;
    for (const b of seg.blocks) {
      expect(b.uncompressedLength).toBeLessThanOrEqual(BLOCK_TARGET_UNCOMPRESSED_BYTES);
      expect(b.offset).toBe(off);
      expect(b.firstItem).toBe(first);
      off += b.compressedLength;
      first += b.itemCount;
    }
    expect(off).toBe(seg.bytes.length);
    expect(gunzipSync(seg.bytes).toString()).toBe(jsonl(items));
    check(seg);
  });

  it('a 300 KiB item gets a block of its own', () => {
    const items = [{ k: 1 }, { big: pad(300 * 1024) }, { k: 2 }];
    const seg = encodeSegment(items);
    expect(seg.blocks.map((b) => b.itemCount)).toEqual([1, 1, 1]);
    expect(seg.blocks[1].uncompressedLength).toBeGreaterThan(BLOCK_TARGET_UNCOMPRESSED_BYTES);
    check(seg);
  });

  it('each block decompresses alone from its byte range', () => {
    const items = Array.from({ length: 60 }, (_, i) => ({ i, s: pad(10 * 1024 - 20) }));
    const seg = encodeSegment(items);
    for (const b of seg.blocks) {
      const part = gunzipSync(
        seg.bytes.subarray(b.offset, b.offset + b.compressedLength)
      ).toString();
      expect(part).toBe(jsonl(items.slice(b.firstItem, b.firstItem + b.itemCount)));
      expect(part.length).toBe(b.uncompressedLength);
    }
  });

  it('sha256 matches the bytes', () => {
    const seg = encodeSegment([{ a: 1 }, { a: 2 }]);
    expect(seg.sha256).toBe(createHash('sha256').update(seg.bytes).digest('hex'));
  });

  it('refuses an empty list', () => {
    expect(() => encodeSegment([])).toThrow();
    expect(() => encodeSegments([])).toThrow();
  });

  it('throws when one segment would pass the limits', () => {
    const items = Array.from({ length: 5 }, () => ({ s: pad(300 * 1024) }));
    expect(() => encodeSegment(items, { maxBlocks: 4 })).toThrow();
    expect(() =>
      encodeSegment([{ s: randomBytes(5000).toString('hex') }], { maxBytes: 100 })
    ).toThrow();
  });
});

describe('encodeSegment item rules', () => {
  it('keeps one line per item for unicode, emoji, U+2028 and newlines', () => {
    const items = [{ a: 'héllo 😀 \u2028 \u2029' }, { b: 'line1\nline2\r\n' }, { c: '\u0000' }];
    const text = gunzipSync(encodeSegment(items).bytes).toString();
    expect(text).toBe(jsonl(items));
    expect(text.split('\n')).toHaveLength(4);
    expect(
      text
        .split('\n')
        .slice(0, 3)
        .map((l) => JSON.parse(l))
    ).toEqual(items);
  });

  it('throws on cycles, BigInt and undefined', () => {
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    expect(() => encodeSegment([cyc])).toThrow();
    expect(() => encodeSegment([{ n: 1n }])).toThrow();
    expect(() => encodeSegment([undefined as unknown as object])).toThrow();
  });

  it('refuses arrays, primitives and null', () => {
    for (const bad of [[1], 'x', 5, null, true]) {
      expect(() => encodeSegment([bad as unknown as object])).toThrow(/plain object/);
    }
  });

  it('throws when a line passes the per-block uncompressed cap', () => {
    expect(() => encodeSegment([{ s: 'a'.repeat(MAX_BLOCK_UNCOMPRESSED) }])).toThrow(/too large/);
  });
});

describe('encodeSegments', () => {
  it('splits a push of 401 blocks into segments that each pass the host rules', () => {
    const items = Array.from({ length: 401 }, (_, i) => ({
      i,
      s: randomBytes(Math.floor((255 * 1024) / 2)).toString('hex'),
    }));
    const segs = encodeSegments(items);
    expect(segs.length).toBeGreaterThan(1);
    let n = 0;
    for (const s of segs) {
      expect(s.blocks.length).toBeLessThanOrEqual(MAX_REPORT_BLOCKS);
      expect(s.bytes.length).toBeLessThanOrEqual(MAX_SEGMENT_BYTES);
      expect(s.blocks[0].firstItem).toBe(0);
      check(s);
      const text = gunzipSync(s.bytes).toString();
      expect(text).toBe(jsonl(items.slice(n, n + s.itemCount)));
      n += s.itemCount;
    }
    expect(n).toBe(401);
  });

  it('keeps one segment when it fits', () => {
    expect(encodeSegments([{ a: 1 }])).toHaveLength(1);
  });

  it('splits on a lowered byte cap and throws when one block alone is over it', () => {
    const items = Array.from({ length: 6 }, (_, i) => ({
      i,
      s: randomBytes(100 * 1024).toString('hex'),
    }));
    const one = encodeSegment([items[0]]).bytes.length;
    const segs = encodeSegments(items, { maxBytes: one * 2 + 10 });
    expect(segs.length).toBeGreaterThan(1);
    for (const s of segs) expect(s.bytes.length).toBeLessThanOrEqual(one * 2 + 10);
    expect(segs.reduce((n, s) => n + s.itemCount, 0)).toBe(6);
    expect(() => encodeSegments(items, { maxBytes: one - 1 })).toThrow();
  });
});
