/**
 * OIDC single sign-on: finding or creating the user (docs/auth.md).
 *
 * An SSO user is identified by (oidc_issuer, oidc_subject), the provider's
 * stable id, never by email alone:
 *
 * 1. A user linked to this issuer and subject signs in as themselves.
 * 2. Otherwise a user whose email matches (case-insensitively) is linked,
 *    only when the provider says the email is verified (`email_verified`)
 *    and the user is not already linked to another identity. Without a
 *    verified email a provider that lets users pick any address could take
 *    over an existing account, including the ADMIN_EMAIL admin.
 * 3. Otherwise a new user is created, without a password.
 *
 * The role is then set by roleAfterSignIn() (oidc-claims.ts) on every
 * sign-in. The email and name stored for a linked user are not updated.
 */

import { nanoid } from 'nanoid';
import { pool } from '../db/index.js';
import { insertWithGeneratedUsername } from './username.js';
import { OidcLoginError, roleAfterSignIn } from './oidc-claims.js';
import type { OidcIdentity, Role } from './oidc-claims.js';

export interface SsoUser {
  id: string;
  email: string;
  username: string;
  name: string | null;
  role: Role;
}

interface UserRow extends SsoUser {
  oidc_issuer: string | null;
  oidc_subject: string | null;
}

const USER_COLUMNS = 'id, email, username, name, role, oidc_issuer, oidc_subject';

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: string } | null)?.code === '23505';
}

function toRole(value: string | null | undefined): Role | undefined {
  return value === 'admin' || value === 'user' ? value : undefined;
}

function isBootstrapAdmin(email: string, adminEmail: string | undefined): boolean {
  return !!adminEmail && email.toLowerCase() === adminEmail.toLowerCase();
}

async function applyRole(
  row: UserRow,
  identity: OidcIdentity,
  opts: SsoUserOptions,
  link: boolean
): Promise<SsoUser> {
  const role = roleAfterSignIn({
    groups: identity.groups,
    adminGroup: opts.adminGroup,
    currentRole: toRole(row.role),
    isBootstrapAdmin: isBootstrapAdmin(row.email, opts.adminEmail),
  });
  if (link) {
    // The WHERE keeps a concurrent sign-in from linking the row twice.
    const res = await pool.query(
      `UPDATE users SET oidc_issuer = $2, oidc_subject = $3, role = $4, modified_at = NOW()
       WHERE id = $1 AND oidc_subject IS NULL`,
      [row.id, identity.issuer, identity.subject, role]
    );
    if (res.rowCount === 0) {
      // Linked meanwhile: by this identity (a concurrent sign-in of the
      // same person), which is fine, or by another one, which is not.
      const again = await pool.query<UserRow>(
        `SELECT ${USER_COLUMNS} FROM users WHERE id = $1 AND oidc_issuer = $2 AND oidc_subject = $3`,
        [row.id, identity.issuer, identity.subject]
      );
      if (!again.rows[0]) {
        throw new OidcLoginError('account_conflict', 'The account was linked concurrently');
      }
      return applyRole(again.rows[0], identity, opts, false);
    }
  } else if (role !== row.role) {
    await pool.query('UPDATE users SET role = $2, modified_at = NOW() WHERE id = $1', [
      row.id,
      role,
    ]);
  }
  return { id: row.id, email: row.email, username: row.username, name: row.name, role };
}

export interface SsoUserOptions {
  adminGroup: string | undefined;
  /** ADMIN_EMAIL: the bootstrap admin, never demoted by the admin group. */
  adminEmail: string | undefined;
}

async function findOrCreateOnce(identity: OidcIdentity, opts: SsoUserOptions): Promise<SsoUser> {
  const linked = await pool.query<UserRow>(
    `SELECT ${USER_COLUMNS} FROM users WHERE oidc_issuer = $1 AND oidc_subject = $2`,
    [identity.issuer, identity.subject]
  );
  if (linked.rows[0]) return applyRole(linked.rows[0], identity, opts, false);

  const byEmail = await pool.query<UserRow>(
    `SELECT ${USER_COLUMNS} FROM users WHERE lower(email) = lower($1)`,
    [identity.email]
  );
  if (byEmail.rows.length > 1) {
    throw new OidcLoginError('account_conflict', 'More than one account has this email');
  }
  const existing = byEmail.rows[0];
  if (existing) {
    if (existing.oidc_subject !== null) {
      throw new OidcLoginError(
        'account_conflict',
        'The account with this email is linked to another SSO identity'
      );
    }
    if (!identity.emailVerified) {
      throw new OidcLoginError(
        'email_not_verified',
        'An account with this email exists; the provider did not mark the email verified'
      );
    }
    return applyRole(existing, identity, opts, true);
  }

  const role = roleAfterSignIn({
    groups: identity.groups,
    adminGroup: opts.adminGroup,
    currentRole: undefined,
    isBootstrapAdmin: isBootstrapAdmin(identity.email, opts.adminEmail),
  });
  const id = nanoid();
  const username = await insertWithGeneratedUsername(pool, identity.email, async (candidate) => {
    await pool.query(
      `INSERT INTO users (id, email, username, password_hash, name, role, oidc_issuer, oidc_subject, created_at)
       VALUES ($1, $2, $3, NULL, $4, $5, $6, $7, NOW())`,
      [id, identity.email, candidate, identity.name, role, identity.issuer, identity.subject]
    );
    return candidate;
  });
  return { id, email: identity.email, username, name: identity.name, role };
}

/**
 * The user for an SSO identity, linked or created as described above. Two
 * first sign-ins racing for the same identity or email both succeed as the
 * same user: the loser's INSERT hits a unique index and is retried once,
 * finding the winner's row.
 */
export async function findOrCreateSsoUser(
  identity: OidcIdentity,
  opts: SsoUserOptions
): Promise<SsoUser> {
  try {
    return await findOrCreateOnce(identity, opts);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
    return findOrCreateOnce(identity, opts);
  }
}
