/** The optional `proxy` field of a job spec: strict shape, codes only. */
import { describe, expect, it } from 'vitest';
import {
  checkJobSpecProxy,
  isProxyUpstreamUrl,
  MAX_PROXY_UPSTREAMS,
  MAX_PROXY_URL_LENGTH,
} from '../src/index.js';

describe('checkJobSpecProxy', () => {
  it('accepts direct mode', () => {
    expect(checkJobSpecProxy({ mode: 'direct' })).toEqual({
      ok: true,
      refusals: [],
      vetted: { mode: 'direct' },
    });
  });

  it('accepts upstream mode with http, https and socks5 URLs, and copies the list', () => {
    const upstreams = [
      'http://user-{session}:pw@proxy.example.com:8080',
      'https://proxy.example.com/',
      'socks5://u:p@[2001:db8::1]:1080',
    ];
    const r = checkJobSpecProxy({ mode: 'upstream', upstreams });
    expect(r.ok).toBe(true);
    expect(r.vetted).toEqual({ mode: 'upstream', upstreams });
    expect(r.vetted?.upstreams).not.toBe(upstreams);
  });

  it.each<[string, unknown, string]>([
    ['not an object', 'direct', 'not_an_object'],
    ['array', [], 'not_an_object'],
    ['null', null, 'not_an_object'],
    ['unknown key', { mode: 'direct', extra: 1 }, 'unknown_field'],
    ['missing mode', {}, 'proxy_mode'],
    ['other mode', { mode: 'residential' }, 'proxy_mode'],
    [
      'upstreams with direct',
      { mode: 'direct', upstreams: ['http://a.example'] },
      'proxy_upstreams',
    ],
    ['upstream without list', { mode: 'upstream' }, 'proxy_upstreams'],
    ['empty list', { mode: 'upstream', upstreams: [] }, 'proxy_upstreams'],
    ['list not an array', { mode: 'upstream', upstreams: 'http://a.example' }, 'proxy_upstreams'],
    [
      'too many',
      { mode: 'upstream', upstreams: Array(MAX_PROXY_UPSTREAMS + 1).fill('http://a.example') },
      'proxy_upstreams',
    ],
    ['bad url', { mode: 'upstream', upstreams: ['ftp://a.example'] }, 'proxy_upstream_url'],
  ])('refuses %s', (_name, input, code) => {
    const r = checkJobSpecProxy(input);
    expect(r.ok).toBe(false);
    expect(r.refusals).toContain(code);
    expect(r.vetted).toBeUndefined();
  });

  it('accepts exactly the maximum number of upstreams', () => {
    const r = checkJobSpecProxy({
      mode: 'upstream',
      upstreams: Array(MAX_PROXY_UPSTREAMS).fill('http://a.example:1'),
    });
    expect(r.ok).toBe(true);
  });

  it('never puts a URL in the refusals', () => {
    const r = checkJobSpecProxy({ mode: 'upstream', upstreams: ['http://secret:pw@a.example/x'] });
    expect(JSON.stringify(r)).not.toContain('secret');
  });
});

describe('isProxyUpstreamUrl', () => {
  it.each([
    'http://a.example',
    'http://a.example:3128',
    'https://user:pass@a.example:443/',
    'socks5://a.example:1080',
    'http://user-country-{country}-session-{session}:pw@a.example:8000',
    'http://10.0.0.1:3128',
  ])('accepts %s', (u) => expect(isProxyUpstreamUrl(u)).toBe(true));

  it.each<[string, unknown]>([
    ['non-string', 42],
    ['empty', ''],
    ['socks4', 'socks4://a.example:1080'],
    ['socks5h', 'socks5h://a.example:1080'],
    ['ftp', 'ftp://a.example'],
    ['no host', 'http://'],
    ['no scheme', 'a.example:8080'],
    ['path', 'http://a.example/path'],
    ['query', 'http://a.example/?x=1'],
    ['fragment', 'http://a.example#x'],
    ['whitespace', 'http://a.example :80'],
    ['newline', 'http://a.example\n'],
    ['too long', `http://${'a'.repeat(MAX_PROXY_URL_LENGTH)}.example`],
  ])('refuses %s', (_name, u) => expect(isProxyUpstreamUrl(u)).toBe(false));
});

describe('isProxyUpstreamUrl authority', () => {
  it.each<[string, string, boolean]>([
    ['port 0', 'http://a.example:0', false],
    ['port too high', 'http://a.example:65536', false],
    ['two @', 'http://u@x@a.example', false],
    ['encoded @ in the password', 'http://u:p%40w@a.example', true],
    ['bad host', 'http://-a.example', false],
    ['ipv6', 'http://[::1]:8080', true],
    ['upper-case scheme', 'HTTP://a.example', true],
  ])('%s', (_n, u, ok) => expect(isProxyUpstreamUrl(u)).toBe(ok));
});
