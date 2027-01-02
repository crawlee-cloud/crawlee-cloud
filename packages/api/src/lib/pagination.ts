/**
 * Largest `offset` a list route uses. A larger one is clamped to it: the page
 * is empty either way, and a value past 2^63 - 1 reached Postgres as an
 * out-of-range bigint (a 20-digit `offset` answered 500) and Redis as an
 * out-of-range LRANGE bound. 2^32 is far past any list this platform holds.
 */
export const MAX_LIST_OFFSET = 2 ** 32;

/**
 * The `offset` query parameter of a list route: a non-negative integer, at
 * most MAX_LIST_OFFSET. A missing, negative or unparsable value is 0, as the
 * routes always did.
 */
export function parseOffsetQuery(raw: string | undefined): number {
  return Math.min(MAX_LIST_OFFSET, Math.max(0, parseInt(raw || '0', 10) || 0));
}
