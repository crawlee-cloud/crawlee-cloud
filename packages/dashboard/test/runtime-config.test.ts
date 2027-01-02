// @vitest-environment jsdom
/**
 * The dashboard's API URL is a runtime setting (#165): the server resolves it
 * from its environment per request and writes it into the page; the browser
 * code reads it from there.
 */
import { runInThisContext } from 'node:vm';
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import {
  DEFAULT_API_URL,
  RUNTIME_CONFIG_GLOBAL,
  getApiUrl,
  getRuntimeConfig,
  resolveApiUrl,
  runtimeConfigScript,
  toWebSocketBase,
} from '@/lib/runtime-config';

const ORIGINAL = process.env.NEXT_PUBLIC_API_URL;

beforeEach(() => {
  delete process.env.NEXT_PUBLIC_API_URL;
});

afterEach(() => {
  delete (window as unknown as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL];
  if (ORIGINAL === undefined) delete process.env.NEXT_PUBLIC_API_URL;
  else process.env.NEXT_PUBLIC_API_URL = ORIGINAL;
});

describe('resolveApiUrl', () => {
  it('defaults to http://localhost:3000, as before', () => {
    expect(resolveApiUrl({})).toBe(DEFAULT_API_URL);
    expect(DEFAULT_API_URL).toBe('http://localhost:3000');
  });

  it('prefers CRAWLEE_CLOUD_API_URL over a runtime NEXT_PUBLIC_API_URL', () => {
    expect(
      resolveApiUrl({
        CRAWLEE_CLOUD_API_URL: 'https://api.example.com',
        NEXT_PUBLIC_API_URL: 'https://old.example.com',
      })
    ).toBe('https://api.example.com');
  });

  it('reads NEXT_PUBLIC_API_URL from the runtime environment (existing deploy configs)', () => {
    expect(resolveApiUrl({ NEXT_PUBLIC_API_URL: 'https://api.example.com' })).toBe(
      'https://api.example.com'
    );
  });

  it('falls back to the build-time NEXT_PUBLIC_API_URL', () => {
    process.env.NEXT_PUBLIC_API_URL = 'https://built-in.example.com';
    expect(resolveApiUrl({})).toBe('https://built-in.example.com');
  });

  it('skips empty and blank values, as compose ${VAR:-} passes them', () => {
    expect(resolveApiUrl({ CRAWLEE_CLOUD_API_URL: '', NEXT_PUBLIC_API_URL: '  ' })).toBe(
      DEFAULT_API_URL
    );
  });

  it('drops trailing slashes; "/" means the dashboard origin', () => {
    expect(resolveApiUrl({ CRAWLEE_CLOUD_API_URL: 'https://api.example.com//' })).toBe(
      'https://api.example.com'
    );
    expect(resolveApiUrl({ CRAWLEE_CLOUD_API_URL: '/' })).toBe('');
    expect(resolveApiUrl({ CRAWLEE_CLOUD_API_URL: '/api/' })).toBe('/api');
  });

  it('reads process.env at call time when no env is passed', () => {
    process.env.CRAWLEE_CLOUD_API_URL = 'https://late.example.com';
    try {
      expect(getRuntimeConfig()).toEqual({ apiUrl: 'https://late.example.com' });
    } finally {
      delete process.env.CRAWLEE_CLOUD_API_URL;
    }
  });
});

describe('runtimeConfigScript', () => {
  it('sets the global the browser reads', () => {
    const script = runtimeConfigScript({ apiUrl: 'https://api.example.com' });
    expect(script).toBe(`window.${RUNTIME_CONFIG_GLOBAL}={"apiUrl":"https://api.example.com"};`);
    runInThisContext(script);
    expect(getApiUrl()).toBe('https://api.example.com');
  });

  it('cannot close the script element or break out of the JSON', () => {
    const hostile = 'https://x/</script><script>alert(1)</script>\u2028\u2029';
    const script = runtimeConfigScript({ apiUrl: hostile });
    expect(script).not.toContain('<');
    expect(script).not.toMatch(/[\u2028\u2029]/);
    runInThisContext(script);
    expect(getApiUrl()).toBe(hostile);
  });
});

describe('getApiUrl in the browser', () => {
  it('uses the value written into the page, even when it is same-origin ""', () => {
    (window as unknown as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL] = { apiUrl: '' };
    process.env.NEXT_PUBLIC_API_URL = 'https://built-in.example.com';
    expect(getApiUrl()).toBe('');
  });

  it('ignores the runtime-only variable names (they exist on the server only)', () => {
    process.env.CRAWLEE_CLOUD_API_URL = 'https://server-only.example.com';
    try {
      expect(getApiUrl()).toBe(DEFAULT_API_URL);
    } finally {
      delete process.env.CRAWLEE_CLOUD_API_URL;
    }
  });

  it('falls back to the build-time value when the page has no runtime config', () => {
    process.env.NEXT_PUBLIC_API_URL = 'https://built-in.example.com';
    expect(getApiUrl()).toBe('https://built-in.example.com');
  });
});

describe('toWebSocketBase', () => {
  it('maps http to ws and https to wss', () => {
    expect(toWebSocketBase('http://localhost:3000')).toBe('ws://localhost:3000');
    expect(toWebSocketBase('https://api.example.com')).toBe('wss://api.example.com');
  });

  it('resolves a same-origin API URL against the page', () => {
    expect(toWebSocketBase('', 'https://crawlee.example.com/runs/abc')).toBe(
      'wss://crawlee.example.com'
    );
    expect(toWebSocketBase('/api', 'http://localhost:3001/runs')).toBe('ws://localhost:3001/api');
  });
});
