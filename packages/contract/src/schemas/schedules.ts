import { z } from 'zod';
import { USERNAME_MAX_LENGTH } from '../limits.js';

const cronRegex = /^(\S+\s+){4}\S+$/;

/**
 * `actorId` takes any form resolveActor accepts (id, name, `username~name`,
 * `username/name`), so it must fit the longest: username + separator + actor
 * name (CreateActorSchema caps names at 100).
 */
const ACTOR_REF_MAX_LENGTH = USERNAME_MAX_LENGTH + 1 + 100;

/**
 * Apify's schedule actions. A schedule here runs exactly one actor or one
 * task, so `actions` holds at most one. Unknown keys (an echoed `id`,
 * `runOptions`) are accepted and ignored.
 */
export const ScheduleRunActorActionSchema = z
  .object({
    type: z.literal('RUN_ACTOR'),
    actorId: z.string().min(1).max(ACTOR_REF_MAX_LENGTH),
    /** The INPUT as Apify sends it: a JSON document in `body`. */
    runInput: z
      .object({ body: z.string().nullish(), contentType: z.string().nullish() })
      .passthrough()
      .nullish(),
  })
  .passthrough();

export const ScheduleRunActorTaskActionSchema = z
  .object({
    type: z.literal('RUN_ACTOR_TASK'),
    actorTaskId: z.string().min(1).max(ACTOR_REF_MAX_LENGTH),
    /** Keys that override the task's saved input for the scheduled runs. */
    input: z.record(z.unknown()).nullish(),
  })
  .passthrough();

export const ScheduleActionSchema = z.discriminatedUnion('type', [
  ScheduleRunActorActionSchema,
  ScheduleRunActorTaskActionSchema,
]);

/**
 * A schedule names what it runs in one of three ways: `actorId` (with
 * `input`), `actorTaskId` (`input` then overrides the task's saved input),
 * or Apify's `actions`. The route refuses a schedule that names none or
 * more than one (`scheduleTarget`).
 */
export const CreateScheduleSchema = z.object({
  actorId: z.string().min(1).max(ACTOR_REF_MAX_LENGTH).optional(),
  actorTaskId: z.string().min(1).max(ACTOR_REF_MAX_LENGTH).optional(),
  actions: z
    .array(ScheduleActionSchema)
    .max(1, 'A schedule runs one actor or one task: at most one action')
    .optional(),
  name: z.string().min(1).max(200),
  cronExpression: z.string().regex(cronRegex, 'Must be a valid 5-field cron expression'),
  timezone: z.string().max(50).optional(),
  isEnabled: z.boolean().optional(),
  input: z.unknown().optional(),
});

export const UpdateScheduleSchema = CreateScheduleSchema.partial();

export type ScheduleTarget =
  | { kind: 'actor'; ref: string; input?: unknown }
  | { kind: 'task'; ref: string; input?: unknown }
  | { kind: 'none'; input?: unknown }
  | { kind: 'invalid'; message: string };

/**
 * What a parsed create or update body targets. `input` is the body's
 * `input`, or the action's (`runInput.body` parsed as JSON, or the task
 * action's `input`); undefined when the body sets none. `none`: the body
 * names no target (an update that keeps it).
 */
export function scheduleTarget(
  data: Pick<z.infer<typeof UpdateScheduleSchema>, 'actorId' | 'actorTaskId' | 'actions' | 'input'>
): ScheduleTarget {
  const action = data.actions?.[0];
  const named = [data.actorId, data.actorTaskId, action].filter((v) => v !== undefined).length;
  if (named > 1) {
    return {
      kind: 'invalid',
      message: 'A schedule must name at most one of actorId, actorTaskId, actions',
    };
  }
  if (action && data.input !== undefined) {
    return { kind: 'invalid', message: 'Set the input inside the action, not next to actions' };
  }
  if (data.actorId !== undefined) return { kind: 'actor', ref: data.actorId, input: data.input };
  if (data.actorTaskId !== undefined) {
    return { kind: 'task', ref: data.actorTaskId, input: data.input };
  }
  if (!action) return { kind: 'none', input: data.input };
  if (action.type === 'RUN_ACTOR_TASK') {
    return { kind: 'task', ref: action.actorTaskId, input: action.input ?? undefined };
  }
  const body = action.runInput?.body;
  if (body == null) return { kind: 'actor', ref: action.actorId };
  const contentType = action.runInput?.contentType;
  if (contentType && !/^application\/json\b/i.test(contentType)) {
    return { kind: 'invalid', message: 'runInput must be JSON (contentType application/json)' };
  }
  try {
    return { kind: 'actor', ref: action.actorId, input: JSON.parse(body) as unknown };
  } catch {
    return { kind: 'invalid', message: 'runInput.body is not valid JSON' };
  }
}
