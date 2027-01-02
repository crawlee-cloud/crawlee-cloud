import { NextResponse } from 'next/server';
import type { NextRequest } from 'next/server';
import { prefixPath } from '@/lib/path-prefix';

// Routes that don't require authentication
const publicRoutes = ['/login'];

export function middleware(request: NextRequest) {
  const { pathname } = request.nextUrl;

  // Allow public routes
  if (publicRoutes.some((route) => pathname.startsWith(route))) {
    return NextResponse.next();
  }

  // Check for auth token in cookies
  const token = request.cookies.get('token')?.value;

  // If no token, redirect to login. Behind a path-stripping proxy the
  // middleware sees the path without the prefix, but the browser must be
  // sent to the prefixed one, or the proxy routes /login to the API (404).
  if (!token) {
    const loginUrl = new URL(prefixPath('/login'), request.url);
    loginUrl.searchParams.set('redirect', pathname);
    return NextResponse.redirect(loginUrl);
  }

  return NextResponse.next();
}

export const config = {
  // Match all routes except static files, api, and brand assets.
  // Brand assets MUST be excluded so unauthenticated pages (login, 404) can
  // load the favicon and logo without bouncing through a redirect to /login.
  matcher: [
    '/((?!_next/static|_next/image|favicon.ico|apple-touch-icon.png|logo-dark.svg|logo-light.svg|logo-icon.svg).*)',
  ],
};
