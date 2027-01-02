// @vitest-environment jsdom
/**
 * Sign-in helpers: which methods the login page offers (GET /v2/auth/config),
 * the SSO hand-off fragment, the one-time code exchange, and the stored session.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';

vi.hoisted(() => {
  process.env.NEXT_PUBLIC_API_URL = '';
});

import {
  DEFAULT_AUTH_CONFIG,
  exchangeSsoCode,
  fetchAuthConfig,
  parseSsoFragment,
  ssoErrorMessage,
  storeSession,
} from '@/lib/sign-in';

const fetchMock = vi.fn();

function jsonResponse(body: unknown, status = 200) {
  return { ok: status >= 200 && status < 300, status, json: () => Promise.resolve(body) };
}

beforeEach(() => {
  fetchMock.mockReset();
  vi.stubGlobal('fetch', fetchMock);
  localStorage.clear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('fetchAuthConfig', () => {
  it('reads the API answer', async () => {
    fetchMock.mockResolvedValueOnce(
      jsonResponse({
        data: {
          passwordLogin: false,
          oidc: {
            enabled: true,
            displayName: 'Kanidm',
            loginUrl: 'https://api.example.com/v2/auth/oidc/login',
          },
        },
      })
    );
    expect(await fetchAuthConfig()).toEqual({
      passwordLogin: false,
      oidc: {
        enabled: true,
        displayName: 'Kanidm',
        loginUrl: 'https://api.example.com/v2/auth/oidc/login',
      },
    });
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3000/v2/auth/config');
  });

  it('falls back to the password form when the API cannot tell (older API, outage, bad data)', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: {} }, 404));
    expect(await fetchAuthConfig()).toEqual(DEFAULT_AUTH_CONFIG);
    fetchMock.mockRejectedValueOnce(new TypeError('network'));
    expect(await fetchAuthConfig()).toEqual(DEFAULT_AUTH_CONFIG);
    fetchMock.mockResolvedValueOnce(jsonResponse({ data: {} }));
    expect(await fetchAuthConfig()).toEqual(DEFAULT_AUTH_CONFIG);
  });

  it('never hides the form without a usable SSO link', async () => {
    for (const oidc of [
      { enabled: false },
      { enabled: true, displayName: 'x', loginUrl: 'javascript:alert(1)' },
      { enabled: true, loginUrl: 'https://api.example.com/v2/auth/oidc/login' },
    ]) {
      fetchMock.mockResolvedValueOnce(jsonResponse({ data: { passwordLogin: false, oidc } }));
      expect(await fetchAuthConfig()).toEqual({ passwordLogin: true, oidc: { enabled: false } });
    }
  });
});

describe('parseSsoFragment / ssoErrorMessage', () => {
  it('reads a code or an error, with or without the #', () => {
    expect(parseSsoFragment('#code=abc_-123')).toEqual({ code: 'abc_-123' });
    expect(parseSsoFragment('code=abc')).toEqual({ code: 'abc' });
    expect(parseSsoFragment('#error=not_allowed')).toEqual({ error: 'not_allowed' });
    expect(parseSsoFragment('#error=expired&code=abc')).toEqual({ error: 'expired' });
    expect(parseSsoFragment('')).toBeNull();
    expect(parseSsoFragment('#code=')).toBeNull();
  });

  it('has a message for every error the API sends, and a generic one otherwise', () => {
    const generic = ssoErrorMessage('something-new');
    for (const code of [
      'invalid_state',
      'expired',
      'provider_error',
      'provider_unavailable',
      'token_invalid',
      'email_missing',
      'email_not_verified',
      'account_conflict',
      'not_allowed',
    ]) {
      expect(ssoErrorMessage(code), code).not.toBe(generic);
    }
    expect(ssoErrorMessage('server_error')).toBe(generic);
  });
});

describe('exchangeSsoCode / storeSession', () => {
  it('POSTs the code and returns the session', async () => {
    const data = { token: 'jwt', user: { id: 'u1', email: 'a@example.com' } };
    fetchMock.mockResolvedValueOnce(jsonResponse({ data }));
    expect(await exchangeSsoCode('abc')).toEqual(data);
    expect(fetchMock).toHaveBeenCalledWith('http://localhost:3000/v2/auth/oidc/exchange', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ code: 'abc' }),
    });
  });

  it('throws a readable message for a used or expired code', async () => {
    fetchMock.mockResolvedValueOnce(jsonResponse({ error: { message: 'x' } }, 401));
    await expect(exchangeSsoCode('abc')).rejects.toThrow(ssoErrorMessage('code_invalid'));
  });

  it('stores the session where the API client and the middleware read it', () => {
    storeSession('jwt-token', { id: 'u1', email: 'a@example.com' });
    expect(localStorage.getItem('token')).toBe('jwt-token');
    expect(JSON.parse(localStorage.getItem('user') ?? '')).toEqual({
      id: 'u1',
      email: 'a@example.com',
    });
    expect(document.cookie).toContain('token=jwt-token');
  });
});
