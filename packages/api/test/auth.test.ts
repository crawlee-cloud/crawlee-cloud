/**
 * Auth Routes Tests
 */

import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';
import Fastify from 'fastify';
import { authRoutes } from '../src/routes/auth.js';
import { config, parseOidcEnv } from '../src/config.js';
import { verifyPassword } from '../src/auth/index.js';

const mockRedeem = vi.fn();
const mockStart = vi.fn();
vi.mock('../src/auth/oidc.js', () => ({
  FLOW_TTL_SECS: 600,
  startOidcLogin: (...args: unknown[]) => mockStart(...args),
  finishOidcLogin: vi.fn(),
  createHandoffCode: vi.fn(),
  redeemHandoffCode: (...args: unknown[]) => mockRedeem(...args),
}));

const mockPoolQuery = vi.fn();
vi.mock('../src/db/index.js', () => ({
  pool: {
    query: (...args: unknown[]) => mockPoolQuery(...args),
  },
}));

vi.mock('../src/auth/index.js', () => ({
  hashPassword: vi.fn().mockResolvedValue('hashed_password'),
  verifyPassword: vi.fn().mockResolvedValue(true),
  createToken: vi.fn().mockReturnValue('mock_jwt_token'),
  generateApiKey: vi.fn().mockReturnValue('apify_api_key_1234567890'),
  hashApiKey: vi.fn().mockResolvedValue('hashed_api_key'),
  sha256ApiKey: vi.fn().mockReturnValue('f'.repeat(64)),
}));

vi.mock('../src/auth/middleware.js', () => ({
  authenticate: async (request: { user?: { id: string; email: string; role: string } }) => {
    request.user = { id: 'user-1', email: 'test@example.com', role: 'user' };
  },
}));

