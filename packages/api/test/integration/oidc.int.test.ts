/**
 * OIDC single sign-on against a real OpenID Provider (oidc-idp.ts): the
 * whole browser flow through the API's login and callback routes, with
 * PKCE, state, nonce and ID token signature validation done for real.
 */
import { describe, it, expect, beforeAll, afterAll, afterEach } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { createTestApp, runMigrations, cleanDatabase, ensureS3Bucket } from './setup.js';
import { startTestIdp } from './oidc-idp.js';
import type { TestIdp } from './oidc-idp.js';
import type * as ConfigModule from '../../src/config.js';
import type * as DbModule from '../../src/db/index.js';

const CLIENT_ID = 'crawlee-cloud';
const CLIENT_SECRET = 'oidc-test-client-secret';
const REDIRECT_URL = 'http://api.test/v2/auth/oidc/callback';
const DASHBOARD_URL = 'http://dash.test';
const ADMIN_GROUP = 'crawlee_admins@idm.example.com';

type Config = (typeof ConfigModule)['config'];

describe('OIDC single sign-on (integration)', () => {
  let app: FastifyInstance;
  let config: Config;
  let parseOidcEnv: (typeof ConfigModule)['parseOidcEnv'];
  let resetOidcClient: () => void;
  let pool: (typeof DbModule)['pool'];
  // Kanidm-like: confidential client, ES256, PKCE required, email and
  // groups only from UserInfo (oidc-provider's conformant default).
  let idp: TestIdp;
  // Public client, RS256, claims in the ID token.
  let rsIdp: TestIdp;

  function useProvider(p: TestIdp, env: Record<string, string> = {}) {
    config.oidc = parseOidcEnv({
      OIDC_ISSUER_URL: p.issuer,
      OIDC_CLIENT_ID: CLIENT_ID,
      ...(p === idp ? { OIDC_CLIENT_SECRET: CLIENT_SECRET } : {}),
      OIDC_REDIRECT_URL: REDIRECT_URL,
      OIDC_SCOPES: 'openid email profile groups',
      OIDC_ADMIN_GROUP: ADMIN_GROUP,
      ...env,
    });
    resetOidcClient();
  }

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
    ({ config, parseOidcEnv } = await import('../../src/config.js'));
    ({ resetOidcClient } = await import('../../src/auth/oidc.js'));
    ({ pool } = await import('../../src/db/index.js'));
    idp = await startTestIdp({
      clientId: CLIENT_ID,
      clientSecret: CLIENT_SECRET,
      redirectUri: REDIRECT_URL,
      alg: 'ES256',
    });
    rsIdp = await startTestIdp({
      clientId: CLIENT_ID,
      redirectUri: REDIRECT_URL,
      alg: 'RS256',
      conformIdTokenClaims: false,
    });
    config.dashboardUrl = DASHBOARD_URL;
    useProvider(idp);
  });

  afterEach(async () => {
    await cleanDatabase();
    config.passwordLogin = true;
    config.adminEmail = undefined;
    useProvider(idp);
  });

  afterAll(async () => {
    config.oidc = undefined;
    await idp?.close();
    await rsIdp?.close();
    await app?.close();
  });

  /** What the browser does: API login → provider → API callback. Returns the callback's redirect. */
  async function browserSignIn(opts: { sendStateCookie?: boolean } = {}) {
    const login = await app.inject({ method: 'GET', url: '/v2/auth/oidc/login' });
    expect(login.statusCode).toBe(302);
    const setCookie = String(login.headers['set-cookie']);
    expect(setCookie).toMatch(
      /^crawlee_oidc_state=[^;]+; Path=\/v2\/auth\/oidc; Max-Age=600; HttpOnly; SameSite=Lax$/
    );
    const stateCookie = setCookie.split(';')[0];
    const authUrl = new URL(String(login.headers.location));
    expect(authUrl.searchParams.get('code_challenge_method')).toBe('S256');
    expect(authUrl.searchParams.get('code_challenge')).toBeTruthy();
    expect(authUrl.searchParams.get('nonce')).toBeTruthy();
    expect(authUrl.searchParams.get('state')).toBe(stateCookie.split('=')[1]);

    // The provider's pages, with a cookie jar, until it redirects back.
    const jar = new Map<string, string>();
    let url = authUrl.href;
    let callback: URL | undefined;
    for (let hop = 0; hop < 10 && !callback; hop++) {
      const res = await fetch(url, {
        redirect: 'manual',
        headers: { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') },
      });
      for (const c of res.headers.getSetCookie()) {
        const [pair] = c.split(';');
        const eq = pair.indexOf('=');
        jar.set(pair.slice(0, eq), pair.slice(eq + 1));
      }
      const location = res.headers.get('location');
      if (!location) throw new Error(`provider answered ${res.status}: ${await res.text()}`);
      const next = new URL(location, url);
      if (next.href.startsWith(REDIRECT_URL)) callback = next;
      else url = next.href;
    }
    if (!callback) throw new Error('provider never redirected back');

    const res = await app.inject({
      method: 'GET',
      url: callback.pathname + callback.search,
      headers: opts.sendStateCookie === false ? {} : { cookie: stateCookie },
    });
    expect(res.statusCode).toBe(302);
    expect(String(res.headers['set-cookie'])).toContain(
      'crawlee_oidc_state=; Path=/v2/auth/oidc; Max-Age=0'
    );
    expect(res.headers['cache-control']).toBe('no-store');
    const location = String(res.headers.location);
    expect(location.startsWith(`${DASHBOARD_URL}/login/sso#`)).toBe(true);
    const fragment = new URLSearchParams(location.slice(location.indexOf('#') + 1));
    return { fragment, callbackPath: callback.pathname + callback.search, stateCookie };
  }

  async function exchange(code: string) {
    return app.inject({ method: 'POST', url: '/v2/auth/oidc/exchange', payload: { code } });
  }

  async function signInToken(): Promise<{ token: string; user: Record<string, unknown> }> {
    const { fragment } = await browserSignIn();
    expect(fragment.get('error')).toBeNull();
    const res = await exchange(fragment.get('code'));
    expect(res.statusCode).toBe(200);
    return res.json().data;
  }

  async function me(token: string) {
    const res = await app.inject({
      method: 'GET',
      url: '/v2/auth/me',
      headers: { authorization: `Bearer ${token}` },
    });
    expect(res.statusCode).toBe(200);
    return res.json().data as { id: string; email: string; role: string; username: string };
  }

  it('reports the sign-in methods', async () => {
    const res = await app.inject({ method: 'GET', url: '/v2/auth/config' });
    expect(res.json()).toEqual({
      data: {
        passwordLogin: true,
        oidc: {
          enabled: true,
          displayName: 'SSO',
          loginUrl: 'http://api.test/v2/auth/oidc/login',
        },
      },
    });
  });

  it('signs a new user in with PKCE (ES256, confidential client, claims from UserInfo)', async () => {
    idp.accounts.set('kanidm-uuid-1', {
      sub: 'kanidm-uuid-1',
      email: 'Alice@Example.com',
      email_verified: true,
      name: 'Alice',
      groups: ['crawlee_users@idm.example.com'],
    });
    idp.signInAs('kanidm-uuid-1');
    const before = idp.pkceMethods.length;

    const { token, user } = await signInToken();
    expect(idp.pkceMethods.slice(before)).toEqual(['S256']);
    expect(user).toMatchObject({ email: 'Alice@Example.com', username: 'alice', name: 'Alice' });

    const profile = await me(token);
    expect(profile).toMatchObject({ email: 'Alice@Example.com', role: 'user' });
    const row = await pool.query(
      'SELECT password_hash, oidc_issuer, oidc_subject FROM users WHERE id = $1',
      [profile.id]
    );
    expect(row.rows[0]).toEqual({
      password_hash: null,
      oidc_issuer: idp.issuer,
      oidc_subject: 'kanidm-uuid-1',
    });

    // Same identity again: same user, no duplicate.
    const again = await signInToken();
    expect((await me(again.token)).id).toBe(profile.id);

    // An SSO-created user has no password.
    const pw = await app.inject({
      method: 'POST',
      url: '/v2/auth/login',
      payload: { email: 'Alice@Example.com', password: '' },
    });
    expect(pw.statusCode).toBe(401);
  });

  it('maps the admin group to admin on every sign-in, and demotes when it is removed', async () => {
    idp.accounts.set('ops-1', {
      sub: 'ops-1',
      email: 'ops@example.com',
      email_verified: true,
      groups: [ADMIN_GROUP, 'other'],
    });
    idp.signInAs('ops-1');
    const first = await signInToken();
    expect((await me(first.token)).role).toBe('admin');
    const adminOnly = await app.inject({
      method: 'GET',
      url: '/v2/system/retention/status',
      headers: { authorization: `Bearer ${first.token}` },
    });
    expect(adminOnly.statusCode).toBe(200);

    idp.accounts.set('ops-1', { ...idp.accounts.get('ops-1'), groups: ['other'] });
    const second = await signInToken();
    expect((await me(second.token)).role).toBe('user');

    // The JWT issued while ops-1 was an admin still claims role=admin and
    // has days left, but the middleware reads the role from the user's row:
    // the demotion applies to it on its very next request.
    const oldTokenAfterDemotion = await app.inject({
      method: 'GET',
      url: '/v2/system/retention/status',
      headers: { authorization: `Bearer ${first.token}` },
    });
    expect(oldTokenAfterDemotion.statusCode).toBe(403);
  });

  it("applies a role change made in the database to a password user's existing JWT", async () => {
    const { pool } = await import('../../src/db/index.js');
    const { hashPassword } = await import('../../src/auth/index.js');
    await pool.query(
      `INSERT INTO users (id, email, username, password_hash, role)
       VALUES ('pwadmin00000000000001', 'pw-admin@example.com', 'pwadmin', $1, 'admin')`,
      [await hashPassword('correct horse battery')]
    );
    const login = await app.inject({
      method: 'POST',
      url: '/v2/auth/login',
      payload: { email: 'pw-admin@example.com', password: 'correct horse battery' },
    });
    expect(login.statusCode).toBe(200);
    const token = (JSON.parse(login.body) as { data: { token: string } }).data.token;
    const adminOnly = () =>
      app.inject({
        method: 'GET',
        url: '/v2/system/retention/status',
        headers: { authorization: `Bearer ${token}` },
      });
    expect((await adminOnly()).statusCode).toBe(200);

    await pool.query(`UPDATE users SET role = 'user' WHERE id = 'pwadmin00000000000001'`);
    expect((await adminOnly()).statusCode).toBe(403);

    // Deleting the user ends the session too.
    await pool.query(`DELETE FROM users WHERE id = 'pwadmin00000000000001'`);
    expect((await adminOnly()).statusCode).toBe(401);
  });

  it('never demotes the ADMIN_EMAIL bootstrap admin', async () => {
    const { hashPassword } = await import('../../src/auth/index.js');
    await pool.query(
      `INSERT INTO users (id, email, username, password_hash, role)
       VALUES ('bootstrapadmin0000001', 'root@example.com', 'root', $1, 'admin')`,
      [await hashPassword('rootpassword')]
    );
    config.adminEmail = 'root@example.com';
    idp.accounts.set('root-sub', {
      sub: 'root-sub',
      email: 'root@example.com',
      email_verified: true,
    });
    idp.signInAs('root-sub');
    const { token } = await signInToken();
    expect(await me(token)).toMatchObject({ id: 'bootstrapadmin0000001', role: 'admin' });
  });

  it('links an existing password user only when the email is verified', async () => {
    const { hashPassword } = await import('../../src/auth/index.js');
    await pool.query(
      `INSERT INTO users (id, email, username, password_hash, role)
       VALUES ('passworduser000000001', 'bob@example.com', 'bob', $1, 'user')`,
      [await hashPassword('bobpassword')]
    );
    idp.accounts.set('bob-sub', {
      sub: 'bob-sub',
      email: 'BOB@example.com',
      email_verified: false,
    });
    idp.signInAs('bob-sub');
    const unverified = await browserSignIn();
    expect(unverified.fragment.get('error')).toBe('email_not_verified');
    expect(unverified.fragment.get('code')).toBeNull();

    idp.accounts.set('bob-sub', { sub: 'bob-sub', email: 'BOB@example.com', email_verified: true });
    const { token } = await signInToken();
    expect((await me(token)).id).toBe('passworduser000000001');

    // The password still works for the linked user.
    const pw = await app.inject({
      method: 'POST',
      url: '/v2/auth/login',
      payload: { email: 'bob@example.com', password: 'bobpassword' },
    });
    expect(pw.statusCode).toBe(200);

    // A second identity with the same email cannot take the account.
    idp.accounts.set('mallory', { sub: 'mallory', email: 'bob@example.com', email_verified: true });
    idp.signInAs('mallory');
    expect((await browserSignIn()).fragment.get('error')).toBe('account_conflict');
  });

  it('refuses users outside OIDC_USER_GROUP, and a provider that sends no email', async () => {
    useProvider(idp, { OIDC_USER_GROUP: 'crawlee_users@idm.example.com' });
    idp.accounts.set('outsider', { sub: 'outsider', email: 'out@example.com', groups: ['x'] });
    idp.signInAs('outsider');
    expect((await browserSignIn()).fragment.get('error')).toBe('not_allowed');

    // Admins pass without being in the user group.
    idp.accounts.set('boss', { sub: 'boss', email: 'boss@example.com', groups: [ADMIN_GROUP] });
    idp.signInAs('boss');
    expect((await me((await signInToken()).token)).role).toBe('admin');

    useProvider(idp);
    idp.accounts.set('noemail', { sub: 'noemail' });
    idp.signInAs('noemail');
    expect((await browserSignIn()).fragment.get('error')).toBe('email_missing');
    const count = await pool.query('SELECT count(*)::int AS n FROM users');
    expect(count.rows[0].n).toBe(1);
  });

  it('rejects a callback without the browser-bound state, a replayed callback, and a reused code', async () => {
    idp.accounts.set('carol', { sub: 'carol', email: 'carol@example.com' });
    idp.signInAs('carol');
    expect((await browserSignIn({ sendStateCookie: false })).fragment.get('error')).toBe(
      'invalid_state'
    );

    const ok = await browserSignIn();
    const replay = await app.inject({
      method: 'GET',
      url: ok.callbackPath,
      headers: { cookie: ok.stateCookie },
    });
    expect(String(replay.headers.location)).toBe(`${DASHBOARD_URL}/login/sso#error=expired`);

    const code = ok.fragment.get('code');
    expect((await exchange(code)).statusCode).toBe(200);
    expect((await exchange(code)).statusCode).toBe(401);
    expect((await exchange('not-a-code')).statusCode).toBe(401);
  });

  it('refuses an ID token signed with an algorithm outside OIDC_ID_TOKEN_ALGS', async () => {
    useProvider(idp, { OIDC_ID_TOKEN_ALGS: 'RS256' });
    idp.accounts.set('dave', { sub: 'dave', email: 'dave@example.com' });
    idp.signInAs('dave');
    expect((await browserSignIn()).fragment.get('error')).toBe('token_invalid');
  });

  it('refuses an ID token whose signature does not verify against the provider JWKS', async () => {
    idp.setWrongJwks(true);
    try {
      idp.accounts.set('frank', { sub: 'frank', email: 'frank@example.com' });
      idp.signInAs('frank');
      expect((await browserSignIn()).fragment.get('error')).toBe('token_invalid');
      const count = await pool.query('SELECT count(*)::int AS n FROM users');
      expect(count.rows[0].n).toBe(0);
    } finally {
      idp.setWrongJwks(false);
    }
  });

  it('signs in with a public client and an RS256 provider (claims in the ID token)', async () => {
    useProvider(rsIdp);
    rsIdp.accounts.set('kc-1', {
      sub: 'kc-1',
      email: 'erin@example.com',
      email_verified: true,
      groups: [ADMIN_GROUP],
    });
    rsIdp.signInAs('kc-1');
    const before = rsIdp.pkceMethods.length;
    const { token } = await signInToken();
    expect(rsIdp.pkceMethods.slice(before)).toEqual(['S256']);
    expect(await me(token)).toMatchObject({ email: 'erin@example.com', role: 'admin' });
  });

  it('answers password login with 403 when AUTH_PASSWORD_LOGIN=false', async () => {
    config.passwordLogin = false;
    const res = await app.inject({
      method: 'POST',
      url: '/v2/auth/login',
      payload: { email: 'anyone@example.com', password: 'whatever' },
    });
    expect(res.statusCode).toBe(403);
    const cfg = await app.inject({ method: 'GET', url: '/v2/auth/config' });
    expect(cfg.json().data.passwordLogin).toBe(false);
  });

  it('sends the browser back with provider_unavailable when discovery fails', async () => {
    useProvider(idp, { OIDC_ISSUER_URL: 'http://127.0.0.1:1' });
    const res = await app.inject({ method: 'GET', url: '/v2/auth/oidc/login' });
    expect(res.statusCode).toBe(302);
    expect(res.headers.location).toBe(`${DASHBOARD_URL}/login/sso#error=provider_unavailable`);
  });
});
