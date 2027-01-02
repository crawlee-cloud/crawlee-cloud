import { z } from 'zod';
import { USERNAME_MAX_LENGTH } from '../limits.js';
import { utf8ByteLength } from '../encoding.js';
import { findJsonbUnsafeString } from './actors.js';

const cronRegex = /^(\S+\s+){4}\S+$/;

/**
 * `actorId` takes any form resolveActor accepts (id, name, `username~name`,
 * `username/name`), so it must fit the longest: username + separator + actor
 * name (CreateActorSchema caps names at 100).
 */
const ACTOR_REF_MAX_LENGTH = USERNAME_MAX_LENGTH + 1 + 100;

/**
 * Largest schedule `input`, in UTF-8 bytes of its JSON. It is stored in
 * Postgres and returned whole, twice (`input` and `actions[0].runInput.body`),
 * by every schedule read and list, so the 10 MiB body limit is too loose.
 */
export const MAX_SCHEDULE_INPUT_BYTES = 1024 * 1024;

/**
 * A schedule's `input`: any JSON value Postgres JSONB can store (no NUL
 * character or unpaired UTF-16 surrogate, which answered 500), at most
 * MAX_SCHEDULE_INPUT_BYTES serialized.
 */
const zScheduleInput = z.unknown().superRefine((input, ctx) => {
  if (input === undefined) return;
  const badPath = findJsonbUnsafeString(input, []);
  if (badPath) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: badPath,
      message: 'input must not contain NUL (\\u0000) characters or unpaired UTF-16 surrogates',
    });
    return;
  }
  const serialized = JSON.stringify(input);
  if (serialized !== undefined && utf8ByteLength(serialized) > MAX_SCHEDULE_INPUT_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `input must be at most ${MAX_SCHEDULE_INPUT_BYTES} bytes serialized`,
    });
  }
});

export const CreateScheduleSchema = z.object({
  actorId: z.string().min(1).max(ACTOR_REF_MAX_LENGTH),
  name: z.string().min(1).max(200),
  cronExpression: z.string().regex(cronRegex, 'Must be a valid 5-field cron expression'),
  timezone: z.string().max(50).optional(),
  isEnabled: z.boolean().optional(),
  input: zScheduleInput.optional(),
});

export const UpdateScheduleSchema = CreateScheduleSchema.partial();
