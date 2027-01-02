/**
 * `appendSearchCondition` unit tests: the `?q=` clause shared by the list
 * endpoints.
 */

import { describe, it, expect } from 'vitest';
import { ZodError } from 'zod';
import { appendSearchCondition } from '../src/db/search.js';

describe('appendSearchCondition', () => {
  it('adds one ILIKE bind shared by every column', () => {
    const params: unknown[] = ['user-1'];
    const where = appendSearchCondition('user_id = $1', params, ' foo ', ['id', 'name']);
    expect(where).toBe('user_id = $1 AND (id ILIKE $2 OR name ILIKE $2)');
    expect(params).toEqual(['user-1', '%foo%']);
  });

  it('leaves the predicate alone for an empty or blank q', () => {
    const params: unknown[] = ['user-1'];
    expect(appendSearchCondition('user_id = $1', params, '   ', ['id'])).toBe('user_id = $1');
    expect(params).toEqual(['user-1']);
  });

  // Found by the input robustness suite (#217): `?q=a&q=b` arrives as an
  // array, and `q.trim` threw a TypeError (a 500). A ZodError is a 400.
  it.each([[['a', 'b']], [{ a: 1 }], [1]])('rejects a q that is not a string (%j)', (q) => {
    expect(() => appendSearchCondition('user_id = $1', [], q, ['id'])).toThrow(ZodError);
  });
});
