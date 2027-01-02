import { describe, expect, it } from 'vitest';
import { buildItemProjection, parseKeyList } from '../src/dataset-items.js';

// Items come from JSON, so an own `__proto__` key is ordinary user data.
const item = () =>
  JSON.parse(
    '{"__proto__":{"polluted":true},"constructor":"c","prototype":"p","title":"t"}'
  ) as Record<string, unknown>;

function project(fields: string | undefined, omit: string | undefined, input: unknown): unknown {
  const p = buildItemProjection(parseKeyList(fields), parseKeyList(omit));
  if (!p) throw new Error('expected a projection');
  return p(input);
}

describe('buildItemProjection', () => {
  it('returns null when neither fields nor omit is set', () => {
    expect(buildItemProjection(undefined, undefined)).toBeNull();
  });

  it('keeps the requested fields in order and skips missing ones', () => {
    const out = project('title,nope,constructor', undefined, item());
    expect(Object.keys(out as object)).toEqual(['title', 'constructor']);
  });

  it('fields=__proto__ returns the own __proto__ key and keeps Object.prototype', () => {
    const out = project('__proto__', undefined, item()) as Record<string, unknown>;

    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(['__proto__']);
    expect(Object.getOwnPropertyDescriptor(out, '__proto__')).toEqual({
      value: { polluted: true },
      enumerable: true,
      writable: true,
      configurable: true,
    });
    expect((out as { polluted?: unknown }).polluted).toBeUndefined();
    expect(JSON.stringify(out)).toBe('{"__proto__":{"polluted":true}}');
  });

  it('fields=__proto__,constructor,prototype,title serializes like the unprojected item', () => {
    const src = item();
    const out = project('__proto__,constructor,prototype,title', undefined, src);
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toBe(JSON.stringify(src));
  });

  it('fields=__proto__ on an item without that own key returns an empty object', () => {
    const out = project('__proto__', undefined, { title: 't' });
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toBe('{}');
  });

  it('omit keeps an own __proto__ key as data and keeps Object.prototype', () => {
    const out = project(undefined, 'title', item()) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toBe(
      '{"__proto__":{"polluted":true},"constructor":"c","prototype":"p"}'
    );
  });

  it('omit=__proto__ drops the own key only', () => {
    const out = project(undefined, '__proto__', item()) as Record<string, unknown>;
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(Object.keys(out)).toEqual(['constructor', 'prototype', 'title']);
    expect(Object.prototype.hasOwnProperty.call(out, '__proto__')).toBe(false);
  });

  it('fields then omit=__proto__ drops the own key', () => {
    const out = project('__proto__,title', '__proto__', item());
    expect(Object.getPrototypeOf(out)).toBe(Object.prototype);
    expect(JSON.stringify(out)).toBe('{"title":"t"}');
  });

  it('copies nested values by reference without touching their prototypes', () => {
    const src = JSON.parse('{"nested":{"__proto__":{"x":1}}}') as Record<string, unknown>;
    const out = project('nested', undefined, src) as Record<string, unknown>;
    expect(out.nested).toBe(src.nested);
    expect(JSON.stringify(out)).toBe('{"nested":{"__proto__":{"x":1}}}');
  });

  it('does not modify the source item', () => {
    const src = item();
    const before = JSON.stringify(src);
    project('__proto__', '__proto__', src);
    project(undefined, '__proto__', src);
    expect(JSON.stringify(src)).toBe(before);
    expect(Object.getPrototypeOf(src)).toBe(Object.prototype);
  });

  it('passes non-object items through', () => {
    expect(project('title', undefined, 'plain')).toBe('plain');
    expect(project('title', undefined, null)).toBeNull();
    const arr = [1, 2];
    expect(project('title', undefined, arr)).toBe(arr);
  });
});
