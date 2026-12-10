import { describe, expect, it } from 'vitest';
import { ActorRunQuerySchema } from '../src/schemas/actors.js';

const b64 = (s: string) => Buffer.from(s, 'utf8').toString('base64');
const webhooks = JSON.stringify([
  { eventTypes: ['ACTOR.RUN.SUCCEEDED'], requestUrl: 'https://example.com/hook' },
]);

function messages(query: Record<string, string>): string[] {
  const r = ActorRunQuerySchema.safeParse(query);
  return r.success ? [] : r.error.issues.map((i) => i.message);
}

describe('ActorRunQuerySchema base64 JSON params', () => {
  it('accepts standard and URL-safe base64, with or without padding', () => {
    const std = b64('{"A":"1?>"}');
    const urlSafe = std.replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
    expect(ActorRunQuerySchema.parse({ envVars: std }).envVars).toEqual({ A: '1?>' });
    expect(ActorRunQuerySchema.parse({ envVars: urlSafe }).envVars).toEqual({ A: '1?>' });
    expect(ActorRunQuerySchema.parse({ webhooks: b64(webhooks) }).webhooks).toHaveLength(1);
  });

  // Each of these was a 400 "Must be base64-encoded JSON" from the API on Node 20.
  it.each([
    ['envVars', b64('﻿{}')],
    ['webhooks', b64('﻿' + webhooks)],
    ['envVars', 'Ł' + b64('{"A":"x"}')],
    ['webhooks', 'Ł' + b64(webhooks)],
    ['envVars', '中OA'],
    ['envVars', 'e30=中'],
    ['webhooks', b64(webhooks) + 'Ł'],
    ['envVars', b64('{"A":"x"}').slice(0, 4) + '😀' + b64('{"A":"x"}').slice(4)],
    ['envVars', '!!!'],
  ])('rejects %s=%j as not base64-encoded JSON', (key, value) => {
    expect(messages({ [key]: value })).toEqual(['Must be base64-encoded JSON']);
  });
});
