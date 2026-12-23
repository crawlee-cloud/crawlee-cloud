import { describe, expect, it } from 'vitest';
import { expectCursorPage, rawRequestsPage } from '../suite/helpers.js';

const items = (...ids: string[]) => ids.map((id) => ({ id }));

describe('list-requests raw exclusiveStartId page', () => {
  it('fails with the status when the raw read answers 400', () => {
    expect(() => rawRequestsPage({ status: 400, body: { error: { type: 'x' } } })).toThrow(
      /raw exclusiveStartId page/
    );
  });
  it('fails clearly when the 200 body has no data.items', () => {
    expect(() => rawRequestsPage({ status: 200, body: {} })).toThrow(/no data.items/);
  });
  it('returns the page on 200', () => {
    expect(
      rawRequestsPage({ status: 200, body: { data: { items: items('a'), limit: 2 } } }).items
    ).toHaveLength(1);
  });
});

describe('list-requests cursor page', () => {
  const page1 = { items: items('a', 'b'), nextCursor: 'cur' };
  it('fails when nextCursor is null', () => {
    expect(() =>
      expectCursorPage(
        { ...page1, nextCursor: null },
        { items: items('c', 'd') },
        { items: items('c', 'd') }
      )
    ).toThrow(/nextCursor/);
  });
  it('fails when nextCursor is missing or empty', () => {
    expect(() => expectCursorPage({ items: items('a') }, { items: [] }, { items: [] })).toThrow(
      /nextCursor/
    );
    expect(() =>
      expectCursorPage({ ...page1, nextCursor: '' }, { items: [] }, { items: [] })
    ).toThrow(/nextCursor/);
  });
  it('fails when the cursor page repeats page 1 ids', () => {
    expect(() =>
      expectCursorPage(page1, { items: items('b', 'c') }, { items: items('b', 'c') })
    ).toThrow();
  });
  it('fails when the cursor page differs from the exclusiveStartId page', () => {
    expect(() =>
      expectCursorPage(page1, { items: items('c', 'd') }, { items: items('c', 'e') })
    ).toThrow();
  });
  it('passes for a matching disjoint page', () => {
    expect(() =>
      expectCursorPage(page1, { items: items('c', 'd') }, { items: items('c', 'd') })
    ).not.toThrow();
  });
});
