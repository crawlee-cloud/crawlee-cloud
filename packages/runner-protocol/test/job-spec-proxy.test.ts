/** The optional `proxy` field of a job spec: strict shape, codes only. */
import { describe, expect, it } from 'vitest';
import {
  checkJobSpecProxy,
  isProxyUpstreamUrl,
  MAX_PROXY_UPSTREAMS,
  MAX_PROXY_URL_LENGTH,
  PROXY_GATEWAY_CAPABILITY,
  PROXY_GATEWAY_APIFY_CAPABILITY,
  isApifyProxyPassword,
  validateMessage,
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
      'socks5://u:p@[2606:4700::1]:1080',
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
    'http://203.0.114.7:3128',
    'socks5://u%2B1:p@proxy.example.com',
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
    ['public ipv6', 'http://[2606:4700::1]:8080', true],
    ['upper-case scheme', 'HTTP://a.example', true],
  ])('%s', (_n, u, ok) => expect(isProxyUpstreamUrl(u)).toBe(ok));
});

describe('isProxyUpstreamUrl parser differential', () => {
  it.each<[string, string]>([
    ['backslash before @', 'http://a.example\\@10.0.0.1'],
    ['backslash as path', 'http://a.example\\x'],
    ['backslash in socks5', 'socks5://u:p@a.example\\'],
    ['@ hidden in path', 'http://a.example/@b.example'],
    ['encoded path', 'http://a.example/%2e%2e'],
    ['empty query', 'http://a.example?'],
    ['empty fragment', 'http://a.example#'],
    ['tab', 'http://a.example\t'],
  ])('refuses %s', (_n, u) => expect(isProxyUpstreamUrl(u)).toBe(false));
});

describe('isProxyUpstreamUrl upstream hosts', () => {
  it.each<[string, string]>([
    ['loopback', 'http://127.0.0.1:3128'],
    ['loopback short form', 'socks5://127.1:1080'],
    ['loopback as a number (socks5 is not normalized)', 'socks5://2130706433:1080'],
    ['loopback in hex', 'socks5://0x7f.0.0.1:1080'],
    ['private 10/8', 'http://10.0.0.1:3128'],
    ['private 172.16/12', 'http://172.20.1.1'],
    ['private 192.168/16', 'https://192.168.1.10'],
    ['link-local metadata', 'http://169.254.169.254'],
    ['unspecified', 'http://0.0.0.0:8080'],
    ['ipv6 loopback', 'http://[::1]:8080'],
    ['ipv6 unspecified', 'http://[::]:8080'],
    ['ipv6 ula', 'http://[fd00::1]'],
    ['ipv6 link-local', 'http://[fe80::1]'],
    ['ipv4-mapped private', 'http://[::ffff:10.0.0.1]'],
    ['localhost', 'http://localhost:3128'],
    ['localhost subdomain', 'http://proxy.localhost:3128'],
    ['unqualified name', 'http://squid:3128'],
    ['docker host alias', 'http://host-docker-internal:3128'],
    ['numeric last label', 'socks5://proxy.123'],
    ['NAT64 of a public address', 'http://[64:ff9b::808:808]:3128'],
    ['NAT64 of a private address', 'http://[64:ff9b::a00:1]:3128'],
    ['6to4 of a public address', 'http://[2002:808:808::1]:3128'],
    ['6to4 of a private address', 'http://[2002:a00:1::1]:3128'],
  ])('refuses %s', (_n, u) => expect(isProxyUpstreamUrl(u)).toBe(false));
});

