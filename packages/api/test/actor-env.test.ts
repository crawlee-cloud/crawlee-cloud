/**
 * The API's copy of the Actor environment rules (src/lib/actor-env.ts), used
 * to build runner protocol v2 job specs. The behaviour is tested in the
 * runner package (packages/runner/test/actor-env.test.ts); here: the copies
 * are byte-identical, and the rules hold on this copy.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { buildPlatformEnv, mergeActorEnv } from '../src/lib/actor-env.js';

describe('actor-env duplication', () => {
  it('is byte-identical to packages/runner/src/actor-env.ts', () => {
    const read = (rel: string) =>
      readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');
    expect(read('../src/lib/actor-env.ts')).toBe(read('../../runner/src/actor-env.ts'));
  });
});

describe('actor-env (API copy)', () => {
  const platform = buildPlatformEnv({
    runId: 'r1',
    actorId: 'a1',
    userId: 'u1',
    apiBaseUrl: 'https://api.example.com',
    token: 'cpr_x',
    defaultDatasetId: 'd1',
    defaultKeyValueStoreId: 'k1',
    defaultRequestQueueId: 'q1',
    memoryMbytes: 512,
    timeoutSecs: 60,
    now: Date.UTC(2027, 0, 1),
  });

  it('builds the platform variables from its options only', () => {
    expect(platform).toMatchObject({
      APIFY_TOKEN: 'cpr_x',
      APIFY_API_BASE_URL: 'https://api.example.com',
      APIFY_DEFAULT_DATASET_ID: 'd1',
      ACTOR_RUN_ID: 'r1',
      APIFY_MEMORY_MBYTES: '512',
      APIFY_TIMEOUT_AT: '2027-01-01T00:01:00.000Z',
    });
    expect(platform.APIFY_PROXY_PASSWORD).toBeUndefined();
  });

  it('keeps reserved platform variables out of actor and runtime env', () => {
    const { env, blocked } = mergeActorEnv(
      platform,
      { APIFY_TOKEN: 'stolen', FOO: 'a', APIFY_HEADLESS: '0' },
      { ACTOR_RUN_ID: 'other', FOO: 'b' }
    );
    expect(env.APIFY_TOKEN).toBe('cpr_x');
    expect(env.ACTOR_RUN_ID).toBe('r1');
    expect(env.FOO).toBe('b');
    expect(env.APIFY_HEADLESS).toBe('0');
    expect(blocked.sort()).toEqual(['ACTOR_RUN_ID', 'APIFY_TOKEN']);
  });
});
