import { describe, expect, it } from 'vitest';
import {
  CreateTaskSchema,
  UpdateTaskSchema,
  UpdateTaskInputSchema,
  ListTasksQuerySchema,
  MAX_TASK_INPUT_BYTES,
} from '../src/schemas/actor-tasks.js';
import { WebhookConditionSchema } from '../src/schemas/webhooks.js';

describe('actor task schemas', () => {
  it('accepts what apify-client sends and drops unknown keys', () => {
    const parsed = CreateTaskSchema.parse({
      actId: 'alice~my-actor',
      name: 'my-task',
      input: { q: 1 },
      options: { build: 'latest', timeoutSecs: 60, memoryMbytes: 256, maxItems: 10 },
      isPublic: true,
    });
    expect(parsed).toEqual({
      actId: 'alice~my-actor',
      name: 'my-task',
      input: { q: 1 },
      options: { build: 'latest', timeoutSecs: 60, memoryMbytes: 256 },
    });
  });

  it.each(['a~b', 'a/b', 'a b', ''])('rejects the name %j', (name) => {
    expect(CreateTaskSchema.safeParse({ actId: 'x', name }).success).toBe(false);
  });

  it('bounds options like a run', () => {
    expect(
      CreateTaskSchema.safeParse({ actId: 'x', name: 't', options: { timeoutSecs: 86_401 } })
        .success
    ).toBe(false);
    expect(
      CreateTaskSchema.safeParse({ actId: 'x', name: 't', options: { memoryMbytes: 0 } }).success
    ).toBe(false);
  });

  it('wants an object input that JSONB can store, within the size cap', () => {
    expect(UpdateTaskInputSchema.safeParse([1]).success).toBe(false);
    expect(UpdateTaskInputSchema.safeParse('x').success).toBe(false);
    expect(UpdateTaskInputSchema.safeParse({ a: 'nul\u0000' }).success).toBe(false);
    expect(UpdateTaskInputSchema.safeParse({ a: 'x'.repeat(MAX_TASK_INPUT_BYTES) }).success).toBe(
      false
    );
    expect(UpdateTaskInputSchema.parse({ a: [1, { b: null }] })).toEqual({ a: [1, { b: null }] });
  });

  it('update: actId and read-only fields are dropped, so GET -> PUT validates', () => {
    expect(
      UpdateTaskSchema.parse({
        id: 't1',
        actId: 'other',
        userId: 'u1',
        name: 'renamed',
        stats: { totalRuns: 3 },
        options: null,
      })
    ).toEqual({ name: 'renamed', options: null });
  });

  it('list query: apify-client booleans', () => {
    expect(ListTasksQuerySchema.parse({ desc: '1', limit: '5', offset: '2' })).toEqual({
      desc: true,
      limit: 5,
      offset: 2,
    });
  });

  it('webhook condition keeps actorTaskId', () => {
    expect(WebhookConditionSchema.parse({ actorTaskId: 'alice~my-task' })).toEqual({
      actorTaskId: 'alice~my-task',
    });
  });
});