describe('isProxyUpstreamUrl userinfo line breaks and invisible characters', () => {
  it.each<[string, string]>([
    ['NEL in the user', 'http://u%C2%85x:p@proxy.example:8080'],
    ['NEL in the password', 'http://u:p%C2%85@proxy.example:8080'],
    ['U+2028 in the user', 'http://u%E2%80%A8x:p@proxy.example:8080'],
    ['U+2029 in the password', 'http://u:p%E2%80%A9@proxy.example:8080'],
    ['BOM in the user', 'http://%EF%BB%BFu:p@proxy.example:8080'],
    ['BOM in the password', 'http://u:%EF%BB%BFp@proxy.example:8080'],
    ['another non-ASCII letter', 'http://u%C3%A9:p@proxy.example:8080'],
  ])('refuses %s', (_n, u) => expect(isProxyUpstreamUrl(u)).toBe(false));

  it('still accepts escaped printable ASCII', () =>
    expect(isProxyUpstreamUrl('http://u%2Dx:p%21q@proxy.example:8080')).toBe(true));
});

describe('isProxyUpstreamUrl userinfo', () => {
  it.each<[string, string, boolean]>([
    ['placeholders', 'http://user-{session}-{country}:pw@a.example', true],
    ['encoded plus', 'http://u:p%2Bq@a.example', true],
    ['CRLF in the password', 'http://u:p%0d%0aX-Evil:1@a.example', false],
    ['LF in the user', 'http://u%0a:p@a.example', false],
    ['space', 'http://u%20x:p@a.example', false],
    ['NUL', 'http://u:p%00@a.example', false],
    ['DEL', 'http://u:p%7f@a.example', false],
    ['colon in the user', 'http://u%3Ax:p@a.example', false],
    ['bad escape', 'http://u:p%zz@a.example', false],
    ['broken utf-8', 'http://u:p%ff@a.example', false],
    ['stray brace', 'http://u-{other}:p@a.example', false],
    ['encoded brace', 'http://u-%7Bsession%7D:p@a.example', true],
    ['lone brace', 'http://u{:p@a.example', false],
    ['quote', 'http://u":p@a.example', false],
    ['semicolon', 'http://u;x:p@a.example', false],
  ])('%s', (_n, u, ok) => expect(isProxyUpstreamUrl(u)).toBe(ok));
});

describe('runner.hello capabilities', () => {
  const hello = {
    type: 'runner.hello',
    runnerId: 'r',
    connectionId: 'c',
    instanceId: 'i',
    capacity: { slots: 1, memoryMb: 1024 },
    labels: [],
    leases: [],
  };
  it('is optional, and takes an object of booleans', () => {
    expect(validateMessage(hello)).toBeNull();
    expect(validateMessage({ ...hello, capabilities: { proxyGateway: true } })).toBeNull();
    expect(validateMessage({ ...hello, capabilities: { proxyGateway: false } })).toBeNull();
    expect(validateMessage({ ...hello, capabilities: {} })).toBeNull();
    // a capability this version does not know is passed over, for newer runners
    expect(validateMessage({ ...hello, capabilities: { later: true } })).toBeNull();
  });
  it.each([null, 'proxyGateway', ['proxyGateway'], { proxyGateway: 'true' }, { proxyGateway: 1 }])(
    'refuses capabilities %j',
    (capabilities) => {
      expect(validateMessage({ ...hello, capabilities })).toMatch(/capabilities/);
    }
  );
  it('names the proxy gateway capability', () => {
    expect(PROXY_GATEWAY_CAPABILITY).toBe('proxyGateway');
  });
});

