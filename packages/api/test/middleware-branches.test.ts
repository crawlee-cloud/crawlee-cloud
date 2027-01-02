/**
 * Auth middleware branch tests: the JWT path (role and email read from the
 * user's current row), authenticate's API-key paths (cache hit,
 * sha256 index hit, legacy bcrypt sweep + fingerprint backfill),
 * optionalAuth's never-fail contract, and requireAdmin's gate.
 */

import { describe, it, expect, beforeEach, vi } from 'vitest';
import type { FastifyRequest, FastifyReply } from 'fastify';

const mockPoolQuery = vi.fn();
vi.mock('../src/db/index.js', () => ({
  pool: { query: (...args: unknown[]) => mockPoolQuery(...args) },
}));

const authFns = vi.hoisted(() => ({
  extractToken: vi.fn(),
  verifyToken: vi.fn(),
  verifyApiKey: vi.fn(),
  sha256ApiKey: vi.fn(),
}));
vi.mock('../src/auth/index.js', () => authFns);

const cacheFns = vi.hoisted(() => ({
  getCachedApiKey: vi.fn(),
  cacheApiKey: vi.fn(),
  shouldTouchLastUsed: vi.fn(),
}));
vi.mock('../src/auth/api-key-cache.js', () => cacheFns);

import { authenticate, optionalAuth, requireAdmin } from '../src/auth/middleware.js';

function fakeRequest(overrides: Record<string, unknown> = {}) {
  return {
    headers: { authorization: 'Bearer some-token' },
    query: {},
    log: { error: vi.fn() },
    ...overrides,
  } as unknown as FastifyRequest;
}

/** The users row the JWT path reads: `SELECT email, role FROM users WHERE id = $1`. */
function userRowIs(row: { email: string; role: string } | null) {
  mockPoolQuery.mockResolvedValueOnce({ rows: row ? [row] : [] });
}

function fakeReply() {
  const reply = {
    sent: false,
    statusCode: 0,
    payload: undefined as unknown,
    status(code: number) {
      this.statusCode = code;
      return this;
    },
    send(payload: unknown) {
      this.sent = true;
      this.payload = payload;
      return this;
    },
  };
  return reply as unknown as FastifyReply & {
    statusCode: number;
    payload: { error?: { message: string } };
    sent: boolean;
  };
}

beforeEach(() => {
  vi.clearAllMocks();
  authFns.extractToken.mockImplementation((header?: string) =>
    header?.startsWith('Bearer ') ? header.slice(7) : null
  );
  authFns.verifyToken.mockReturnValue(null);
  authFns.sha256ApiKey.mockReturnValue('sha-of-key');
  cacheFns.getCachedApiKey.mockReturnValue(null);
  cacheFns.shouldTouchLastUsed.mockReturnValue(false);
});

