import { describe, expect, it } from 'vitest';
import { DEFAULT_GOLDENS_DIR, loadConfig } from '../src/config.js';
import type { ContractConfig } from '../src/config.js';
import { fetchIdentity, makeClient } from '../src/harness.js';
import {
  assertNoSecrets,
  containsIpAddress,
  normalize,
  PLACEHOLDER,
  SecretLeakError,
  secretVariants,
} from '../src/normalize.js';

// Shapes built at runtime: no literal credential sits in the source.
const awsKeyId = ['AK', 'IA', 'Q'.repeat(16)].join('');

describe('run meta, hosts and addresses', () => {
  it('redacts clientIp, maps userAgent and containerUrl, keeps origin (Apify-shaped run)', () => {
    const run = {
      id: 'runidvalue0000001',
      status: 'SUCCEEDED',
      meta: {
        origin: 'API',
        clientIp: '203.0.113.7',
        userAgent: 'ApifyClient/2.26.1 (darwin; Node/20.10.0)',
      },
      containerUrl: 'https://abcd1234efgh.runs.apify.net',
      consoleUrl: 'https://console.apify.com/actors/runs/runidvalue0000001',
    };
    expect(normalize(run)).toEqual({
      consoleUrl: '<console>/actors/runs/<id>',
      containerUrl: PLACEHOLDER.containerUrl,
      id: PLACEHOLDER.id,
      meta: { clientIp: PLACEHOLDER.redacted, origin: 'API', userAgent: PLACEHOLDER.string },
      status: 'SUCCEEDED',
    });
    expect(() => assertNoSecrets(JSON.stringify(normalize(run)))).not.toThrow();
  });

  it('scrubs IPv4 and IPv6 addresses inside strings but not clock times or versions', () => {
    const out = normalize({
      log: 'from 203.0.113.7 and 2001:db8::1 and fe80:0:0:0:200:f8ff:fe21:67cf at 10:11:12, v2.26.1',
    }) as { log: string };
    expect(out.log).toBe('from <ip> and <ip> and <ip> at 10:11:12, v2.26.1');
  });

  it('assertNoSecrets refuses an IP address', () => {
    expect(containsIpAddress('{"x":"10.0.0.5"}')).toBe(true);
    expect(() => assertNoSecrets('{"meta":{"from":"198.51.100.20"}}')).toThrow(/IP address/);
    expect(() => assertNoSecrets('{"v":"2001:db8::7"}')).toThrow(SecretLeakError);
  });

  it('maps the webhook request URL and the console origin', () => {
    expect(
      normalize(
        {
          requestUrl: 'https://hooks.internal.example/x?y=1',
          text: 'see https://console.apify.com/x',
        },
        { webhookUrl: 'https://hooks.internal.example/x?y=1' }
      )
    ).toEqual({ requestUrl: PLACEHOLDER.webhookUrl, text: 'see <console>/x' });
  });
});

describe('presigned URLs', () => {
  it('scrubs X-Amz-* and generic signature parameters, and AWS key ids anywhere', () => {
    const url =
      `https://bucket.s3.amazonaws.com/k?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=${awsKeyId}%2F20261210%2Fus-east-1` +
      `&X-Amz-Security-Token=${'t'.repeat(40)}&X-Amz-Signature=${'a'.repeat(64)}&Expires=1765361472&Signature=abc&Key-Pair-Id=K1`;
    const out = normalize({ headers: { location: url }, note: `id ${awsKeyId}` }) as {
      headers: { location: string };
      note: string;
    };
    expect(out.headers.location).not.toContain(awsKeyId);
    expect(out.headers.location).not.toContain('t'.repeat(40));
    expect(out.headers.location).toContain('X-Amz-Signature=<redacted>');
    expect(out.headers.location).toContain('X-Amz-Algorithm=<redacted>');
    expect(out.headers.location).toContain('Expires=<redacted>');
    expect(out.headers.location).toContain('Key-Pair-Id=<redacted>');
    expect(out.note).toBe('id <redacted>');
    expect(() => assertNoSecrets(`{"k":"${awsKeyId}"}`)).toThrow(/token-shaped/);
  });
});

