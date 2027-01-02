/**
 * The middleware must not treat /register as a public route: there is no
 * register page (admin is created from ADMIN_EMAIL/ADMIN_PASSWORD), so an
 * unauthenticated visit should be sent to /login like any other private page.
 */
import { describe, it, expect } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';

describe('middleware public routes', () => {
  it('redirects an unauthenticated /register visit to /login', () => {
    const req = new NextRequest('http://localhost:3001/register');
    const res = middleware(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });

  it('lets the SSO callback page through without a token', () => {
    const res = middleware(new NextRequest('http://localhost:3001/login/sso'));
    expect(res.headers.get('location')).toBeNull();
  });
});
