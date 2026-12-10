import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, parseCapabilities, parseExtraHeaders } from '../src/config.js';
import { goldenPath, readGolden, writeGolden, type GoldenFile } from '../src/goldens.js';
import { formatMismatches, matchGolden } from '../src/match.js';
import { SecretLeakError } from '../src/normalize.js';
import { APIFY_BASE_URL, planRecording, RecorderRefusal } from '../src/record.js';

const fakeApifyToken = ['apify', 'api', 'x'.repeat(30)].join('_');

describe('matchGolden', () => {
  it('accepts equal values and extra keys (reported as extras)', () => {
    const r = matchGolden({ a: 1, b: { c: 'x' } }, { a: 1, b: { c: 'x', d: 2 }, e: true });
    expect(r.ok).toBe(true);
    expect(r.extras.sort()).toEqual(['b.d', 'e']);
  });

  it('treats placeholders as matchers', () => {
    const golden = { id: '<id>', at: '<timestamp>', n: '<number>', u: '<username>', s: '<string>' };
    expect(
      matchGolden(golden, { id: 'abc', at: '2026-12-10T00:00:00Z', n: 4, u: 'x', s: '' }).ok
    ).toBe(true);
    expect(
      matchGolden(golden, { id: '<id>', at: '<timestamp>', n: '<number>', u: '<username>', s: 'y' })
        .ok
    ).toBe(true);
    const bad = matchGolden(golden, { id: '', at: 'not a date', n: '4', u: 3, s: null });
    expect(bad.mismatches.map((m) => m.path).sort()).toEqual(['at', 'id', 'n', 's', 'u']);
  });

  it('reports missing keys, type changes, value changes and array lengths', () => {
    const r = matchGolden(
      { status: 404, body: { error: { type: 'record-not-found' } }, items: [1, 2], flag: true },
      { status: 400, body: { error: {} }, items: [1], flag: 'true' }
    );
    expect(r.ok).toBe(false);
    expect(r.mismatches.map((m) => `${m.path}:${m.reason.split(' ')[0]}`).sort()).toEqual([
      'body.error.type:missing',
      'flag:type',
      'items:array',
      'status:not',
    ]);
    expect(formatMismatches(r)).toContain('body.error.type: missing');
  });

  it('distinguishes null from objects', () => {
    expect(matchGolden({ a: null }, { a: {} }).ok).toBe(false);
    expect(matchGolden({ a: null }, { a: null }).ok).toBe(true);
  });
});

describe('planRecording (recorder guards)', () => {
  it('refuses without APIFY_TOKEN', () => {
    expect(() => planRecording({}, [])).toThrow(RecorderRefusal);
    expect(() => planRecording({ APIFY_TOKEN: '  ' }, [])).toThrow(/APIFY_TOKEN is not set/);
  });

  it('refuses in CI unless explicitly allowed', () => {
    expect(() => planRecording({ APIFY_TOKEN: 't0ken-value', CI: 'true' }, [])).toThrow(
      /Refusing to record in CI/
    );
    expect(() => planRecording({ APIFY_TOKEN: 't0ken-value', CI: '1' }, [])).toThrow(
      RecorderRefusal
    );
    expect(() => planRecording({ APIFY_TOKEN: 't0ken-value', CI: 'false' }, [])).not.toThrow();
    expect(() =>
      planRecording({ APIFY_TOKEN: 't0ken-value', CI: 'true', CONTRACT_RECORD_IN_CI: '1' }, [])
    ).not.toThrow();
  });

  it('never puts the token in the refusal message', () => {
    try {
      planRecording({ APIFY_TOKEN: 't0ken-value', CI: 'true' }, []);
    } catch (e) {
      expect((e as Error).message).not.toContain('t0ken-value');
    }
  });

  it('targets real Apify in recording mode with every capability, passing extra args to vitest', () => {
    const plan = planRecording({ APIFY_TOKEN: 't0ken-value' }, ['datasets']);
    expect(plan.env).toMatchObject({
      CONTRACT_BASE_URL: APIFY_BASE_URL,
      CONTRACT_TOKEN: 't0ken-value',
      CONTRACT_RECORD: '1',
      CONTRACT_CAPABILITIES: 'actors,webhook-delivery',
    });
    expect(plan.args).toEqual([
      'vitest',
      'run',
      '--config',
      'vitest.contract.config.ts',
      'datasets',
    ]);
  });

  it('lets the base URL and goldens directory be overridden for testing the recorder itself', () => {
    const plan = planRecording(
      {
        APIFY_TOKEN: 't0ken-value',
        CONTRACT_RECORD_BASE_URL: 'http://127.0.0.1:3000',
        CONTRACT_GOLDENS_DIR: '/tmp/x',
        CONTRACT_CAPABILITIES: '',
      },
      []
    );
    expect(plan.env.CONTRACT_BASE_URL).toBe('http://127.0.0.1:3000');
    expect(plan.env.CONTRACT_GOLDENS_DIR).toBe('/tmp/x');
    expect(plan.env.CONTRACT_CAPABILITIES).toBe('');
  });
});

