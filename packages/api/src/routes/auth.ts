/**
 * Authentication routes.
 *
 * GET /v2/auth/config - Which sign-in methods the dashboard should offer (public)
 * POST /v2/auth/login - Login and get token (403 when AUTH_PASSWORD_LOGIN=false)
 * GET /v2/auth/oidc/login - Start an SSO sign-in (redirects to the provider)
 * GET /v2/auth/oidc/callback - Finish it (redirects to the dashboard with a one-time code)
 * POST /v2/auth/oidc/exchange - Exchange the one-time code for a token
 * POST /v2/auth/api-keys - Create API key
 * GET /v2/auth/api-keys - List API keys
 * DELETE /v2/auth/api-keys/:id - Revoke API key
 * GET /v2/auth/me - Get current user info
 */

import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { timingSafeEqual } from 'node:crypto';
import { z } from 'zod';
import { nanoid } from 'nanoid';
import { pool } from '../db/index.js';
import { config } from '../config.js';
import type { OidcConfig } from '../config.js';
import {
  verifyPassword,
  createToken,
  generateApiKey,
  hashApiKey,
  sha256ApiKey,
} from '../auth/index.js';
import { authenticate } from '../auth/middleware.js';
import { invalidateApiKey } from '../auth/api-key-cache.js';
import {
  FLOW_TTL_SECS,
  createHandoffCode,
  finishOidcLogin,
  redeemHandoffCode,
  startOidcLogin,
} from '../auth/oidc.js';
import { OidcLoginError, identityFromClaims, isSignInAllowed } from '../auth/oidc-claims.js';
import { findOrCreateSsoUser } from '../auth/oidc-users.js';

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string(),
});

const apiKeySchema = z.object({
  name: z.string(),
});

const exchangeSchema = z.object({
  code: z.string().min(1).max(128),
});

/**
 * Binds a started SSO sign-in to the browser that started it: the callback
 * must carry the same state in its query and in this cookie. HttpOnly;
 * SameSite=Lax is sent on the provider's top-level redirect back.
 */
export const OIDC_STATE_COOKIE = 'crawlee_oidc_state';

/** The browser-facing login URL: OIDC_REDIRECT_URL with `/callback` replaced by `/login`. */
export function oidcLoginUrl(cfg: OidcConfig): string {
  return cfg.redirectUrl.replace(/\/callback$/, '/login');
}

function stateCookie(cfg: OidcConfig, value: string, maxAge: number): string {
  const url = new URL(cfg.redirectUrl);
  // Scoped to the OIDC routes as the browser sees them (a proxy may add a
  // path prefix in front of /v2).
  const path = url.pathname.slice(0, -'/callback'.length);
  const secure = url.protocol === 'https:' ? '; Secure' : '';
  return `${OIDC_STATE_COOKIE}=${value}; Path=${path}; Max-Age=${maxAge}; HttpOnly; SameSite=Lax${secure}`;
}

function readCookie(request: FastifyRequest, name: string): string | undefined {
  const header = request.headers.cookie;
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) return part.slice(eq + 1).trim();
  }
  return undefined;
}

function sameString(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && timingSafeEqual(ab, bb);
}

/**
 * Back to the dashboard's SSO page. The result goes in the fragment, which
 * the browser never sends to a server or in a Referer.
 */
function redirectToDashboard(reply: FastifyReply, fragment: string) {
  return reply
    .header('Cache-Control', 'no-store')
    .header('Referrer-Policy', 'no-referrer')
    .redirect(`${config.dashboardUrl ?? ''}/login/sso#${fragment}`, 302);
}