describe('Auth Routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await authRoutes(app);
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  beforeEach(() => {
    mockPoolQuery.mockReset();
  });

  // NOTE: Registration endpoint is intentionally disabled in auth.ts
  // Admin users are created from env vars on startup (see setup.ts)
  // These tests are skipped until user invitation feature is implemented
  describe.skip('POST /v2/auth/register (disabled)', () => {
    it('should register new user', async () => {
      mockPoolQuery
        .mockResolvedValueOnce({ rows: [] }) // no existing user
        .mockResolvedValueOnce({ rows: [] }); // insert user

      const response = await app.inject({
        method: 'POST',
        url: '/v2/auth/register',
        payload: {
          email: 'new@example.com',
          password: 'password123',
          name: 'New User',
        },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.data.user.email).toBe('new@example.com');
      expect(body.data.token).toBe('mock_jwt_token');
    });

    it('should reject existing email', async () => {
      mockPoolQuery.mockResolvedValueOnce({
        rows: [{ id: 'existing-user' }],
      });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/auth/register',
        payload: {
          email: 'existing@example.com',
          password: 'password123',
        },
      });

      expect(response.statusCode).toBe(400);
    });
  });

  describe('POST /v2/auth/login', () => {
    it('should login user', async () => {
      mockPoolQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user-1',
            email: 'test@example.com',
            username: 'test',
            password_hash: 'hashed',
            name: 'Test User',
            role: 'user',
          },
        ],
      });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/auth/login',
        payload: {
          email: 'test@example.com',
          password: 'password123',
        },
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body);
      expect(body.data.token).toBe('mock_jwt_token');
      // Same user shape as /v2/auth/me and /v2/users/me.
      expect(body.data.user).toEqual({
        id: 'user-1',
        email: 'test@example.com',
        username: 'test',
        name: 'Test User',
      });
    });

    it('should reject invalid credentials', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/auth/login',
        payload: {
          email: 'nonexistent@example.com',
          password: 'wrongpassword',
        },
      });

      expect(response.statusCode).toBe(401);
    });
  });

  describe('GET /v2/auth/me', () => {
    it('should get current user', async () => {
      mockPoolQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'user-1',
            email: 'test@example.com',
            username: 'test',
            name: 'Test User',
            role: 'user',
            created_at: new Date(),
          },
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/auth/me',
      });

      expect(response.statusCode).toBe(200);
      expect(mockPoolQuery.mock.calls.at(-1)?.[0]).toContain('username');
      expect(response.json().data.username).toBe('test');
    });
  });

  describe('POST /v2/auth/api-keys', () => {
    it('should create api key', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'POST',
        url: '/v2/auth/api-keys',
        payload: { name: 'My API Key' },
      });

      expect(response.statusCode).toBe(201);
      const body = JSON.parse(response.body);
      expect(body.data.key).toBeDefined();
    });
  });

  describe('GET /v2/auth/api-keys', () => {
    it('should list api keys with camelCase field names', async () => {
      // Lock the snake → camel conversion. Without it the dashboard's
      // `apiKeys.filter(k => k.isActive)` evaluates to [] for every row
      // (PG returns is_active, the consumer reads isActive → undefined →
      // filtered out), hiding every key the user created.
      const created = new Date('2026-05-02T10:00:00Z');
      const lastUsed = new Date('2026-05-02T10:30:00Z');
      mockPoolQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'key-1',
            name: 'Key 1',
            key_preview: 'cp_abc...',
            created_at: created,
            last_used_at: lastUsed,
            is_active: true,
          },
          {
            id: 'key-2',
            name: 'Key 2',
            key_preview: 'cp_def...',
            created_at: created,
            last_used_at: null,
            is_active: false,
          },
        ],
      });

      const response = await app.inject({
        method: 'GET',
        url: '/v2/auth/api-keys',
      });

      expect(response.statusCode).toBe(200);
      const body = JSON.parse(response.body) as {
        data: Array<{
          id: string;
          name: string;
          keyPreview: string;
          createdAt: string;
          lastUsedAt: string | null;
          isActive: boolean;
        }>;
      };
      expect(body.data).toHaveLength(2);
      expect(body.data[0]).toEqual({
        id: 'key-1',
        name: 'Key 1',
        keyPreview: 'cp_abc...',
        createdAt: created.toISOString(),
        lastUsedAt: lastUsed.toISOString(),
        isActive: true,
      });
      expect(body.data[1].lastUsedAt).toBeNull();
      expect(body.data[1].isActive).toBe(false);
      // Make sure no snake_case keys leaked through
      expect(body.data[0]).not.toHaveProperty('is_active');
      expect(body.data[0]).not.toHaveProperty('key_preview');
    });
  });

  describe('DELETE /v2/auth/api-keys/:keyId', () => {
    it('should revoke api key', async () => {
      mockPoolQuery.mockResolvedValueOnce({
        rows: [{ id: 'key-1' }],
      });

      const response = await app.inject({
        method: 'DELETE',
        url: '/v2/auth/api-keys/key-1',
      });

      expect(response.statusCode).toBe(200);
    });

    it('should return 404 for non-existent key', async () => {
      mockPoolQuery.mockResolvedValueOnce({ rows: [] });

      const response = await app.inject({
        method: 'DELETE',
        url: '/v2/auth/api-keys/non-existent',
      });

      expect(response.statusCode).toBe(404);
    });
  });
  describe('sign-in methods (AUTH_PASSWORD_LOGIN, OIDC)', () => {
    const oidc = parseOidcEnv({
      OIDC_ISSUER_URL: 'https://idm.example.com/oauth2/openid/crawlee',
      OIDC_CLIENT_ID: 'crawlee',
      OIDC_REDIRECT_URL: 'https://example.com/api/v2/auth/oidc/callback',
      OIDC_DISPLAY_NAME: 'Kanidm',
    });

    afterEach(() => {
      config.passwordLogin = true;
      config.oidc = undefined;
      config.dashboardUrl = undefined;
      mockRedeem.mockReset();
      mockStart.mockReset();
    });

    it('GET /v2/auth/config reports password login only by default', async () => {
      const res = await app.inject({ method: 'GET', url: '/v2/auth/config' });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ data: { passwordLogin: true, oidc: { enabled: false } } });
    });

    it('GET /v2/auth/config gives the browser-facing SSO login URL', async () => {
      config.oidc = oidc;
      config.passwordLogin = false;
      const res = await app.inject({ method: 'GET', url: '/v2/auth/config' });
      expect(res.json()).toEqual({
        data: {
          passwordLogin: false,
          oidc: {
            enabled: true,
            displayName: 'Kanidm',
            loginUrl: 'https://example.com/api/v2/auth/oidc/login',
          },
        },
      });
    });

    it('POST /v2/auth/login answers 403 when password login is disabled', async () => {
      config.passwordLogin = false;
      const res = await app.inject({
        method: 'POST',
        url: '/v2/auth/login',
        payload: { email: 'test@example.com', password: 'password123' },
      });
      expect(res.statusCode).toBe(403);
      expect(res.json().error.message).toMatch(/Password login is disabled/);
      expect(mockPoolQuery).not.toHaveBeenCalled();
    });

    it('POST /v2/auth/login refuses a user without a password (created by SSO)', async () => {
      vi.mocked(verifyPassword).mockClear();
      mockPoolQuery.mockResolvedValueOnce({
        rows: [
          {
            id: 'u',
            email: 'sso@example.com',
            username: 'sso',
            password_hash: null,
            name: null,
            role: 'user',
          },
        ],
      });
      const res = await app.inject({
        method: 'POST',
        url: '/v2/auth/login',
        payload: { email: 'sso@example.com', password: 'anything' },
      });
      expect(res.statusCode).toBe(401);
      expect(verifyPassword).not.toHaveBeenCalled();
    });

    it('the OIDC routes are 404 while OIDC is not configured', async () => {
      for (const [method, url] of [
        ['GET', '/v2/auth/oidc/login'],
        ['GET', '/v2/auth/oidc/callback?code=x&state=y'],
        ['POST', '/v2/auth/oidc/exchange'],
      ] as const) {
        const res = await app.inject({
          method,
          url,
          payload: method === 'POST' ? { code: 'x' } : undefined,
        });
        expect(res.statusCode, url).toBe(404);
      }
    });

    it('GET /v2/auth/oidc/login sets the state cookie on the proxied path and redirects', async () => {
      config.oidc = oidc;
      mockStart.mockResolvedValueOnce({
        url: 'https://idm.example.com/ui/oauth2?x=1',
        state: 'st4te',
      });
      const res = await app.inject({ method: 'GET', url: '/v2/auth/oidc/login' });
      expect(res.statusCode).toBe(302);
      expect(res.headers.location).toBe('https://idm.example.com/ui/oauth2?x=1');
      expect(res.headers['set-cookie']).toBe(
        'crawlee_oidc_state=st4te; Path=/api/v2/auth/oidc; Max-Age=600; HttpOnly; SameSite=Lax; Secure'
      );
    });

    it('GET /v2/auth/oidc/callback refuses a state that is not bound to the browser', async () => {
      config.oidc = oidc;
      config.dashboardUrl = 'https://dash.example.com';
      for (const cookie of [undefined, 'crawlee_oidc_state=other', 'unrelated=st4te']) {
        const res = await app.inject({
          method: 'GET',
          url: '/v2/auth/oidc/callback?code=c&state=st4te',
          headers: cookie ? { cookie } : {},
        });
        expect(res.statusCode).toBe(302);
        expect(res.headers.location).toBe('https://dash.example.com/login/sso#error=invalid_state');
      }
    });

    it('POST /v2/auth/oidc/exchange returns the login response for a valid code, 401 otherwise', async () => {
      config.oidc = oidc;
      mockRedeem.mockResolvedValueOnce('user-1').mockResolvedValueOnce(null);
      mockPoolQuery.mockResolvedValueOnce({
        rows: [{ id: 'user-1', email: 'a@example.com', username: 'a', name: null, role: 'admin' }],
      });
      const ok = await app.inject({
        method: 'POST',
        url: '/v2/auth/oidc/exchange',
        payload: { code: 'abc' },
      });
      expect(ok.statusCode).toBe(200);
      expect(ok.json()).toEqual({
        data: {
          user: { id: 'user-1', email: 'a@example.com', username: 'a', name: null },
          token: 'mock_jwt_token',
        },
      });
      expect(mockRedeem).toHaveBeenCalledWith('abc');
      const bad = await app.inject({
        method: 'POST',
        url: '/v2/auth/oidc/exchange',
        payload: { code: 'abc' },
      });
      expect(bad.statusCode).toBe(401);
    });
  });
});
