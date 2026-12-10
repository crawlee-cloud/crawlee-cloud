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
        if (Object.prototype.hasOwnProperty.call(src, f)) out[f] = src[f];
      }
    } else {
      out = { ...src };
    }
    if (omitSet) for (const k of omitSet) delete out[k];
    return out;
  };
}
