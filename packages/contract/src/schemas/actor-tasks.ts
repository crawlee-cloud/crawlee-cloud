import { z } from 'zod';

import { utf8ByteLength } from '../encoding.js';
import { zBoolQuery } from './common.js';
import { USERNAME_MAX_LENGTH } from '../limits.js';
import { findJsonbUnsafeString } from './actors.js';

/**
 * Apify actor tasks (`/v2/actor-tasks`): a saved input and run options for
 * one of the caller's actors.
 *
 * A task is addressed like an actor: by id, name or `username~name`, so a
 * name follows the actor-name rule (no `~` or `/`, which would make the
 * split ambiguous). `actId` takes every form the actor routes accept.
 */

/** A stored task input, serialized, at most this many UTF-8 bytes. */
export const MAX_TASK_INPUT_BYTES = 2 * 1024 * 1024;

/** username + separator + name (names are capped at 100, like actors'). */
const REF_MAX_LENGTH = USERNAME_MAX_LENGTH + 1 + 100;

export const TaskNameSchema = z
  .string()
  .min(1)
  .max(100)
  .regex(
    /^[a-zA-Z0-9._-]+$/,
    'Name must contain only letters, numbers, dots, dashes, and underscores'
  );

/**
 * The task's run options: defaults for every run started from it, below the
 * run's own query options and above the actor's defaultRunOptions. Bounds
 * match the per-run caps (ActorRunQuerySchema). `build` and `restartOnError`
 * are stored and returned; the runner always runs the actor's current build
 * and has no restart-on-error, as for a run started directly. Other keys
 * Apify defines (maxItems, maxTotalChargeUsd, ...) are pay-per-result
 * features and are dropped. `null` (Apify's spec allows it) is no value.
 */
export const TaskOptionsSchema = z.object({
  build: z.string().min(1).max(100).nullish(),
  timeoutSecs: z.number().int().positive().max(86_400).nullish(),
  memoryMbytes: z.number().int().positive().max(16_384).nullish(),
  restartOnError: z.boolean().nullish(),
});

export type TaskOptions = z.infer<typeof TaskOptionsSchema>;

/**
 * A task input: a JSON object (Apify's TaskInput), stored as JSONB, so it
 * must not hold a string Postgres refuses (NUL, lone surrogates) and is
 * capped at MAX_TASK_INPUT_BYTES serialized. `null` clears it (`{}`).
 */
export const TaskInputSchema = z.record(z.unknown()).superRefine((input, ctx) => {
  const badPath = findJsonbUnsafeString(input, []);
  if (badPath) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: badPath,
      message: 'input must not contain NUL (\\u0000) characters or unpaired UTF-16 surrogates',
    });
  }
  if (utf8ByteLength(JSON.stringify(input)) > MAX_TASK_INPUT_BYTES) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: [],
      message: `input must be at most ${MAX_TASK_INPUT_BYTES} bytes serialized`,
    });
  }
});

/**
 * POST /v2/actor-tasks. Unknown keys (isPublic, actorStandby, publicConfig,
 * and the read-only fields of a fetched task) are dropped.
 */
export const CreateTaskSchema = z.object({
  actId: z.string().min(1).max(REF_MAX_LENGTH),
  name: TaskNameSchema,
  title: z.string().max(200).nullish(),
  description: z.string().max(5000).nullish(),
  options: TaskOptionsSchema.nullish(),
  input: TaskInputSchema.nullish(),
});

/**
 * PUT /v2/actor-tasks/:actorTaskId: the fields sent replace the stored ones
 * (`options` and `input` as a whole). The actor can't be changed, so `actId`
 * is dropped like any other read-only field, and a GET -> PUT round trip of
 * the same object validates.
 */
export const UpdateTaskSchema = CreateTaskSchema.omit({ actId: true }).partial();

/**
 * PUT /v2/actor-tasks/:actorTaskId/input: the keys sent replace the stored
 * input's keys of the same name, the others are kept (Apify's semantics).
 */
export const UpdateTaskInputSchema = TaskInputSchema;

/**
 * GET /v2/actor-tasks: Apify's pagination. `limit` is clamped to 1..1000 by
 * the route (default 100, like the actor list); `desc` lists newest first
 * (default oldest first, as on Apify).
 */
export const ListTasksQuerySchema = z.object({
  offset: z.coerce.number().int().min(0).optional(),
  limit: z.coerce.number().int().min(0).optional(),
  desc: zBoolQuery,
});

export type ListTasksQuery = z.infer<typeof ListTasksQuerySchema>;