describe('secret variants', () => {
  const secret = 'Jane Doe+Co/x';

  it('lists raw, percent-encoded and JSON-escaped forms', () => {
    expect(secretVariants(secret)).toEqual(
      expect.arrayContaining([secret, encodeURIComponent(secret), encodeURI(secret)])
    );
    expect(secretVariants('a"b')).toContain('a\\"b');
  });

  it('normalize scrubs encoded and case variants', () => {
    const out = normalize(
      {
        a: `q=${encodeURIComponent(secret)}`,
        b: `path ${encodeURI(secret)}`,
        c: secret.toUpperCase(),
        d: secret.toLowerCase(),
      },
      { secrets: [secret] }
    ) as Record<string, string>;
    expect(out).toEqual({
      a: 'q=<redacted>',
      b: 'path <redacted>',
      c: '<redacted>',
      d: '<redacted>',
    });
  });

  it('assertNoSecrets catches encoded, JSON-escaped, case and percent-decoded variants', () => {
    expect(() => assertNoSecrets(`{"a":"${encodeURIComponent(secret)}"}`, [secret])).toThrow(
      SecretLeakError
    );
    expect(() => assertNoSecrets(JSON.stringify({ a: secret.toUpperCase() }), [secret])).toThrow(
      SecretLeakError
    );
    expect(() => assertNoSecrets(JSON.stringify({ a: 'x"y' }), ['x"y'])).toThrow(SecretLeakError);
    // Double-encoded: only the percent-decoded copy reveals it.
    expect(() =>
      assertNoSecrets(`{"a":"${encodeURIComponent(encodeURIComponent(secret))}"}`, [secret])
    ).toThrow(SecretLeakError);
  });

  it('scrubs account values of 3 characters', () => {
    expect(normalize({ path: 'bob~my-actor' }, { secrets: ['bob'] })).toEqual({
      path: '<redacted>~my-actor',
    });
    expect(() => assertNoSecrets('{"x":"bob~a"}', ['bob'])).toThrow(SecretLeakError);
  });
});

describe('placeholders kept narrow', () => {
  it('keeps empty strings under id keys', () => {
    expect(normalize({ actorTaskId: '', actId: 'actidvalue000001' })).toEqual({
      actId: PLACEHOLDER.id,
      actorTaskId: '',
    });
  });

  it('maps message only under error', () => {
    expect(
      normalize({ message: 'hello', error: { message: 'Not found', type: 'record-not-found' } })
    ).toEqual({
      error: { message: PLACEHOLDER.string, type: 'record-not-found' },
      message: 'hello',
    });
  });

  it('keeps request queue counters concrete', () => {
    expect(
      normalize({ pendingRequestCount: 2, handledRequestCount: 1, totalRequestCount: 3 })
    ).toEqual({
      handledRequestCount: 1,
      pendingRequestCount: 2,
      totalRequestCount: 3,
    });
  });
});

describe('record mode guard', () => {
  it('refuses to record a non-Apify server into the default goldens directory', () => {
    expect(() =>
      loadConfig({
        CONTRACT_BASE_URL: 'http://127.0.0.1:3000',
        CONTRACT_TOKEN: 't',
        CONTRACT_RECORD: '1',
      })
    ).toThrow(/committed goldens directory/);
    expect(
      loadConfig({
        CONTRACT_BASE_URL: 'http://127.0.0.1:3000',
        CONTRACT_TOKEN: 't',
        CONTRACT_RECORD: '1',
        CONTRACT_GOLDENS_DIR: '/tmp/scratch-goldens',
      })?.record
    ).toBe(true);
    expect(
      loadConfig({
        CONTRACT_BASE_URL: 'https://api.apify.com/v2',
        CONTRACT_TOKEN: 't',
        CONTRACT_RECORD: '1',
      })?.goldensDir
    ).toBe(DEFAULT_GOLDENS_DIR);
  });
});

describe('extra headers are secrets', () => {
  it('fetchIdentity adds header values and the raw env string', async () => {
    const raw = '{"X-Access-Id":"access-id-value","X-Access-Secret":"access-secret-value"}';
    const config: ContractConfig = {
      ...loadConfig({
        CONTRACT_BASE_URL: 'http://127.0.0.1:1',
        CONTRACT_TOKEN: 'tok-value',
        CONTRACT_EXTRA_HEADERS: raw,
      }),
      maxRetries: 0,
    };
    // Port 1 refuses connections: users/me fails, which is tolerated when not recording.
    const identity = await fetchIdentity(config, makeClient(config)).catch(() => undefined);
    // A connection error is not an API answer; fetchIdentity still returns the base secrets.
    expect(identity?.secrets).toEqual(['tok-value', 'access-id-value', 'access-secret-value', raw]);
  });
});
