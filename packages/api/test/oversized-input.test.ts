import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ActorRunQuerySchema,
  ActorRunSchema,
  CreateActorSchema,
  RunWebhookSchema,
} from '../src/schemas/actors.js';
import { CreateVersionSchema } from '../src/schemas/registry.js';
import {
  AddRequestSchema,
  BatchAddRequestSchema,
  UpdateRequestSchema,
} from '../src/schemas/request-queues.js';
import { CreateWebhookSchema, UpdateWebhookSchema } from '../src/schemas/webhooks.js';

// zod 3 records one issue per invalid element and keeps going after `.max()`
// has failed, so a 10 MB body of junk became millions of issues and ran the
// API out of memory.
const COUNT = 50_000;
const junkArray = Array<number>(COUNT).fill(0);
const junkRecord = Object.fromEntries(junkArray.map((_, i) => [`k${String(i)}`, 0]));
const url = 'https://example.com';
const eventTypes = ['ACTOR.RUN.FAILED'];
const b64 = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64');

const cases: [string, z.ZodTypeAny, unknown][] = [
  ['webhook eventTypes', CreateWebhookSchema, { requestUrl: url, eventTypes: junkArray }],
  ['webhook update eventTypes', UpdateWebhookSchema, { eventTypes: junkArray }],
  ['webhook headers', CreateWebhookSchema, { requestUrl: url, eventTypes, headers: junkRecord }],
  ['run webhook eventTypes', RunWebhookSchema, { requestUrl: url, eventTypes: junkArray }],
  ['run webhooks', ActorRunSchema, { webhooks: junkArray }],
  ['run envVars', ActorRunSchema, { envVars: junkRecord }],
  ['run query webhooks', ActorRunQuerySchema, { webhooks: b64(junkArray) }],
  ['run query envVars', ActorRunQuerySchema, { envVars: b64(junkRecord) }],
  [
    'actor default envVars',
    CreateActorSchema,
    { name: 'a', defaultRunOptions: { envVars: junkRecord } },
  ],
  ['version envVars', CreateVersionSchema, { versionNumber: '1', envVars: junkRecord }],
  ['request batch', BatchAddRequestSchema, junkArray],
  ['request headers', AddRequestSchema, { url, headers: junkRecord }],
  ['request errorMessages', UpdateRequestSchema, { errorMessages: junkArray }],
];

describe('oversized invalid input', () => {
  it.each(cases)('%s is rejected with a single issue', (_name, schema, input) => {
    const result = schema.safeParse(input);
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
  });
});

describe('valid input is unchanged', () => {
  it('accepts a full batch of 1000 requests', () => {
    const batch = Array.from({ length: 1000 }, (_, i) => ({ url: `${url}/${String(i)}` }));
    expect(BatchAddRequestSchema.parse(batch)).toHaveLength(1000);
  });

  it('accepts a large record of strings', () => {
    const headers = Object.fromEntries(junkArray.map((_, i) => [`k${String(i)}`, 'v']));
    expect(AddRequestSchema.parse({ url, headers }).headers).toEqual(headers);
  });

  // v1.7.0 had no upper limit on these two, so a patch release can't add one.
  it('accepts any number of valid errorMessages and eventTypes', () => {
    const errorMessages = Array<string>(5000).fill('boom');
    expect(UpdateRequestSchema.parse({ errorMessages }).errorMessages).toHaveLength(5000);
    const many = Array<string>(500).fill('ACTOR.RUN.FAILED');
    const webhook = { requestUrl: url, eventTypes: many };
    expect(CreateWebhookSchema.parse(webhook).eventTypes).toHaveLength(500);
    expect(RunWebhookSchema.parse(webhook).eventTypes).toHaveLength(500);
  });

  it('names the invalid key of a string record', () => {
    const result = AddRequestSchema.safeParse({ url, headers: { ok: 'v', bad: 1 } });
    expect(result.error?.issues[0]?.path).toEqual(['headers', 'bad']);
  });

  it('still rejects an empty eventTypes list', () => {
    expect(CreateWebhookSchema.safeParse({ requestUrl: url, eventTypes: [] }).success).toBe(false);
  });
});