describe('goldens', () => {
  let dir: string | undefined;
  afterEach(() => {
    if (dir) rmSync(dir, { recursive: true, force: true });
    dir = undefined;
  });

  const golden = (observation: unknown): GoldenFile => ({
    format: 1,
    resource: 'datasets',
    scenario: 'crud',
    recordedOn: '2026-12-10',
    clientVersion: '2.26.1',
    observation,
  });

  it('round-trips and reports a missing golden as undefined', () => {
    dir = mkdtempSync(join(tmpdir(), 'goldens-'));
    expect(readGolden(dir, 'datasets', 'crud')).toBeUndefined();
    const path = writeGolden(dir, golden({ id: '<id>' }), ['secret-value']);
    expect(path).toBe(goldenPath(dir, 'datasets', 'crud'));
    expect(readGolden(dir, 'datasets', 'crud')?.observation).toEqual({ id: '<id>' });
    expect(readFileSync(path, 'utf8').endsWith('\n')).toBe(true);
  });

  it('refuses to write a golden holding a secret or a token shape, and writes nothing', () => {
    dir = mkdtempSync(join(tmpdir(), 'goldens-'));
    expect(() => writeGolden(dir, golden({ u: 'account-user-xyz' }), ['account-user-xyz'])).toThrow(
      SecretLeakError
    );
    expect(() => writeGolden(dir, golden({ t: fakeApifyToken }), [])).toThrow(SecretLeakError);
    expect(existsSync(goldenPath(dir, 'datasets', 'crud'))).toBe(false);
  });

  it('rejects path-like names', () => {
    expect(() => goldenPath('/g', '../etc', 'x')).toThrow();
    expect(() => goldenPath('/g', 'datasets', 'a/b')).toThrow();
  });
});

describe('config', () => {
  it('is undefined without a base URL and requires a token with one', () => {
    expect(loadConfig({})).toBeUndefined();
    expect(() => loadConfig({ CONTRACT_BASE_URL: 'http://x' })).toThrow(/CONTRACT_TOKEN/);
  });

  it('strips a trailing slash and /v2 from the base URL', () => {
    expect(
      loadConfig({ CONTRACT_BASE_URL: 'http://x:3000/v2/', CONTRACT_TOKEN: 't' })?.baseUrl
    ).toBe('http://x:3000');
  });

  it('parses capabilities and rejects unknown ones', () => {
    expect([...parseCapabilities('actors, webhook-delivery')]).toEqual([
      'actors',
      'webhook-delivery',
    ]);
    expect(parseCapabilities(undefined).size).toBe(0);
    expect(() => parseCapabilities('teleport')).toThrow(/Unknown capability/);
  });

  it('parses extra headers without echoing invalid input', () => {
    expect(parseExtraHeaders('{"X-A":"1","X-B":2}')).toEqual({ 'X-A': '1', 'X-B': '2' });
    expect(() => parseExtraHeaders('not-json-sekrit')).toThrow(/JSON object/);
    try {
      parseExtraHeaders('not-json-sekrit');
    } catch (e) {
      expect((e as Error).message).not.toContain('sekrit');
    }
    expect(() => parseExtraHeaders('[1]')).toThrow();
  });
});
