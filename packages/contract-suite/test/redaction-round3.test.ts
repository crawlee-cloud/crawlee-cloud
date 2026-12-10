import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import {
  assertNoSecrets,
  containsIpAddress,
  normalize,
  PLACEHOLDER,
  SecretLeakError,
} from '../src/normalize.js';

describe('IP addresses at word edges', () => {
  const cases = {
    sentenceFinal: 'request from 203.0.113.7.',
    underscorePrefixed: 'host_203.0.113.7 answered',
    inUrl: 'http://198.51.100.20:8080/v2/acts',
    letterPrefixed: 'ip198.51.100.21',
    ipv6Underscore: 'host_2001:db8::5 answered',
  };

  it('normalize scrubs them', () => {
    expect(normalize(cases)).toEqual({
      inUrl: 'http://<ip>:8080/v2/acts',
      ipv6Underscore: 'host_<ip> answered',
      letterPrefixed: 'ip<ip>',
      sentenceFinal: 'request from <ip>.',
      underscorePrefixed: 'host_<ip> answered',
    });
  });

  it('assertNoSecrets refuses each of them', () => {
    for (const [name, text] of Object.entries(cases)) {
      expect(containsIpAddress(text), name).toBe(true);
      expect(() => assertNoSecrets(JSON.stringify({ text })), name).toThrow(SecretLeakError);
    }
  });

  it('leaves versions and longer dotted numbers alone', () => {
    expect(containsIpAddress('v2.26.1 and 1.2.3.4.5')).toBe(false);
  });
});

describe('short account values', () => {
  const secrets = ['run'];

  it('leave words that merely contain them intact', () => {
    const out = normalize(
      { status: 'RUNNING', path: '/v2/actor-runs', note: 'rerun later' },
      { secrets }
    );
    expect(out).toEqual({ note: 'rerun later', path: '/v2/actor-runs', status: 'RUNNING' });
    expect(() =>
      assertNoSecrets(
        JSON.stringify({ status: 'RUNNING', path: '/v2/actor-runs', note: 'Run it' }),
        secrets
      )
    ).not.toThrow();
  });

  it('are redacted as a standalone value or path segment', () => {
    expect(
      normalize(
        { owner: 'run', actor: 'run~my-actor', url: 'https://x.test/users/run/acts' },
        { secrets }
      )
    ).toEqual({
      actor: '<redacted>~my-actor',
      owner: PLACEHOLDER.redacted,
      url: 'https://x.test/users/<redacted>/acts',
    });
    expect(() => assertNoSecrets('{"actor":"run~x"}', secrets)).toThrow(SecretLeakError);
    expect(() => assertNoSecrets('{"u":"/users/run/acts"}', secrets)).toThrow(SecretLeakError);
  });

  it('long secrets and emails still match case-insensitively as substrings', () => {
    expect(normalize({ a: 'xJANE-DOE-LONGx' }, { secrets: ['jane-doe-long'] })).toEqual({
      a: 'x<redacted>x',
    });
    expect(() => assertNoSecrets('{"a":"JO@EXAMPLE.ORG"}', ['jo@example.org'])).toThrow(
      SecretLeakError
    );
  });
});

describe('small fixes', () => {
  it('the webhook URL matches with or without a trailing slash', () => {
    const out = normalize(
      { a: 'https://hooks.example/x', b: 'https://hooks.example/x/' },
      { webhookUrl: 'https://hooks.example/x/' }
    );
    expect(out).toEqual({ a: PLACEHOLDER.webhookUrl, b: PLACEHOLDER.webhookUrl });
  });

  it('the record guard compares resolved goldens paths', async () => {
    const { DEFAULT_GOLDENS_DIR } = await import('../src/config.js');
    expect(() =>
      loadConfig({
        CONTRACT_BASE_URL: 'http://127.0.0.1:3000',
        CONTRACT_TOKEN: 't',
        CONTRACT_RECORD: '1',
        CONTRACT_GOLDENS_DIR: `${DEFAULT_GOLDENS_DIR}/../goldens/`,
      })
    ).toThrow(/committed goldens directory/);
  });
});