describe('authenticate', () => {
  it('rejects requests with no token anywhere', async () => {
    const request = fakeRequest({ headers: {} });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.statusCode).toBe(401);
    expect(reply.payload.error?.message).toBe('Authentication required');
  });

  it('accepts a ?token= query fallback (dashboard download links)', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: 'a@b.c', role: 'user' });
    userRowIs({ email: 'a@b.c', role: 'user' });
    const request = fakeRequest({ headers: {}, query: { token: 'jwt-from-url' } });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.sent).toBe(false);
    expect(request.user).toEqual({ id: 'u1', email: 'a@b.c', role: 'user' });
    expect(authFns.verifyToken).toHaveBeenCalledWith('jwt-from-url');
  });

  it("authenticates a valid JWT with the role the user's row has now", async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: 'a@b.c', role: 'admin' });
    userRowIs({ email: 'a@b.c', role: 'admin' });
    const request = fakeRequest();
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.sent).toBe(false);
    expect(request.user).toEqual({ id: 'u1', email: 'a@b.c', role: 'admin' });
    expect(mockPoolQuery).toHaveBeenCalledTimes(1);
    expect(mockPoolQuery).toHaveBeenCalledWith('SELECT email, role FROM users WHERE id = $1', [
      'u1',
    ]);
  });

  it('demotes an admin JWT whose user is no longer an admin (no wait for expiry)', async () => {
    // Issued while the user was an admin; the row has since been demoted
    // (SSO sign-in outside OIDC_ADMIN_GROUP, or an operator's UPDATE).
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: 'old@b.c', role: 'admin' });
    userRowIs({ email: 'new@b.c', role: 'user' });
    const request = fakeRequest();

    await authenticate(request, fakeReply());

    expect(request.user).toEqual({ id: 'u1', email: 'new@b.c', role: 'user' });
  });

  it('promotes a user JWT whose user has since been made an admin', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: 'a@b.c', role: 'user' });
    userRowIs({ email: 'a@b.c', role: 'admin' });
    const request = fakeRequest();

    await authenticate(request, fakeReply());

    expect(request.user?.role).toBe('admin');
  });

  it('treats an unknown role value as a plain user', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: 'a@b.c', role: 'admin' });
    userRowIs({ email: 'a@b.c', role: 'superuser' });
    const request = fakeRequest();

    await authenticate(request, fakeReply());

    expect(request.user?.role).toBe('user');
  });

  it('rejects a valid JWT whose user has been deleted', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'gone', email: 'a@b.c', role: 'admin' });
    userRowIs(null);
    const request = fakeRequest();
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.statusCode).toBe(401);
    expect(reply.payload.error?.message).toBe('Invalid token');
    expect(request.user).toBeUndefined();
  });

  it('serves a cached API key without any DB read, skipping last_used bookkeeping', async () => {
    cacheFns.getCachedApiKey.mockReturnValue({ id: 'key-1', user_id: 'u2' });
    const request = fakeRequest({ headers: { authorization: 'Bearer cp_secret' } });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(request.user).toEqual({ id: 'u2', email: '', role: 'user' });
    expect(mockPoolQuery).not.toHaveBeenCalled();
  });

  it('stamps last_used_at on the cached path once the TTL window elapses', async () => {
    cacheFns.getCachedApiKey.mockReturnValue({ id: 'key-1', user_id: 'u2' });
    cacheFns.shouldTouchLastUsed.mockReturnValue(true);
    mockPoolQuery.mockResolvedValue({ rows: [] });
    const request = fakeRequest({ headers: { authorization: 'Bearer cp_secret' } });

    await authenticate(request, fakeReply());

    const [sql, params] = mockPoolQuery.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('SET last_used_at = NOW()');
    expect(params).toEqual(['key-1']);
  });

  it('resolves a fresh key via the sha256 index and caches it', async () => {
    mockPoolQuery
      .mockResolvedValueOnce({ rows: [{ id: 'key-9', user_id: 'u9' }] }) // sha lookup
      .mockResolvedValueOnce({ rows: [] }); // last_used stamp
    const request = fakeRequest({ headers: { authorization: 'Bearer cp_fresh' } });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(request.user?.id).toBe('u9');
    const [shaSql, shaParams] = mockPoolQuery.mock.calls[0] as [string, unknown[]];
    expect(shaSql).toContain('key_sha256 = $1');
    expect(shaParams).toEqual(['sha-of-key']);
    expect(cacheFns.cacheApiKey).toHaveBeenCalledWith('cp_fresh', 'key-9', 'u9');
    // Fresh verification always stamps last_used_at.
    expect(mockPoolQuery.mock.calls[1]?.[0]).toContain('last_used_at');
  });

  it('falls back to the legacy bcrypt sweep and backfills the fingerprint', async () => {
    mockPoolQuery
      .mockResolvedValueOnce({ rows: [] }) // sha miss
      .mockResolvedValueOnce({
        rows: [
          { id: 'other', key_hash: 'hash-a', user_id: 'ux' },
          { id: 'legacy-1', key_hash: 'hash-b', user_id: 'u3' },
        ],
      }) // legacy rows
      .mockResolvedValueOnce({ rows: [] }) // backfill UPDATE
      .mockResolvedValueOnce({ rows: [] }); // last_used stamp
    authFns.verifyApiKey.mockImplementation((_key: string, hash: string) =>
      Promise.resolve(hash === 'hash-b')
    );
    const request = fakeRequest({ headers: { authorization: 'Bearer cp_legacy' } });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(request.user?.id).toBe('u3');
    const backfill = mockPoolQuery.mock.calls[2] as [string, unknown[]];
    expect(backfill[0]).toContain('SET key_sha256 = $1');
    expect(backfill[1]).toEqual(['sha-of-key', 'legacy-1']);
    expect(cacheFns.cacheApiKey).toHaveBeenCalledWith('cp_legacy', 'legacy-1', 'u3');
  });

  it('rejects an unknown cp_ key after both lookup paths miss', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [] }).mockResolvedValueOnce({ rows: [] });
    authFns.verifyApiKey.mockResolvedValue(false);
    const request = fakeRequest({ headers: { authorization: 'Bearer cp_bogus' } });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.statusCode).toBe(401);
    expect(reply.payload.error?.message).toBe('Invalid token');
  });

  it('rejects a non-JWT non-cp token', async () => {
    const request = fakeRequest({ headers: { authorization: 'Bearer garbage' } });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.statusCode).toBe(401);
    expect(mockPoolQuery).not.toHaveBeenCalled();
  });

  it('does not fail the request when the last_used_at write fails', async () => {
    cacheFns.getCachedApiKey.mockReturnValue({ id: 'key-1', user_id: 'u2' });
    cacheFns.shouldTouchLastUsed.mockReturnValue(true);
    mockPoolQuery.mockRejectedValueOnce(new Error('db hiccup'));
    const request = fakeRequest({ headers: { authorization: 'Bearer cp_secret' } });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.sent).toBe(false);
    expect(request.user?.id).toBe('u2');
  });
});

