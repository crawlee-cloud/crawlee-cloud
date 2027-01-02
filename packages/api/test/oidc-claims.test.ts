import { describe, it, expect } from 'vitest';
import {
  OidcLoginError,
  claimAt,
  groupsFromClaims,
  identityFromClaims,
  isSignInAllowed,
  roleAfterSignIn,
} from '../src/auth/oidc-claims.js';

describe('claimAt / groupsFromClaims', () => {
  it('reads a top-level claim, a dotted path, and a claim whose name contains dots', () => {
    const claims = {
      groups: ['a', 'b'],
      realm_access: { roles: ['admin'] },
      'https://example.com/groups': ['x'],
    };
    expect(claimAt(claims, 'groups')).toEqual(['a', 'b']);
    expect(claimAt(claims, 'realm_access.roles')).toEqual(['admin']);
    expect(claimAt(claims, 'https://example.com/groups')).toEqual(['x']);
    expect(claimAt(claims, 'realm_access.missing')).toBeUndefined();
    expect(claimAt(claims, 'groups.length')).toBeUndefined();
    expect(claimAt({ a: null }, 'a.b')).toBeUndefined();
  });

  it('does not walk the prototype chain', () => {
    expect(claimAt({}, 'constructor')).toBeUndefined();
    expect(claimAt({ a: {} }, 'a.toString')).toBeUndefined();
  });

  it('turns the claim into a string list', () => {
    expect(groupsFromClaims({ groups: ['a', 1, null, 'b'] }, 'groups')).toEqual(['a', 'b']);
    expect(groupsFromClaims({ groups: 'solo' }, 'groups')).toEqual(['solo']);
    expect(groupsFromClaims({ groups: '' }, 'groups')).toEqual([]);
    expect(groupsFromClaims({ groups: { a: 1 } }, 'groups')).toEqual([]);
    expect(groupsFromClaims({}, 'groups')).toEqual([]);
  });
});

describe('identityFromClaims', () => {
  const base = { iss: 'https://idp.example.com', sub: 'abc' };

  it('reads the identity', () => {
    expect(
      identityFromClaims(
        { ...base, email: 'a@example.com', email_verified: true, name: 'A', groups: ['g'] },
        'groups'
      )
    ).toEqual({
      issuer: 'https://idp.example.com',
      subject: 'abc',
      email: 'a@example.com',
      emailVerified: true,
      name: 'A',
      groups: ['g'],
    });
  });

  it('treats only true and "true" as verified, and falls back to preferred_username', () => {
    const id = (extra: Record<string, unknown>) =>
      identityFromClaims({ ...base, email: 'a@example.com', ...extra }, 'groups');
    expect(id({ email_verified: 'true' }).emailVerified).toBe(true);
    expect(id({ email_verified: 'false' }).emailVerified).toBe(false);
    expect(id({ email_verified: 1 }).emailVerified).toBe(false);
    expect(id({}).emailVerified).toBe(false);
    expect(id({ preferred_username: 'alice' }).name).toBe('alice');
    expect(id({}).name).toBeNull();
  });

  it('requires an email, an issuer and a subject', () => {
    const code = (claims: Record<string, unknown>) => {
      try {
        identityFromClaims(claims, 'groups');
      } catch (err) {
        expect(err).toBeInstanceOf(OidcLoginError);
        return (err as OidcLoginError).code;
      }
      return 'no error';
    };
    expect(code(base)).toBe('email_missing');
    expect(code({ ...base, email: 'not-an-email' })).toBe('email_missing');
    expect(code({ sub: 'abc', email: 'a@example.com' })).toBe('token_invalid');
    expect(code({ iss: 'x', sub: '', email: 'a@example.com' })).toBe('token_invalid');
  });
});

describe('isSignInAllowed', () => {
  it('allows everyone without OIDC_USER_GROUP', () => {
    expect(isSignInAllowed([], undefined, undefined)).toBe(true);
    expect(isSignInAllowed([], undefined, 'admins')).toBe(true);
  });

  it('with OIDC_USER_GROUP, allows its members and admins only', () => {
    expect(isSignInAllowed(['users'], 'users', 'admins')).toBe(true);
    expect(isSignInAllowed(['admins'], 'users', 'admins')).toBe(true);
    expect(isSignInAllowed(['other'], 'users', 'admins')).toBe(false);
    expect(isSignInAllowed(['admins'], 'users', undefined)).toBe(false);
  });
});

describe('roleAfterSignIn', () => {
  it('without OIDC_ADMIN_GROUP keeps the stored role (new users are users)', () => {
    const r = (currentRole: 'admin' | 'user' | undefined) =>
      roleAfterSignIn({
        groups: ['admins'],
        adminGroup: undefined,
        currentRole,
        isBootstrapAdmin: false,
      });
    expect(r(undefined)).toBe('user');
    expect(r('admin')).toBe('admin');
    expect(r('user')).toBe('user');
  });

  it('with OIDC_ADMIN_GROUP promotes members and demotes everyone else', () => {
    const r = (groups: string[], currentRole: 'admin' | 'user' | undefined) =>
      roleAfterSignIn({ groups, adminGroup: 'admins', currentRole, isBootstrapAdmin: false });
    expect(r(['admins'], 'user')).toBe('admin');
    expect(r(['admins'], undefined)).toBe('admin');
    expect(r([], 'admin')).toBe('user');
    expect(r(['Admins'], 'admin')).toBe('user');
  });

  it('never demotes the ADMIN_EMAIL bootstrap admin, and does not promote it either', () => {
    const r = (currentRole: 'admin' | 'user' | undefined) =>
      roleAfterSignIn({ groups: [], adminGroup: 'admins', currentRole, isBootstrapAdmin: true });
    expect(r('admin')).toBe('admin');
    expect(r('user')).toBe('user');
    expect(r(undefined)).toBe('user');
  });
});
