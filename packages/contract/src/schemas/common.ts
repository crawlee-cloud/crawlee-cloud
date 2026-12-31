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

/**
 * Array of `min` to `max` items whose length is checked BEFORE the items are.
 *
 * Use this instead of `z.array(item).max(n)` for request bodies: zod 3 still
 * validates every item after `.max()` has failed and records an issue for each
 * invalid one, so a 10 MB body of junk ran the API out of memory
 * (GHSA-mrhx-c7xc-m3w5).
 *
 * The length issue is `fatal` so that parsing stops there. A plain `.max()`
 * only marks the value dirty, and refinements chained after this schema would
 * then run on items that were never validated.
 */
export function zBoundedArray<T extends z.ZodTypeAny>(
  item: T,
  { min = 0, max }: { min?: number; max: number }
) {
  return z
    .array(z.unknown())
    .superRefine((items, ctx) => {
      const shared = { type: 'array', inclusive: true, exact: false, fatal: true } as const;
      if (items.length > max) {
        ctx.addIssue({ code: z.ZodIssueCode.too_big, maximum: max, ...shared });
      } else if (items.length < min) {
        ctx.addIssue({ code: z.ZodIssueCode.too_small, minimum: min, ...shared });
      }
    })
    .pipe(z.array(item));
}

/**
 * `z.record(z.string())` that stops at the first non-string value, for the
 * same reason as zBoundedArray. Size is not limited, so valid input is
 * unaffected.
 */
export const zStringRecord = z
  .record(z.unknown())
  .superRefine((record, ctx) => {
    const key = Object.keys(record).find((k) => typeof record[k] !== 'string');
    if (key !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.invalid_type,
        expected: z.ZodParsedType.string,
        received: z.getParsedType(record[key]),
        path: [key],
        fatal: true,
      });
    }
  })
  .pipe(z.record(z.string()));
