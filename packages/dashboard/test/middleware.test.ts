/**
 * The middleware must not treat /register as a public route: there is no
 * register page (admin is created from ADMIN_EMAIL/ADMIN_PASSWORD), so an
 * unauthenticated visit should be sent to /login like any other private page.
 */
import { afterEach, describe, it, expect, vi } from 'vitest';
import { NextRequest } from 'next/server';
import { middleware } from '@/middleware';

describe('middleware public routes', () => {
  it('redirects an unauthenticated /register visit to /login', () => {
    const req = new NextRequest('http://localhost:3001/register');
    const res = middleware(req);
    expect(res.status).toBe(307);
    expect(res.headers.get('location')).toContain('/login');
  });
});

describe('middleware behind a path-stripping proxy', () => {
  const ORIGINAL = process.env.NEXT_PUBLIC_ROUTE_PREFIX;

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env.NEXT_PUBLIC_ROUTE_PREFIX;
    else process.env.NEXT_PUBLIC_ROUTE_PREFIX = ORIGINAL;
    vi.resetModules();
  });

  it('redirects an unauthenticated visit to the prefixed login page', async () => {
    process.env.NEXT_PUBLIC_ROUTE_PREFIX = '/dashboard';
    vi.resetModules();
    const { middleware: prefixed } = await import('@/middleware');
    // The proxy has already stripped /dashboard from the path.
    const res = prefixed(new NextRequest('https://example.com/runs'));
    expect(res.status).toBe(307);
    const location = new URL(res.headers.get('location') ?? '');
    expect(location.pathname).toBe('/dashboard/login');
    expect(location.searchParams.get('redirect')).toBe('/runs');
  });
});
