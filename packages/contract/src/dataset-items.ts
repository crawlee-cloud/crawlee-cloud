/**
 * Pure helpers for the dataset list-items parameters, shared by every server
 * that implements `GET /v2/datasets/:id/items`. They read query values and
 * transform items; they never touch storage.
 *
 * Empty `fields` / `omit` / flags are treated as absent: apify-client
 * serializes an unset array option as an empty string (`fields=&omit=`).
 */

import { zBoolQuery } from './schemas/common.js';

/**
 * Boolean query flag via the shared zBoolQuery (`1`/`0`/`true`/`false`;
 * anything else is a 400 validation_error). Absent or empty is false: like
 * `fields=`, apify-client may serialize an unset flag as an empty string.
 */
export function isTrueQuery(value: string | undefined): boolean {
  return zBoolQuery.parse(value === '' ? undefined : value) ?? false;
}

/** `a,b` / `['a', 'b,c']` → `['a', 'b', 'c']`; empty → undefined (absent). */
export function parseKeyList(value: string | string[] | undefined): string[] | undefined {
  if (value === undefined) return undefined;
  const keys = (Array.isArray(value) ? value : [value])
    .flatMap((v) => v.split(','))
    .map((k) => k.trim())
    .filter((k) => k.length > 0);
  return keys.length > 0 ? keys : undefined;
}

/**
 * Build the per-item projection for `fields` / `omit`, or null when neither
 * is set (callers skip the map entirely). Only plain objects are projected;
 * a non-object item (a bare string pushed via pushData) passes through.
 *
 * Keys are user data: an item parsed from JSON can have an own `__proto__`
 * key, and `fields` can name it. Every kept key is defined as an own data
 * property (`defineOwn`), never assigned, so `fields=__proto__` returns that
 * key like any other instead of replacing the output object's prototype.
 * The output keeps `Object.prototype` and serializes exactly like the
 * unprojected item.
 */
export function buildItemProjection(
  fields: string[] | undefined,
  omit: string[] | undefined
): ((item: unknown) => unknown) | null {
  if (!fields && !omit) return null;
  const omitSet = omit ? new Set(omit) : null;
  return (item) => {
    if (item === null || typeof item !== 'object' || Array.isArray(item)) return item;
    const src = item as Record<string, unknown>;
    let out: Record<string, unknown>;
    if (fields) {
      out = {};
      for (const f of fields) {
        if (Object.prototype.hasOwnProperty.call(src, f)) defineOwn(out, f, src[f]);
      }
    } else {
      // Spread defines own data properties (an own `__proto__` stays a key).
      out = { ...src };
    }
    if (omitSet) for (const k of omitSet) delete out[k];
    return out;
  };
}

/**
 * Set `obj[key] = value` as an own, enumerable, writable, configurable data
 * property. Plain assignment with `key === '__proto__'` would call the
 * inherited setter and replace `obj`'s prototype instead.
 */
function defineOwn(obj: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(obj, key, { value, enumerable: true, writable: true, configurable: true });
}