describe('optionalAuth', () => {
  it('passes through silently with no token', async () => {
    const request = fakeRequest({ headers: {} });
    const reply = fakeReply();

    await optionalAuth(request, reply);

    expect(request.user).toBeUndefined();
    expect(reply.sent).toBe(false);
  });

  it('attaches the user for a valid JWT', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: '', role: 'admin' });
    userRowIs({ email: 'a@b.c', role: 'user' });

    const request = fakeRequest();
    await optionalAuth(request, fakeReply());

    expect(request.user).toEqual({ id: 'u1', email: 'a@b.c', role: 'user' });
  });

  it('keeps the id but drops the claimed role for a JWT whose user has been deleted', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'gone', email: 'a@b.c', role: 'admin' });
    userRowIs(null);
    const request = fakeRequest();
    const reply = fakeReply();

    await optionalAuth(request, reply);

    // GET /v2/users/me then answers 404 record-not-found, not anonymous.
    expect(request.user).toEqual({ id: 'gone', email: '', role: 'user' });
    expect(reply.sent).toBe(false);
  });

  it('attaches the user for a valid API key', async () => {
    cacheFns.getCachedApiKey.mockReturnValue({ id: 'key-1', user_id: 'u2' });
    const request = fakeRequest({ headers: { authorization: 'Bearer cp_secret' } });

    await optionalAuth(request, fakeReply());

    expect(request.user?.id).toBe('u2');
  });

  it('never errors on an invalid token', async () => {
    const request = fakeRequest({ headers: { authorization: 'Bearer nonsense' } });
    const reply = fakeReply();

    await optionalAuth(request, reply);

    expect(request.user).toBeUndefined();
    expect(reply.sent).toBe(false);
  });
});

