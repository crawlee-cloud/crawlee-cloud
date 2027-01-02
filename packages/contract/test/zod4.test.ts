import { readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import {
  ActorRunQuerySchema,
  ActorRunSchema,
  AddRequestSchema,
  BatchAddRequestSchema,
  CreateWebhookSchema,
  ListRunsQuerySchema,
  UpdateRequestSchema,
} from '../src/index.js';
import * as helpers from '../src/helpers.js';

const SRC = resolve(dirname(fileURLToPath(import.meta.url)), '../src');

// GHSA-mrhx-c7xc-m3w5: zod 3 kept validating every element after `.max()`
// had failed and recorded an issue for each invalid one. zod >= 4.6.6 stops at
// the length check.
describe('arrays with a max length', () => {
  const junk = Array<number>(50_000).fill(0);
  const b64 = (v: unknown) => Buffer.from(JSON.stringify(v), 'utf8').toString('base64');

  it.each([
    ['request batch', () => BatchAddRequestSchema.safeParse(junk)],
    ['run webhooks (body)', () => ActorRunSchema.safeParse({ webhooks: junk })],
    ['run webhooks (query)', () => ActorRunQuerySchema.safeParse({ webhooks: b64(junk) })],
  ])('%s: an oversized invalid array is one too_big issue', (_name, parse) => {
    const result = parse();
    expect(result.success).toBe(false);
    expect(result.error?.issues).toHaveLength(1);
    expect(result.error?.issues[0]).toMatchObject({ code: 'too_big' });
  });
});

describe('ISO datetime params', () => {
  // What zod 3's z.string().datetime() accepted, seconds optional included.
  it.each([
    '2026-01-01T00:00Z',
    '2026-01-01T00:00:00Z',
    '2026-01-01T23:59:59.123456Z',
    '2024-02-29T12:00:00.000Z',
  ])('accepts %s', (value) => {
    expect(ListRunsQuerySchema.parse({ since: value }).since).toBe(value);
    expect(UpdateRequestSchema.parse({ handledAt: value }).handledAt).toBe(value);
  });

  it.each([
    '2026-01-01',
    '2026-01-01T00:00:00',
    '2026-01-01T00:00:00+01:00',
    '2026-02-30T00:00:00Z',
    '2025-02-29T00:00:00Z',
    '2026-01-01T24:00:00Z',
    '2026-01-01T00:00:60Z',
    'yesterday',
  ])('rejects %s with an invalid_format datetime issue', (value) => {
    const result = ListRunsQuerySchema.safeParse({ since: value });
    expect(result.error?.issues).toEqual([
      {
        code: 'invalid_format',
        format: 'datetime',
        path: ['since'],
        message: 'Invalid ISO datetime',
      },
    ]);
  });
});

describe('string records', () => {
  it('reports the key of a non-string value', () => {
    const result = AddRequestSchema.safeParse({ url: 'https://example.com', headers: { A: 1 } });
    expect(result.error?.issues[0]).toMatchObject({
      code: 'invalid_type',
      expected: 'string',
      path: ['headers', 'A'],
    });
  });

  it('webhook condition still rejects unknown keys', () => {
    const result = CreateWebhookSchema.safeParse({
      eventTypes: ['ACTOR.RUN.FAILED'],
      requestUrl: 'https://example.com',
      condition: { actorID: 'x' },
    });
    expect(result.error?.issues[0]).toMatchObject({
      code: 'unrecognized_keys',
      keys: ['actorID'],
      path: ['condition'],
    });
  });
});

describe('@crawlee-cloud/contract/helpers', () => {
  // Every module reachable from helpers.ts through relative imports.
  function reachable(file: string, seen = new Set<string>()): Set<string> {
    if (seen.has(file)) return seen;
    seen.add(file);
    const source = readFileSync(file, 'utf8');
    for (const [, spec] of source.matchAll(/(?:import|export)[^'"]*from\s+'([^']+)'/g)) {
      if (spec.startsWith('.')) reachable(join(dirname(file), spec.replace(/\.js$/, '.ts')), seen);
    }
    return seen;
  }

  it('imports nothing but its own zod-free modules', () => {
    const files = [...reachable(join(SRC, 'helpers.ts'))];
    expect(files.map((f) => f.slice(SRC.length + 1)).sort()).toEqual([
      'constants.ts',
      'dataset-items.ts',
      'encoding.ts',
      'helpers.ts',
      'limits.ts',
      'pagination.ts',
      'responses.ts',
      'run-status.ts',
    ]);
    for (const file of files) {
      expect(readFileSync(file, 'utf8')).not.toMatch(/from\s+'(?!\.)/);
    }
  });

  it('is exported by package.json', () => {
    const pkg = JSON.parse(readFileSync(join(SRC, '../package.json'), 'utf8')) as {
      exports: Record<string, { import: string; types: string }>;
    };
    expect(pkg.exports['./helpers']).toMatchObject({
      import: './dist/helpers.js',
      types: './dist/helpers.d.ts',
    });
  });

  it('has the constants and pure helpers, and no schema', () => {
    expect(helpers.RUN_STATUSES).toContain('SUCCEEDED');
    expect(helpers.SUPPORTED_WEBHOOK_EVENTS).toContain('ACTOR.RUN.FAILED');
    expect(helpers.STORE_MAX_LIMIT).toBe(100);
    expect(helpers.MAX_ACTOR_DEFINITION_BYTES).toBe(2 * 1024 * 1024);
    expect(helpers.USERNAME_MAX_LENGTH).toBe(30);
    expect(helpers.parseKeyList('a, b')).toEqual(['a', 'b']);
    expect(helpers.buildItemProjection(['a'], undefined)?.({ a: 1, b: 2 })).toEqual({ a: 1 });
    expect(helpers.utf8ByteLength('é')).toBe(2);
    expect(helpers.listPage([1], { total: 1, offset: 0, limit: 1, desc: false }).count).toBe(1);
    expect(helpers.toApifyRunStatus('LEASED')).toBe('READY');
    expect(helpers.APIFY_REQUIRED_KEYS.run).toContain('buildId');
    expect(Object.keys(helpers).filter((k) => k.endsWith('Schema') || k.startsWith('z'))).toEqual(
      []
    );
  });
});
