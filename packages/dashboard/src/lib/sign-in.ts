/**
 * Sign-in helpers shared by the login page (password) and the SSO page
 * (/login/sso, where the API's OIDC callback sends the browser).
 *
 * SSO hand-off: the API redirects to `/login/sso#code=<one-time code>` (or
 * `#error=<reason>`). The result is in the fragment, which the browser never
 * sends to a server or in a Referer; the page exchanges the code with a POST
 * to `/v2/auth/oidc/exchange` for the same token and user the password login
 * returns. The code is single-use and expires after 60 seconds.
 */

const API_URL = process.env.NEXT_PUBLIC_API_URL || 'http://localhost:3000';

export interface SignInUser {
  id: string;
  email: string;
  username?: string;
  name?: string | null;
}

export interface AuthConfig {
  passwordLogin: boolean;
  oidc: { enabled: false } | { enabled: true; displayName: string; loginUrl: string };
}

/** Password login only: what the dashboard offers when the API can't be asked. */
export const DEFAULT_AUTH_CONFIG: AuthConfig = { passwordLogin: true, oidc: { enabled: false } };

/** Which sign-in methods to show (`GET /v2/auth/config`); the default on any failure. */
export async function fetchAuthConfig(): Promise<AuthConfig> {
  try {
    const res = await fetch(`${API_URL}/v2/auth/config`);
    if (!res.ok) return DEFAULT_AUTH_CONFIG;
    const body = (await res.json()) as { data?: Partial<AuthConfig> };
    const data = body.data;
    if (!data || typeof data.passwordLogin !== 'boolean') return DEFAULT_AUTH_CONFIG;
    const oidc = data.oidc;
    const sso =
      oidc?.enabled === true &&
      typeof oidc.loginUrl === 'string' &&
      /^https?:\/\//.test(oidc.loginUrl) &&
      typeof oidc.displayName === 'string'
        ? ({ enabled: true, displayName: oidc.displayName, loginUrl: oidc.loginUrl } as const)
        : ({ enabled: false } as const);
    // Never leave the page without a way to sign in.
    return { passwordLogin: data.passwordLogin || !sso.enabled, oidc: sso };
  } catch {
    return DEFAULT_AUTH_CONFIG;
  }
}

export type SsoResult = { code: string } | { error: string };

/** Read the API's SSO redirect fragment (`#code=…` or `#error=…`). */
export function parseSsoFragment(hash: string): SsoResult | null {
  const params = new URLSearchParams(hash.startsWith('#') ? hash.slice(1) : hash);
  const error = params.get('error');
  if (error) return { error };
  const code = params.get('code');
  if (code) return { code };
  return null;
}

const SSO_ERRORS: Record<string, string> = {
  invalid_state:
    'The sign-in could not be matched to this browser. Start again from this page (and keep cookies enabled for the API).',
  expired: 'The sign-in took too long or was already used. Please try again.',
  provider_error: 'The identity provider refused the sign-in.',
  provider_unavailable: 'The identity provider could not be reached. Try again later.',
  token_invalid: 'The identity provider’s response could not be verified.',
  email_missing:
    'The identity provider did not share an email address. Ask an administrator to grant the email scope.',
  email_not_verified:
    'An account with this email already exists, and the identity provider has not verified the email.',
  account_conflict: 'This email belongs to an account linked to another identity.',
  not_allowed: 'Your account is not allowed to use this console.',
  code_invalid: 'The sign-in code is invalid or has expired. Please try again.',
};

/** A message for an SSO error code (unknown codes get a generic one). */
export function ssoErrorMessage(code: string): string {
  return SSO_ERRORS[code] ?? 'Single sign-on failed. Please try again.';
}

/** Exchange the one-time SSO code for a session. Throws with a user-facing message. */
export async function exchangeSsoCode(code: string): Promise<{ token: string; user: SignInUser }> {
  const res = await fetch(`${API_URL}/v2/auth/oidc/exchange`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  if (!res.ok) throw new Error(ssoErrorMessage('code_invalid'));
  const body = (await res.json()) as { data: { token: string; user: SignInUser } };
  return body.data;
}

/**
 * Keep the session: localStorage for the API client, and a cookie for the
 * middleware's redirect check (SameSite=Lax, Secure on https; HttpOnly is
 * not settable from JS).
 */
export function storeSession(token: string, user: SignInUser): void {
  localStorage.setItem('token', token);
  localStorage.setItem('user', JSON.stringify(user));
  const secure = window.location.protocol === 'https:' ? '; Secure' : '';
  document.cookie = `token=${token}; path=/; max-age=${7 * 24 * 60 * 60}; SameSite=Lax${secure}`;
}
