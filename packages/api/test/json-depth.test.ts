/**
 * The JSON nesting bound (src/lib/json-depth.ts) and the list offset clamp
 * (src/lib/pagination.ts), found by the input robustness suite (#217).
 */
import { describe, expect, it } from 'vitest';
import {
  JsonTooDeepError,
  MAX_JSON_DEPTH,
  jsonExceedsDepth,
  parseJsonWithDepthLimit,
} from '../src/lib/json-depth.js';
import { MAX_LIST_OFFSET, parseOffsetQuery } from '../src/lib/pagination.js';

const arrays = (n: number) => '['.repeat(n) + ']'.repeat(n);
const objects = (n: number) => '{"a":'.repeat(n) + '1' + '}'.repeat(n);

describe('jsonExceedsDepth', () => {
  it('allows exactly the bound and refuses one level more', () => {
    expect(jsonExceedsDepth(arrays(MAX_JSON_DEPTH))).toBe(false);
    expect(jsonExceedsDepth(arrays(MAX_JSON_DEPTH + 1))).toBe(true);
    expect(jsonExceedsDepth(objects(MAX_JSON_DEPTH))).toBe(false);
    expect(jsonExceedsDepth(objects(MAX_JSON_DEPTH + 1))).toBe(true);
    expect(jsonExceedsDepth('[[[]]]', 2)).toBe(true);
    expect(jsonExceedsDepth('[[],[],[]]', 2)).toBe(false);
  });

  it('counts depth, not the number of brackets', () => {
    const wide = '[' + Array.from({ length: 100_000 }, () => '{"a":[1]}').join(',') + ']';
    expect(jsonExceedsDepth(wide, 3)).toBe(false);
  });

  it('ignores brackets inside strings, escaped quotes included', () => {
    expect(jsonExceedsDepth(`["${'['.repeat(10_000)}"]`, 1)).toBe(false);
    expect(jsonExceedsDepth(`["a\\"${'{'.repeat(10)}"]`, 1)).toBe(false);
    expect(jsonExceedsDepth(`["a\\\\", [[]]]`, 2)).toBe(true);
    expect(jsonExceedsDepth(`{"${'['.repeat(10)}": 1}`, 1)).toBe(false);
  });

  it('answers 200k levels without a stack overflow', () => {
    expect(jsonExceedsDepth(arrays(200_000))).toBe(true);
  });
});

describe('parseJsonWithDepthLimit', () => {
  it('parses JSON within the bound', () => {
    expect(parseJsonWithDepthLimit('{"a":[1,{"b":2}]}')).toEqual({ a: [1, { b: 2 }] });
  });

  it('throws JsonTooDeepError (status 400) past it, before parsing', () => {
    let err: unknown;
    try {
      parseJsonWithDepthLimit(arrays(10_000));
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(JsonTooDeepError);
    expect((err as JsonTooDeepError).statusCode).toBe(400);
  });

  it('leaves invalid JSON to JSON.parse', () => {
    expect(() => parseJsonWithDepthLimit('{not json')).toThrow(SyntaxError);
  });
});

describe('parseOffsetQuery', () => {
  it('parses a non-negative integer and defaults to 0', () => {
    expect(parseOffsetQuery(undefined)).toBe(0);
    expect(parseOffsetQuery('')).toBe(0);
    expect(parseOffsetQuery('25')).toBe(25);
    expect(parseOffsetQuery('-3')).toBe(0);
    expect(parseOffsetQuery('abc')).toBe(0);
  });

  it('clamps a value past 64-bit integers to MAX_LIST_OFFSET', () => {
    expect(parseOffsetQuery('99999999999999999999')).toBe(MAX_LIST_OFFSET);
    expect(parseOffsetQuery('1e309')).toBe(1);
    expect(parseOffsetQuery(String(MAX_LIST_OFFSET))).toBe(MAX_LIST_OFFSET);
  });
});
