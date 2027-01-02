/**
 * The offset-paginated list envelope (`data` of every Apify v2 list
 * endpoint): one builder, so every list answers with the same keys in the
 * same order.
 */

export interface ListPage<T> {
  /** Items matching the query, across every page. */
  total: number;
  /** Items on this page: always `items.length`. */
  count: number;
  offset: number;
  limit: number;
  /** Whether the list is newest (or last) first. */
  desc: boolean;
  items: T[];
}

export interface ListPageParams {
  total: number;
  offset: number;
  limit: number;
  desc: boolean;
}

/**
 * Build a list page. `count` is taken from the items, so it can't disagree
 * with them.
 */
export function listPage<T>(
  items: T[],
  { total, offset, limit, desc }: ListPageParams
): ListPage<T> {
  return { total, count: items.length, offset, limit, desc, items };
}
