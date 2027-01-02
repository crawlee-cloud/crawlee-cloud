import { describe, expect, it } from 'vitest';
import {
  CreateScheduleSchema,
  MAX_SCHEDULE_INPUT_BYTES,
  UpdateScheduleSchema,
} from '../src/schemas/schedules.js';

const base = { actorId: 'abc', name: 'nightly', cronExpression: '0 0 * * *' };

describe('schedule input', () => {
  it('accepts any JSON value within the bound', () => {
    for (const input of [{ url: 'https://a.b', n: [1, 2] }, 'text', 3, null, [], '😀']) {
      expect(CreateScheduleSchema.parse({ ...base, input }).input).toEqual(input);
    }
    expect(CreateScheduleSchema.parse(base).input).toBeUndefined();
  });

  it('refuses an unpaired UTF-16 surrogate or a NUL in a value or a key, with its path', () => {
    for (const [input, path] of [
      [{ a: 'x\ud800y' }, ['input', 'a']],
      [{ list: ['ok', '\udc00'] }, ['input', 'list', 1]],
      [{ ['k\ud83d']: 1 }, ['input', 'k\ud83d']],
      [{ a: 'x\u0000' }, ['input', 'a']],
    ] as const) {
      const r = CreateScheduleSchema.safeParse({ ...base, input });
      expect(r.success).toBe(false);
      expect(r.error.issues[0].path).toEqual(path);
    }
  });

  it(`refuses an input over ${MAX_SCHEDULE_INPUT_BYTES} bytes serialized, on create and update`, () => {
    // 8 bytes of JSON around the string: {"s":"…"}
    const at = { s: 'x'.repeat(MAX_SCHEDULE_INPUT_BYTES - 8) };
    const over = { s: 'x'.repeat(MAX_SCHEDULE_INPUT_BYTES - 7) };
    expect(CreateScheduleSchema.safeParse({ ...base, input: at }).success).toBe(true);
    expect(CreateScheduleSchema.safeParse({ ...base, input: over }).success).toBe(false);
    expect(UpdateScheduleSchema.safeParse({ input: over }).success).toBe(false);
    expect(UpdateScheduleSchema.safeParse({ name: 'x' }).success).toBe(true);
  });
});
