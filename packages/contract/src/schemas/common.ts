import { z } from 'zod';

/**
 * Boolean query param as sent by Apify clients. `apify-client` serializes
 * booleans with `Number(value)`, so they arrive as `1`/`0`; browsers and curl
 * users send `true`/`false`. Absent stays `undefined` so each route keeps its
 * own default (e.g. `desc` on /actor-runs defaults to true, `forefront` to
 * false). Anything else is a validation error rather than a silent `false`.
 */
export const zBoolQuery = z
  .union([z.boolean(), z.enum(['true', 'false', '1', '0'])])
  .optional()
  .transform((v) => (v === undefined ? undefined : v === true || v === 'true' || v === '1'));

// zod 3's `z.string().datetime()`: a calendar date (leap years checked), `T`,
// hours and minutes, optional seconds with any fraction, and `Z`. zod 4's
// `z.iso.datetime()` requires the seconds (RFC 3339), which would reject
// `2026-01-01T00:00Z`, accepted before.
const ISO_DATETIME =
  /^((\d\d[2468][048]|\d\d[13579][26]|\d\d0[48]|[02468][048]00|[13579][26]00)-02-29|\d{4}-((0[13578]|1[02])-(0[1-9]|[12]\d|3[01])|(0[469]|11)-(0[1-9]|[12]\d|30)|(02)-(0[1-9]|1\d|2[0-8])))T([01]\d|2[0-3]):[0-5]\d(:[0-5]\d(\.\d+)?)?Z$/;

/**
 * UTC ISO 8601 timestamp, seconds optional (`2026-01-01T00:00Z` and
 * `2026-01-01T00:00:00.000Z`). A mismatch is zod's own `invalid_format`
 * issue with `format: 'datetime'`, like `z.iso.datetime()`.
 */
export const zIsoDatetime = z.stringFormat('datetime', ISO_DATETIME, {
  error: 'Invalid ISO datetime',
});
