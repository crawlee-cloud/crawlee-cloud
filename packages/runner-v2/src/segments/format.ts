/**
 * Segment encoder: one push's dataset items become an object a host can read by range. The object is a multi-member
 * gzip of JSONL, one member per block of whole items, so a reader can fetch and gunzip a single block. The block
 * index travels in the `segment_report` frame, not in the object.
 */
import { createHash } from 'node:crypto';
import { gzipSync } from 'node:zlib';
import {
  MAX_BLOCK_UNCOMPRESSED,
  MAX_ITEMS,
  MAX_REPORT_BLOCKS,
  MAX_SEGMENT_BYTES,
  type SegmentBlock,
} from '@crawlee-cloud/runner-protocol';

export { MAX_REPORT_BLOCKS, MAX_SEGMENT_BYTES };

/** A block closes before its uncompressed JSONL would pass this; one larger item gets a block of its own. */
export const BLOCK_TARGET_UNCOMPRESSED_BYTES = 256 * 1024;

export interface EncodedSegment {
  bytes: Buffer;
  blocks: SegmentBlock[];
  itemCount: number;
  uncompressedBytes: number;
  sha256: string;
}

export interface EncodeLimits {
  /** Defaults to MAX_SEGMENT_BYTES; lowered in tests. */
  maxBytes?: number;
  /** Defaults to MAX_REPORT_BLOCKS; lowered in tests. */
  maxBlocks?: number;
}

interface RawBlock {
  gz: Buffer;
  uncompressedLength: number;
  itemCount: number;
}

function buildBlocks(items: readonly object[]): RawBlock[] {
  if (items.length === 0) throw new Error('segment: no items to encode');
  if (items.length > MAX_ITEMS) throw new Error('segment: too many items');
  const blocks: RawBlock[] = [];
  let lines: Buffer[] = [];
  let size = 0;
  const close = (): void => {
    const raw = Buffer.concat(lines);
    blocks.push({ gz: gzipSync(raw), uncompressedLength: raw.length, itemCount: lines.length });
    lines = [];
    size = 0;
  };
  // JSON.stringify of a JS value gives the same bytes as the host's parse-then-stringify.
  for (const item of items) {
    if (typeof item !== 'object' || item === null || Array.isArray(item))
      throw new Error('segment: each item must be a plain object');
    const json = JSON.stringify(item) as string | undefined;
    if (typeof json !== 'string') throw new Error('segment: item is not JSON serialisable');
    const line = Buffer.from(json + '\n', 'utf8');
    if (line.length > MAX_BLOCK_UNCOMPRESSED) throw new Error('segment: item is too large');
    if (lines.length > 0 && size + line.length > BLOCK_TARGET_UNCOMPRESSED_BYTES) close();
    lines.push(line);
    size += line.length;
  }
  if (lines.length > 0) close();
  return blocks;
}

function assemble(raw: readonly RawBlock[]): EncodedSegment {
  const blocks: SegmentBlock[] = [];
  let offset = 0;
  let first = 0;
  let uncompressedBytes = 0;
  for (const b of raw) {
    blocks.push({
      offset,
      compressedLength: b.gz.length,
      uncompressedLength: b.uncompressedLength,
      firstItem: first,
      itemCount: b.itemCount,
    });
    offset += b.gz.length;
    first += b.itemCount;
    uncompressedBytes += b.uncompressedLength;
  }
  const bytes = Buffer.concat(raw.map((b) => b.gz));
  return {
    bytes,
    blocks,
    itemCount: first,
    uncompressedBytes,
    sha256: createHash('sha256').update(bytes).digest('hex'),
  };
}

/** Encodes items as one segment. Throws when the result would pass the block or byte limit; see `encodeSegments`. */
export function encodeSegment(items: readonly object[], limits: EncodeLimits = {}): EncodedSegment {
  const maxBytes = limits.maxBytes ?? MAX_SEGMENT_BYTES;
  const maxBlocks = limits.maxBlocks ?? MAX_REPORT_BLOCKS;
  const raw = buildBlocks(items);
  if (raw.length > maxBlocks) throw new Error('segment: more blocks than a report can carry');
  if (raw.reduce((n, b) => n + b.gz.length, 0) > maxBytes)
    throw new Error('segment: larger than the segment size limit');
  return assemble(raw);
}

/**
 * Encodes items as one segment, or as consecutive segments in item order when one would pass the block or byte
 * limit. The caller uploads them in order. Throws when a single block alone passes the byte limit.
 */
export function encodeSegments(
  items: readonly object[],
  limits: EncodeLimits = {}
): EncodedSegment[] {
  const maxBytes = limits.maxBytes ?? MAX_SEGMENT_BYTES;
  const maxBlocks = limits.maxBlocks ?? MAX_REPORT_BLOCKS;
  const raw = buildBlocks(items);
  const out: EncodedSegment[] = [];
  let group: RawBlock[] = [];
  let bytes = 0;
  for (const b of raw) {
    if (b.gz.length > maxBytes)
      throw new Error('segment: one block is larger than the segment size limit');
    if (group.length > 0 && (group.length >= maxBlocks || bytes + b.gz.length > maxBytes)) {
      out.push(assemble(group));
      group = [];
      bytes = 0;
    }
    group.push(b);
    bytes += b.gz.length;
  }
  if (group.length > 0) out.push(assemble(group));
  return out;
}