describe('requireAdmin', () => {
  it('propagates the 401 from authenticate and stops there', async () => {
    const request = fakeRequest({ headers: {} });
    const reply = fakeReply();

    await requireAdmin(request, reply);

    expect(reply.statusCode).toBe(401);
    expect(reply.payload.error?.message).toBe('Authentication required');
  });

  it('rejects an authenticated non-admin with 403', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: '', role: 'user' });
    userRowIs({ email: 'a@b.c', role: 'user' });
    const request = fakeRequest();
    const reply = fakeReply();

    await requireAdmin(request, reply);

    expect(reply.statusCode).toBe(403);
    expect(reply.payload.error?.message).toBe('Admin access required');
  });

  it('refuses a JWT still claiming admin once the user has been demoted', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: '', role: 'admin' });
    userRowIs({ email: 'a@b.c', role: 'user' });
    const reply = fakeReply();

    await requireAdmin(fakeRequest(), reply);

    expect(reply.statusCode).toBe(403);
    expect(reply.payload.error?.message).toBe('Admin access required');
  });

  it('lets an admin through', async () => {
    authFns.verifyToken.mockReturnValue({ userId: 'u1', email: '', role: 'admin' });
    userRowIs({ email: 'a@b.c', role: 'admin' });
    const request = fakeRequest();
    const reply = fakeReply();

    await requireAdmin(request, reply);

    expect(reply.sent).toBe(false);
  });
});

describe('run-scoped tokens (cpr_)', () => {
  const runTokenRequest = (method: string, url: string, params: Record<string, string> = {}) =>
    fakeRequest({
      method,
      params,
      routeOptions: { url },
      headers: { authorization: 'Bearer cpr_abc' },
    });

  it('authenticates a valid token as the run owner with the user role', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [{ user_id: 'owner-1', run_id: 'run-1', status: 'RUNNING' }],
    });
    const request = runTokenRequest('GET', '/v2/datasets/:datasetId', { datasetId: 'd1' });
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.sent).toBe(false);
    expect(request.user).toEqual({ id: 'owner-1', email: '', role: 'user', runId: 'run-1' });
    // Never goes through JWT or API-key verification.
    expect(authFns.verifyToken).not.toHaveBeenCalled();
    expect(cacheFns.getCachedApiKey).not.toHaveBeenCalled();
    // Only RUNNING runs and unexpired rows are accepted.
    const [sql] = mockPoolQuery.mock.calls[0] as [string];
    expect(sql).toMatch(/r\.status = 'RUNNING'/);
    expect(sql).toMatch(/expires_at > NOW\(\)/);
  });

  it('rejects an unknown, expired or finished-run token with 401', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [] });
    const request = runTokenRequest('GET', '/v2/datasets');
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.statusCode).toBe(401);
    expect(request.user).toBeUndefined();
  });

  it('refuses routes outside the run-token scope with 403', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [{ user_id: 'owner-1', run_id: 'run-1', status: 'RUNNING' }],
    });
    const request = runTokenRequest('POST', '/v2/auth/api-keys');
    const reply = fakeReply();

    await authenticate(request, reply);

    expect(reply.statusCode).toBe(403);
    expect(request.user).toBeUndefined();
  });

  it('is refused by requireAdmin even when the owner is an admin', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [{ user_id: 'admin-1', run_id: 'run-1' }] });
    const request = runTokenRequest('GET', '/v2/datasets');
    const reply = fakeReply();

    await requireAdmin(request, reply);

    expect(reply.statusCode).toBe(403);
  });

  it('optionalAuth: sets the owner for an in-scope route', async () => {
    mockPoolQuery.mockResolvedValueOnce({
      rows: [{ user_id: 'owner-1', run_id: 'run-1', status: 'RUNNING' }],
    });
    const request = runTokenRequest('GET', '/v2/users/me');
    await optionalAuth(request, fakeReply());
    expect(request.user).toEqual({ id: 'owner-1', email: '', role: 'user', runId: 'run-1' });
  });

  it('optionalAuth: stays anonymous for an invalid or out-of-scope token', async () => {
    mockPoolQuery.mockResolvedValueOnce({ rows: [] });
    const invalid = runTokenRequest('GET', '/v2/users/me');
    await optionalAuth(invalid, fakeReply());
    expect(invalid.user).toBeUndefined();

    mockPoolQuery.mockResolvedValueOnce({
      rows: [{ user_id: 'owner-1', run_id: 'run-1', status: 'RUNNING' }],
    });
    const outOfScope = runTokenRequest('GET', '/v2/schedules');
    await optionalAuth(outOfScope, fakeReply());
    expect(outOfScope.user).toBeUndefined();
  });
});
