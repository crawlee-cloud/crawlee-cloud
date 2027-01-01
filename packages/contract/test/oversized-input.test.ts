import { describe, expect, it } from 'vitest';
import type { z } from 'zod';
import {
  ActorRunSchema,
  AddRequestSchema,
  BatchAddRequestSchema,
  CreateVersionSchema,
  CreateWebhookSchema,
  RunWebhookSchema,
  UpdateRequestSchema,
} from '../src/index.js';

// zod 3 records one issue per invalid element and keeps going after `.max()`
// has failed, so a 10 MB body of junk became millions of issues and ran the
// API out of memory (GHSA-mrhx-c7xc-m3w5).
const COUNT = 50_000;
const junkArray = Array<number>(COUNT).fill(0);
const junkRecord = Object.fromEntries(junkArray.map((_, i) => [`k${String(i)}`, 0]));
const url = 'https://example.com';

const cases: [string, z.ZodTypeAny, unknown][] = [
  ['webhook eventTypes', CreateWebhookSchema, { requestUrl: url, eventTypes: junkArray }],
  [
    'webhook headers',
    CreateWebhookSchema,
    { requestUrl: url, eventTypes: ['ACTOR.RUN.FAILED'], headers: junkRecord },
  ],
  ['run webhook eventTypes', RunWebhookSchema, { requestUrl: url, eventTypes: junkArray }],
  ['run webhooks', ActorRunSchema, { webhooks: junkArray }],
  ['run envVars', ActorRunSchema, { envVars: junkRecord }],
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

// A union nests the issues of each branch, so count them all.
function countIssues(issues: z.ZodIssue[]): number {
  return issues.reduce(
    (n, issue) =>
      n +
      (issue.code === 'invalid_union'
        ? issue.unionErrors.reduce((m, e) => m + countIssues(e.issues), 0)
        : 1),
    0
  );
}

describe('oversized version envVars', () => {
  it.each([
    ['array', junkArray],
    ['record', junkRecord],
  ])('%s form is rejected with one issue per union branch', (_name, envVars) => {
    const result = CreateVersionSchema.safeParse({ versionNumber: '1', envVars });
    expect(result.success).toBe(false);
    expect(countIssues(result.error?.issues ?? [])).toBe(2);
  });
});

describe('later refinements', () => {
  it('do not run on items that were never validated', () => {
    const envVars = Array<null>(2000).fill(null);
    expect(CreateVersionSchema.safeParse({ versionNumber: '1', envVars }).success).toBe(false);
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

  it('accepts any number of valid errorMessages, eventTypes and version envVars', () => {
    const errorMessages = Array<string>(5000).fill('boom');
    expect(UpdateRequestSchema.parse({ errorMessages }).errorMessages).toHaveLength(5000);
    const webhook = { requestUrl: url, eventTypes: Array<string>(500).fill('ACTOR.RUN.FAILED') };
    expect(CreateWebhookSchema.parse(webhook).eventTypes).toHaveLength(500);
    expect(RunWebhookSchema.parse(webhook).eventTypes).toHaveLength(500);
    const envVars = Array.from({ length: 2000 }, (_, i) => ({ name: `V${String(i)}`, value: 'x' }));
    const version = CreateVersionSchema.parse({ versionNumber: '1', envVars });
    expect(Object.keys(version.envVars ?? {})).toHaveLength(2000);
  });

  it('names the invalid key of a string record', () => {
    const result = AddRequestSchema.safeParse({ url, headers: { ok: 'v', bad: 1 } });
    expect(result.error?.issues[0]?.path).toEqual(['headers', 'bad']);
  });

  it('still rejects an empty eventTypes list', () => {
    expect(CreateWebhookSchema.safeParse({ requestUrl: url, eventTypes: [] }).success).toBe(false);
  });
});