export async function authRoutes(app: FastifyInstance) {
  // Registration is disabled - admin user is created from env vars on startup
  // Users can be invited by admin (future feature)

  /**
   * Login and get JWT token.
   */
  app.post('/v2/auth/login', async (request, reply) => {
    if (!config.passwordLogin) {
      return reply.status(403).send({
        error: { message: 'Password login is disabled; sign in with SSO' },
      });
    }
    const body = loginSchema.parse(request.body);

    const result = await pool.query<{
      id: string;
      email: string;
      username: string;
      password_hash: string | null;
      name: string | null;
      role: string;
    }>('SELECT id, email, username, password_hash, name, role FROM users WHERE email = $1', [
      body.email,
    ]);

    const user = result.rows[0];
    // A user created by SSO has no password.
    if (!user || user.password_hash === null) {
      return reply.status(401).send({ error: { message: 'Invalid credentials' } });
    }

    const isValid = await verifyPassword(body.password, user.password_hash);

    if (!isValid) {
      return reply.status(401).send({ error: { message: 'Invalid credentials' } });
    }

    const token = createToken({
      userId: user.id,
      email: user.email,
      role: user.role as 'admin' | 'user',
    });

    return reply.send({
      data: {
        user: { id: user.id, email: user.email, username: user.username, name: user.name },
        token,
      },
    });
  });

  /**
   * Public: which sign-in methods the dashboard should show.
   */
  app.get('/v2/auth/config', async (_request, reply) => {
    const oidc = config.oidc;
    return reply.send({
      data: {
        passwordLogin: config.passwordLogin,
        oidc: oidc
          ? { enabled: true, displayName: oidc.displayName, loginUrl: oidcLoginUrl(oidc) }
          : { enabled: false },
      },
    });
  });

  /**
   * Start an SSO sign-in: remember state, nonce and PKCE verifier, bind the
   * state to this browser, and send it to the provider.
   */
  app.get('/v2/auth/oidc/login', async (request, reply) => {
    const oidc = config.oidc;
    if (!oidc) return reply.status(404).send({ error: { message: 'SSO is not configured' } });
    try {
      const { url, state } = await startOidcLogin(oidc);
      return reply
        .header('Set-Cookie', stateCookie(oidc, state, FLOW_TTL_SECS))
        .header('Cache-Control', 'no-store')
        .redirect(url, 302);
    } catch (err) {
      const code = err instanceof OidcLoginError ? err.code : 'server_error';
      request.log.warn({ err, code }, 'OIDC sign-in could not start');
      return redirectToDashboard(reply, `error=${code}`);
    }
  });

  /**
   * The provider's redirect back. Always answers with a redirect to the
   * dashboard: a one-time code on success, a fixed error code otherwise.
   */
  app.get('/v2/auth/oidc/callback', async (request, reply) => {
    const oidc = config.oidc;
    if (!oidc) return reply.status(404).send({ error: { message: 'SSO is not configured' } });
    reply.header('Set-Cookie', stateCookie(oidc, '', 0));
    try {
      const query = request.query as Record<string, unknown>;
      const state = typeof query.state === 'string' ? query.state : '';
      const bound = readCookie(request, OIDC_STATE_COOKIE);
      if (!state || !bound || !sameString(state, bound)) {
        throw new OidcLoginError('invalid_state', 'State missing or not bound to this browser');
      }
      const rawUrl = request.raw.url ?? '';
      const search = rawUrl.includes('?') ? rawUrl.slice(rawUrl.indexOf('?')) : '';
      const claims = await finishOidcLogin(oidc, search, state);
      const identity = identityFromClaims(claims, oidc.groupsClaim);
      if (!isSignInAllowed(identity.groups, oidc.userGroup, oidc.adminGroup)) {
        throw new OidcLoginError('not_allowed', 'Not a member of OIDC_USER_GROUP');
      }
      const user = await findOrCreateSsoUser(identity, {
        adminGroup: oidc.adminGroup,
        adminEmail: config.adminEmail,
      });
      request.log.info({ userId: user.id, role: user.role }, 'OIDC sign-in');
      return redirectToDashboard(reply, `code=${await createHandoffCode(user.id)}`);
    } catch (err) {
      const code = err instanceof OidcLoginError ? err.code : 'server_error';
      request.log.warn({ err, code }, 'OIDC sign-in failed');
      return redirectToDashboard(reply, `error=${code}`);
    }
  });

  /**
   * Exchange the callback's one-time code for the same token and user the
   * password login returns.
   */
  app.post('/v2/auth/oidc/exchange', async (request, reply) => {
    if (!config.oidc) {
      return reply.status(404).send({ error: { message: 'SSO is not configured' } });
    }
    const body = exchangeSchema.parse(request.body);
    const userId = await redeemHandoffCode(body.code);
    const result = userId
      ? await pool.query<{
          id: string;
          email: string;
          username: string;
          name: string | null;
          role: string;
        }>('SELECT id, email, username, name, role FROM users WHERE id = $1', [userId])
      : { rows: [] };
    const user = result.rows[0];
    if (!user) {
      return reply.status(401).send({ error: { message: 'Invalid or expired sign-in code' } });
    }
    const token = createToken({
      userId: user.id,
      email: user.email,
      role: user.role as 'admin' | 'user',
    });
    return reply.send({
      data: {
        user: { id: user.id, email: user.email, username: user.username, name: user.name },
        token,
      },
    });
  });

  // Authenticated routes — wrapped in an encapsulated plugin so the
  // preHandler hook applies to all routes here and avoids per-route
  // `{ preHandler: authenticate }` (which trips no-misused-promises
  // because Fastify's route-option type expects a sync hook).
  await app.register(async (instance) => {
    instance.addHook('preHandler', authenticate);

    /**
     * Get current user info.
     */
    instance.get('/v2/auth/me', async (request, reply) => {
      const user = request.user;
      if (!user) return reply.status(401).send({ error: { message: 'Not authenticated' } });

      const result = await pool.query<{
        id: string;
        email: string;
        username: string;
        name: string | null;
        role: string;
        created_at: Date;
      }>('SELECT id, email, username, name, role, created_at FROM users WHERE id = $1', [user.id]);

      if (result.rows.length === 0) {
        return reply.status(404).send({ error: { message: 'User not found' } });
      }

      return reply.send({ data: result.rows[0] });
    });

    /**
     * Create a new API key.
     */
    instance.post('/v2/auth/api-keys', async (request, reply) => {
      const user = request.user;
      if (!user) return reply.status(401).send({ error: { message: 'Not authenticated' } });

      const body = apiKeySchema.parse(request.body);

      const keyId = nanoid();
      const rawKey = generateApiKey();
      const keyHash = await hashApiKey(rawKey);

      await pool.query(
        `INSERT INTO api_keys (id, user_id, name, key_hash, key_sha256, key_preview, created_at, is_active)
         VALUES ($1, $2, $3, $4, $5, $6, NOW(), true)`,
        [keyId, user.id, body.name, keyHash, sha256ApiKey(rawKey), rawKey.slice(0, 12) + '...']
      );

      // Return the raw key only once - it can't be retrieved again
      return reply.status(201).send({
        data: {
          id: keyId,
          name: body.name,
          key: rawKey,
          message: 'Save this key - it will not be shown again',
        },
      });
    });

    /**
     * List user's API keys.
     */
    instance.get('/v2/auth/api-keys', async (request, reply) => {
      const user = request.user;
      if (!user) return reply.status(401).send({ error: { message: 'Not authenticated' } });

      const result = await pool.query<{
        id: string;
        name: string;
        key_preview: string;
        created_at: Date;
        last_used_at: Date | null;
        is_active: boolean;
      }>(
        `SELECT id, name, key_preview, created_at, last_used_at, is_active
         FROM api_keys WHERE user_id = $1 ORDER BY created_at DESC`,
        [user.id]
      );

      // Convert PG snake_case columns to camelCase on the wire — the rest of
      // the API already does this (defaultDatasetId, etc.), and the dashboard's
      // ApiKey interface expects isActive/keyPreview/createdAt/lastUsedAt.
      // Returning raw rows here meant `apiKeys.filter(k => k.isActive)` was
      // always empty, hiding every active key.
      const data = result.rows.map((r) => ({
        id: r.id,
        name: r.name,
        keyPreview: r.key_preview,
        createdAt: r.created_at,
        lastUsedAt: r.last_used_at,
        isActive: r.is_active,
      }));

      return reply.send({ data });
    });

    /**
     * Revoke an API key.
     */
    instance.delete('/v2/auth/api-keys/:keyId', async (request, reply) => {
      const user = request.user;
      if (!user) return reply.status(401).send({ error: { message: 'Not authenticated' } });

      const { keyId } = request.params as { keyId: string };

      const result = await pool.query(
        'UPDATE api_keys SET is_active = false WHERE id = $1 AND user_id = $2 RETURNING id',
        [keyId, user.id]
      );

      if (result.rows.length === 0) {
        return reply.status(404).send({ error: { message: 'API key not found' } });
      }

      // Evict from this replica's auth cache immediately; other replicas
      // converge within API_KEY_CACHE_TTL_SECS (see api-key-cache.ts).
      invalidateApiKey(keyId);

      return reply.send({ data: { message: 'API key revoked' } });
    });
  });
}
