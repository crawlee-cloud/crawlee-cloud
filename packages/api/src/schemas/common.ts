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
 * Array of at most `max` items whose length is checked BEFORE the items are.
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
export function zBoundedArray<T extends z.ZodTypeAny>(item: T, max: number) {
  return z
    .array(z.unknown())
    .superRefine((items, ctx) => {
      if (items.length <= max) return;
      ctx.addIssue({
        code: z.ZodIssueCode.too_big,
        maximum: max,
        type: 'array',
        inclusive: true,
        exact: false,
        fatal: true,
      });
    })
    .pipe(z.array(item));
}

/**
 * Array with no upper limit that stops at the first invalid item, for the same
 * reason as zBoundedArray. Use it where a limit would reject input that used to
 * be valid. Items are parsed twice, so keep `item` cheap.
 */
export function zFailFastArray<T extends z.ZodTypeAny>(item: T, min = 0) {
  return z
    .array(z.unknown())
    .superRefine((items, ctx) => {
      if (items.length < min) {
        ctx.addIssue({
          code: z.ZodIssueCode.too_small,
          minimum: min,
          type: 'array',
          inclusive: true,
          exact: false,
          fatal: true,
        });
        return;
      }
      for (const [index, value] of items.entries()) {
        const result = item.safeParse(value);
        if (result.success) continue;
        for (const issue of result.error.issues) {
          ctx.addIssue({ ...issue, path: [index, ...issue.path], fatal: true });
        }
        return;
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
