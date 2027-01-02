'use client';

import type { ReactNode } from 'react';
import { createContext, useContext, useEffect, useState } from 'react';
import { useRouter, usePathname } from 'next/navigation';
import { prefixPath, ROUTE_PREFIX } from '@/lib/path-prefix';

interface User {
  id: string;
  email: string;
  name?: string;
}

interface AuthContextType {
  user: User | null;
  token: string | null;
  isLoading: boolean;
  login: (token: string, user: User) => void;
  logout: () => void;
}

const AuthContext = createContext<AuthContextType | undefined>(undefined);

// /login/sso is where the API's SSO callback lands, before there is a token.
const PUBLIC_PATHS = ['/login', '/login/sso'];

export function AuthProvider({ children }: { children: ReactNode }) {
  const router = useRouter();
  const pathname = usePathname();
  const [user, setUser] = useState<User | null>(() => {
    if (typeof window !== 'undefined') {
      const storedUser = localStorage.getItem('user');
      return storedUser ? JSON.parse(storedUser) : null;
    }
    return null;
  });
  const [token, setToken] = useState<string | null>(() => {
    if (typeof window !== 'undefined') {
      return localStorage.getItem('token');
    }
    return null;
  });
  const [isLoading] = useState(false);

  useEffect(() => {
    // Redirect logic
    if (!isLoading) {
      // Strip route prefix so PUBLIC_PATHS matching works behind a reverse proxy
      const normalizedPath =
        ROUTE_PREFIX && pathname.startsWith(ROUTE_PREFIX)
          ? pathname.slice(ROUTE_PREFIX.length) || '/'
          : pathname;
      const isPublicPath = PUBLIC_PATHS.includes(normalizedPath);

      if (!token && !isPublicPath) {
        router.push(prefixPath('/login'));
      }
    }
  }, [token, isLoading, pathname, router]);

  function login(newToken: string, newUser: User) {
    localStorage.setItem('token', newToken);
    localStorage.setItem('user', JSON.stringify(newUser));
    setToken(newToken);
    setUser(newUser);
  }

  function logout() {
    localStorage.removeItem('token');
    localStorage.removeItem('user');
    // The middleware authenticates by this cookie (middleware.ts) — without
    // clearing it, protected routes keep passing for up to 7 days after
    // sign-out. Keep in sync with the sidebar's inline sign-out handler.
    document.cookie = 'token=; path=/; max-age=0';
    setToken(null);
    setUser(null);
    router.push(prefixPath('/login'));
  }

  return (
    <AuthContext.Provider value={{ user, token, isLoading, login, logout }}>
      {children}
    </AuthContext.Provider>
  );
}

export function useAuth() {
  const context = useContext(AuthContext);
  if (context === undefined) {
    throw new Error('useAuth must be used within an AuthProvider');
  }
  return context;
}
