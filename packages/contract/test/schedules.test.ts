import { describe, expect, it } from 'vitest';
import { CreateScheduleSchema, UpdateScheduleSchema, scheduleTarget } from '../src/index.js';

const base = { name: 's', cronExpression: '* * * * *' };

describe('scheduleTarget', () => {
  it('reads actorId and actorTaskId with the body input', () => {
    expect(
      scheduleTarget(CreateScheduleSchema.parse({ ...base, actorId: 'a', input: { x: 1 } }))
    ).toEqual({ kind: 'actor', ref: 'a', input: { x: 1 } });
    expect(scheduleTarget(CreateScheduleSchema.parse({ ...base, actorTaskId: 'me~t' }))).toEqual({
      kind: 'task',
      ref: 'me~t',
      input: undefined,
    });
  });

  it("reads Apify's actions", () => {
    const task = CreateScheduleSchema.parse({
      ...base,
      actions: [{ type: 'RUN_ACTOR_TASK', actorTaskId: 't', input: { a: 1 } }],
    });
    expect(scheduleTarget(task)).toEqual({ kind: 'task', ref: 't', input: { a: 1 } });

    const actor = CreateScheduleSchema.parse({
      ...base,
      actions: [
        {
          id: 'echoed',
          type: 'RUN_ACTOR',
          actorId: 'a',
          runInput: { body: '{"q":2}', contentType: 'application/json; charset=utf-8' },
          runOptions: { build: 'latest' },
        },
      ],
    });
    expect(scheduleTarget(actor)).toEqual({ kind: 'actor', ref: 'a', input: { q: 2 } });
    expect(
      scheduleTarget(
        CreateScheduleSchema.parse({ ...base, actions: [{ type: 'RUN_ACTOR', actorId: 'a' }] })
      )
    ).toEqual({ kind: 'actor', ref: 'a' });
  });

  it('refuses two targets, input next to actions, and non-JSON runInput', () => {
    expect(
      scheduleTarget(CreateScheduleSchema.parse({ ...base, actorId: 'a', actorTaskId: 't' })).kind
    ).toBe('invalid');
    expect(
      scheduleTarget(
        CreateScheduleSchema.parse({
          ...base,
          input: {},
          actions: [{ type: 'RUN_ACTOR_TASK', actorTaskId: 't' }],
        })
      ).kind
    ).toBe('invalid');
    for (const runInput of [
      { body: 'x=1', contentType: 'text/plain' },
      { body: '{not json', contentType: 'application/json' },
    ]) {
      expect(
        scheduleTarget(
          CreateScheduleSchema.parse({
            ...base,
            actions: [{ type: 'RUN_ACTOR', actorId: 'a', runInput }],
          })
        ).kind
      ).toBe('invalid');
    }
  });

  it('refuses more than one action and unknown action types', () => {
    const two = [
      { type: 'RUN_ACTOR', actorId: 'a' },
      { type: 'RUN_ACTOR_TASK', actorTaskId: 't' },
    ];
    expect(CreateScheduleSchema.safeParse({ ...base, actions: two }).success).toBe(false);
    expect(
      CreateScheduleSchema.safeParse({ ...base, actions: [{ type: 'RUN_SOMETHING' }] }).success
    ).toBe(false);
  });

  it('an update without a target keeps it', () => {
    expect(scheduleTarget(UpdateScheduleSchema.parse({ input: { a: 1 } }))).toEqual({
      kind: 'none',
      input: { a: 1 },
    });
  });
});