describe('checkJobSpecProxy: apify mode', () => {
  const pw = 'apify_api_Abc123-XYZ.~!#$%';
  it('accepts a password and fills in the default host and port', () => {
    expect(checkJobSpecProxy({ mode: 'apify', apifyPassword: pw })).toEqual({
      ok: true,
      refusals: [],
      vetted: { mode: 'apify', apifyPassword: pw, hostname: 'proxy.apify.com', port: 8000 },
    });
    const r = checkJobSpecProxy({
      mode: 'apify',
      apifyPassword: pw,
      hostname: 'proxy.apify.com',
      port: 8000,
    });
    expect(r.ok).toBe(true);
  });

  it.each<[string, unknown]>([
    ['missing', undefined],
    ['empty', ''],
    ['not a string', 12],
    ['a colon', 'ab:cd'],
    ['an at sign', 'ab@cd'],
    ['a space', 'ab cd'],
    ['a newline', 'ab\ncd'],
    ['a tab', 'ab\tcd'],
    ['non-ASCII', 'abé'],
    ['too long', 'a'.repeat(201)],
  ])('refuses a password that is %s', (_n, apifyPassword) => {
    const r = checkJobSpecProxy({ mode: 'apify', apifyPassword });
    expect(r.ok).toBe(false);
    expect(r.refusals).toContain('proxy_apify_password');
    expect(JSON.stringify(r)).not.toContain('ab');
  });

  it('accepts the longest password (200)', () => {
    expect(isApifyProxyPassword('a'.repeat(200))).toBe(true);
  });

  it.each<[string, Record<string, unknown>]>([
    ['another host', { hostname: 'proxy.example.com' }],
    ['a loopback host', { hostname: '127.0.0.1' }],
    ['another port', { port: 8001 }],
    ['a string port', { port: '8000' }],
  ])('refuses %s without an override', (_n, extra) => {
    const r = checkJobSpecProxy({ mode: 'apify', apifyPassword: pw, ...extra });
    expect(r.refusals).toEqual(['proxy_apify_host']);
  });

  it('accepts the override host and port, and vetted names the override even when the spec is silent', () => {
    const apifyUpstream = { hostname: '127.0.0.1', port: 9999 };
    const named = checkJobSpecProxy(
      { mode: 'apify', apifyPassword: pw, hostname: '127.0.0.1', port: 9999 },
      { apifyUpstream }
    );
    expect(named.vetted).toMatchObject({ hostname: '127.0.0.1', port: 9999 });
    const silent = checkJobSpecProxy({ mode: 'apify', apifyPassword: pw }, { apifyUpstream });
    expect(silent.vetted).toMatchObject({ hostname: '127.0.0.1', port: 9999 });
    const other = checkJobSpecProxy(
      { mode: 'apify', apifyPassword: pw, hostname: 'evil.example' },
      { apifyUpstream }
    );
    expect(other.refusals).toEqual(['proxy_apify_host']);
  });

  it('refuses an explicit null hostname or port (a malformed spec, not an absent field)', () => {
    for (const extra of [{ hostname: null }, { port: null }]) {
      const r = checkJobSpecProxy({ mode: 'apify', apifyPassword: pw, ...extra });
      expect(r.ok).toBe(false);
      expect(r.refusals).toEqual(['proxy_apify_host']);
    }
  });

  it('refuses unknown fields, upstreams, and apify fields in other modes', () => {
    expect(checkJobSpecProxy({ mode: 'apify', apifyPassword: pw, extra: 1 }).refusals).toContain(
      'unknown_field'
    );
    expect(
      checkJobSpecProxy({ mode: 'apify', apifyPassword: pw, upstreams: ['http://a.example'] })
        .refusals
    ).toContain('unknown_field');
    expect(checkJobSpecProxy({ mode: 'direct', apifyPassword: pw }).refusals).toContain(
      'unknown_field'
    );
    expect(
      checkJobSpecProxy({ mode: 'upstream', upstreams: ['http://a.example'], hostname: 'x' })
        .refusals
    ).toContain('unknown_field');
  });

  it('never echoes the password in a refusal', () => {
    const r = checkJobSpecProxy({ mode: 'apify', apifyPassword: 'sec:ret', hostname: 'x.example' });
    expect(JSON.stringify(r)).not.toContain('sec');
  });

  it('has a capability for it, checked as a boolean in hello', () => {
    expect(PROXY_GATEWAY_APIFY_CAPABILITY).toBe('apifyProxy');
    const hello = {
      type: 'runner.hello',
      runnerId: 'r',
      connectionId: 'c',
      instanceId: 'i',
      capacity: { slots: 1, memoryMb: 1024 },
      labels: [],
      leases: [],
    };
    expect(
      validateMessage({ ...hello, capabilities: { proxyGateway: true, apifyProxy: true } })
    ).toBeNull();
    expect(validateMessage({ ...hello, capabilities: { apifyProxy: 'yes' } })).toMatch(
      /capabilities/
    );
  });
});
