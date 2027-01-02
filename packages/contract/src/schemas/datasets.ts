import { z } from 'zod';
import { zBoolQuery } from './common.js';

export const CreateDatasetSchema = z.object({
  name: z
    .string()
    .min(1)
    .max(100)
    .regex(
      /^[a-zA-Z0-9._-]+$/,
      'Name must contain only letters, numbers, dots, dashes, and underscores'
    )
    .optional(),
});

/**
 * Boolean list-items query flag (`desc`, `clean`, ...) via the shared
 * zBoolQuery (`1`/`0`/`true`/`false`; anything else throws a ZodError, a 400
 * validation_error). Absent or empty is false: like `fields=`, apify-client
 * may serialize an unset flag as an empty string.
 */
export function isTrueQuery(value: string | undefined): boolean {
  return zBoolQuery.parse(value === '' ? undefined : value) ?? false;
}
