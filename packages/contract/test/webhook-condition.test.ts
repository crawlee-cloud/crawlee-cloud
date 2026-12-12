import { describe, expect, it } from 'vitest';
import { CreateWebhookSchema, UpdateWebhookSchema } from '../src/schemas/webhooks.js';

const base = { eventTypes: ['ACTOR.RUN.SUCCEEDED'], requestUrl: 'https://example.com/hook' };

describe('webhook condition', () => {
  it('reads null and {} as global', () => {
    expect(CreateWebhookSchema.parse({ ...base, condition: null }).condition).toBeNull();
    expect(CreateWebhookSchema.parse({ ...base, condition: {} }).condition).toBeNull();
    expect(UpdateWebhookSchema.parse({ condition: {} }).condition).toBeNull();
  });

  it('keeps a single scope', () => {
    expect(UpdateWebhookSchema.parse({ condition: { actorId: 'a1' } }).condition).toEqual({
      actorId: 'a1',
    });
    expect(UpdateWebhookSchema.parse({ condition: { actorRunId: 'r1' } }).condition).toEqual({
      actorRunId: 'r1',
    });
  });

  // Stripping the unknown key would leave {} and make the webhook global.
  it.each([{ actorID: 'a1' }, { actor_id: 'a1' }, { actorId: 'a1', extra: true }])(
    'rejects unknown keys: %j',
    (condition) => {
      const create = CreateWebhookSchema.safeParse({ ...base, condition });
      const update = UpdateWebhookSchema.safeParse({ condition });
      expect(create.success).toBe(false);
      expect(update.success).toBe(false);
      expect(update.error?.issues[0]?.code).toBe('unrecognized_keys');
    }
  );

  it('rejects more than one scope', () => {
    expect(
      UpdateWebhookSchema.safeParse({ condition: { actorId: 'a1', actorRunId: 'r1' } }).success
    ).toBe(false);
  });
});
