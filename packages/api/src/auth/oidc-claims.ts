/**
 * Pure OIDC claim handling: reading the identity and groups out of the
 * validated claims, and the sign-in and role rules. No I/O, so every rule
 * is unit-tested directly (test/oidc-claims.test.ts); src/auth/oidc.ts does
 * the protocol and src/auth/oidc-users.ts the database.
 */

export type Role = 'admin' | 'user';

/**
 * Fixed reasons an SSO sign-in fails. They are sent to the dashboard (which
 * shows a message for each) instead of provider error text, which can name
 * internal hosts or echo attacker-chosen values.
 */
export type OidcErrorCode =
  | 'invalid_state'
  | 'expired'
  | 'provider_error'
  | 'provider_unavailable'
  | 'token_invalid'
  | 'email_missing'
  | 'email_not_verified'
  | 'account_conflict'
  | 'not_allowed'
  | 'server_error';

export class OidcLoginError extends Error {
  constructor(
    readonly code: OidcErrorCode,
    message: string,
    options?: { cause?: unknown }
  ) {
    super(message, options);
    this.name = 'OidcLoginError';
  }
}

export interface OidcIdentity {
  issuer: string;
  subject: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
  groups: string[];
}

/**
 * A claim by name. A name that exists as a key is used as is (claim names
 * can contain dots, e.g. `https://example.com/groups`); otherwise a dotted
 * name is a path into nested objects (`realm_access.roles` in Keycloak).
 */
export function claimAt(claims: Record<string, unknown>, name: string): unknown {
  if (Object.prototype.hasOwnProperty.call(claims, name)) return claims[name];
  let current: unknown = claims;
  for (const part of name.split('.')) {
    if (current === null || typeof current !== 'object' || Array.isArray(current)) {
      return undefined;
    }
    if (!Object.prototype.hasOwnProperty.call(current, part)) return undefined;
    current = (current as Record<string, unknown>)[part];
  }
  return current;
}

/** The groups claim as a list: an array's string entries, or a single string. */
export function groupsFromClaims(claims: Record<string, unknown>, claimName: string): string[] {
  const value = claimAt(claims, claimName);
  if (typeof value === 'string') return value ? [value] : [];
  if (Array.isArray(value)) return value.filter((g): g is string => typeof g === 'string');
  return [];
}

/** `email_verified` is a boolean per spec; some providers send the string `"true"`. */
function isVerified(value: unknown): boolean {
  return value === true || value === 'true';
}

/**
 * The identity in validated ID token (and UserInfo) claims. An email is
 * required: it is the account's login name and the basis of its username.
 */
export function identityFromClaims(
  claims: Record<string, unknown>,
  groupsClaim: string
): OidcIdentity {
  const { iss, sub, email } = claims;
  if (typeof iss !== 'string' || !iss || typeof sub !== 'string' || !sub) {
    throw new OidcLoginError('token_invalid', 'ID token has no issuer or subject');
  }
  if (typeof email !== 'string' || !email.includes('@')) {
    throw new OidcLoginError('email_missing', 'The provider sent no email address');
  }
  const name =
    typeof claims.name === 'string' && claims.name
      ? claims.name
      : typeof claims.preferred_username === 'string' && claims.preferred_username
        ? claims.preferred_username
        : null;
  return {
    issuer: iss,
    subject: sub,
    email,
    emailVerified: isVerified(claims.email_verified),
    name,
    groups: groupsFromClaims(claims, groupsClaim),
  };
}

/**
 * Whether the identity may sign in: always without OIDC_USER_GROUP, else
 * only as a member of it or of OIDC_ADMIN_GROUP.
 */
export function isSignInAllowed(
  groups: readonly string[],
  userGroup: string | undefined,
  adminGroup: string | undefined
): boolean {
  if (!userGroup) return true;
  return groups.includes(userGroup) || (!!adminGroup && groups.includes(adminGroup));
}

/**
 * The role after an SSO sign-in. Without OIDC_ADMIN_GROUP roles are managed
 * in the database (an existing role is kept, a new user is `user`). With it
 * the group decides on every sign-in, in both directions, except that the
 * ADMIN_EMAIL bootstrap account is never demoted, so the break-glass admin
 * survives a group misconfiguration.
 */
export function roleAfterSignIn(opts: {
  groups: readonly string[];
  adminGroup: string | undefined;
  currentRole: Role | undefined;
  isBootstrapAdmin: boolean;
}): Role {
  const { groups, adminGroup, currentRole, isBootstrapAdmin } = opts;
  if (!adminGroup) return currentRole ?? 'user';
  if (groups.includes(adminGroup)) return 'admin';
  if (isBootstrapAdmin && currentRole === 'admin') return 'admin';
  return 'user';
}
