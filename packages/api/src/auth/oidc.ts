/**
 * OIDC single sign-on: the protocol side (docs/auth.md).
 *
 * Authorization code flow with PKCE (S256), `state` and `nonce`, done with
 * `openid-client` (no hand-rolled protocol or crypto):
 *
 * 1. `startOidcLogin()` discovers the provider
 *    (`<issuer>/.well-known/openid-configuration`, cached), creates a fresh
 *    state, nonce and PKCE verifier, keeps them in Redis for
 *    FLOW_TTL_SECS under the state, and returns the provider's
 *    authorization URL. The route also binds the state to the browser with
 *    an HttpOnly cookie (login CSRF: a callback URL captured by someone
 *    else fails in another browser).
 * 2. `finishOidcLogin()` takes the flow out of Redis (single use), has
 *    `openid-client` check the authorization response (state, RFC 9207
 *    `iss`), redeem the code with the verifier, and validate the ID token:
 *    its signature against the provider's JWKS (`enableNonRepudiationChecks`;
 *    without it the library would trust TLS alone for a token-endpoint ID
 *    token), `iss`, `aud`, `exp`, `iat` and `nonce`. The signing algorithm
 *    must also be one of OIDC_ID_TOKEN_ALGS. Claims missing from the ID
 *    token (email, groups) are read from the UserInfo endpoint.
 * 3. The route then finds or creates the user (oidc-users.ts), and hands the
 *    dashboard a one-time code (`createHandoffCode()`, HANDOFF_TTL_SECS,
 *    single use) that it exchanges for the usual JWT with a POST, so no
 *    token ever appears in a URL.
 *
 * Every Redis key is shared by all API replicas, so a flow may start and
 * finish on different replicas.
 */

import { randomBytes } from 'node:crypto';
import * as client from 'openid-client';
import { decodeProtectedHeader } from 'jose';
import type { OidcConfig } from '../config.js';
import { redis } from '../storage/redis.js';
import { OidcLoginError, claimAt } from './oidc-claims.js';

/** How long a started sign-in may take at the provider. */
export const FLOW_TTL_SECS = 600;
/** How long the dashboard has to exchange the one-time code. */
export const HANDOFF_TTL_SECS = 60;

const FLOW_KEY_PREFIX = 'oidc:flow:';
const HANDOFF_KEY_PREFIX = 'oidc:handoff:';
/** Discovery, token and UserInfo requests (openid-client's default is 30 s). */
const PROVIDER_TIMEOUT_SECS = 10;

interface StoredFlow {
  nonce: string;
  codeVerifier: string;
}

let clientPromise: Promise<client.Configuration> | null = null;
let clientFor: OidcConfig | null = null;

function clientAuth(cfg: OidcConfig): client.ClientAuth {
  switch (cfg.tokenAuthMethod) {
    case 'client_secret_basic':
      return client.ClientSecretBasic(cfg.clientSecret);
    case 'client_secret_post':
      return client.ClientSecretPost(cfg.clientSecret);
    case 'none':
      return client.None();
  }
}

/**
 * The discovered provider, cached per process. A failed discovery is not
 * cached, so the next sign-in retries (the provider may have been down
 * while the API started; startup never waits for it).
 */
export function getOidcClient(cfg: OidcConfig): Promise<client.Configuration> {
  if (clientPromise && clientFor === cfg) return clientPromise;
  clientFor = cfg;
  // http issuers are refused in production by config-validator.ts; in
  // development they are allowed for a local provider.
  const insecure = new URL(cfg.issuerUrl).protocol === 'http:';
  const promise = client
    .discovery(
      new URL(cfg.issuerUrl),
      cfg.clientId,
      { client_id: cfg.clientId, redirect_uris: [cfg.redirectUrl] },
      clientAuth(cfg),
      {
        execute: insecure ? [client.allowInsecureRequests] : [],
        timeout: PROVIDER_TIMEOUT_SECS,
      }
    )
    .then((configuration) => {
      client.enableNonRepudiationChecks(configuration);
      return configuration;
    });
  clientPromise = promise;
  promise.catch(() => {
    if (clientPromise === promise) clientPromise = null;
  });
  return promise;
}

/** Forget the discovered provider (tests). */
export function resetOidcClient(): void {
  clientPromise = null;
  clientFor = null;
}

/** Start a sign-in: the provider URL to send the browser to, and the state to bind to it. */
export async function startOidcLogin(cfg: OidcConfig): Promise<{ url: string; state: string }> {
  let configuration: client.Configuration;
  try {
    configuration = await getOidcClient(cfg);
  } catch (err) {
    throw new OidcLoginError('provider_unavailable', 'OIDC discovery failed', { cause: err });
  }
  const state = client.randomState();
  const nonce = client.randomNonce();
  const codeVerifier = client.randomPKCECodeVerifier();
  const codeChallenge = await client.calculatePKCECodeChallenge(codeVerifier);
  const flow: StoredFlow = { nonce, codeVerifier };
  await redis.set(FLOW_KEY_PREFIX + state, JSON.stringify(flow), 'EX', FLOW_TTL_SECS);
  const url = client.buildAuthorizationUrl(configuration, {
    redirect_uri: cfg.redirectUrl,
    response_type: 'code',
    scope: cfg.scopes,
    state,
    nonce,
    code_challenge: codeChallenge,
    code_challenge_method: 'S256',
  });
  return { url: url.href, state };
}

/**
 * Finish a sign-in from the callback's query string: returns the validated
 * claims (ID token, completed from UserInfo where it lacks email or groups).
 */
export async function finishOidcLogin(
  cfg: OidcConfig,
  search: string,
  state: string
): Promise<Record<string, unknown>> {
  const raw = await redis.getdel(FLOW_KEY_PREFIX + state);
  if (!raw) throw new OidcLoginError('expired', 'Sign-in expired or was already used');
  const flow = JSON.parse(raw) as StoredFlow;

  let configuration: client.Configuration;
  try {
    configuration = await getOidcClient(cfg);
  } catch (err) {
    throw new OidcLoginError('provider_unavailable', 'OIDC discovery failed', { cause: err });
  }

  // The URL the provider redirected to, as the provider saw it: the
  // configured redirect URL (the request's own host and protocol are wrong
  // behind a proxy) with the callback's query. openid-client derives the
  // token request's redirect_uri from it.
  const currentUrl = new URL(cfg.redirectUrl);
  currentUrl.search = search;

  let tokens: Awaited<ReturnType<typeof client.authorizationCodeGrant>>;
  try {
    tokens = await client.authorizationCodeGrant(configuration, currentUrl, {
      pkceCodeVerifier: flow.codeVerifier,
      expectedState: state,
      expectedNonce: flow.nonce,
      idTokenExpected: true,
    });
  } catch (err) {
    if (err instanceof client.AuthorizationResponseError) {
      throw new OidcLoginError('provider_error', `Provider returned ${err.error}`, { cause: err });
    }
    throw new OidcLoginError('token_invalid', 'Token exchange or ID token validation failed', {
      cause: err,
    });
  }

  const idToken = tokens.id_token;
  const claims = tokens.claims();
  if (!idToken || !claims) {
    throw new OidcLoginError('token_invalid', 'The provider returned no ID token');
  }
  const { alg } = decodeProtectedHeader(idToken);
  if (!alg || !cfg.idTokenAlgs.includes(alg)) {
    throw new OidcLoginError(
      'token_invalid',
      `ID token signed with ${alg ?? 'no algorithm'}, not one of OIDC_ID_TOKEN_ALGS`
    );
  }

  const merged: Record<string, unknown> = { ...claims };
  const needsUserInfo =
    merged.email === undefined || claimAt(merged, cfg.groupsClaim) === undefined;
  if (needsUserInfo && configuration.serverMetadata().userinfo_endpoint) {
    try {
      // fetchUserInfo checks that UserInfo's `sub` is the ID token's.
      const userInfo = await client.fetchUserInfo(configuration, tokens.access_token, claims.sub);
      for (const [key, value] of Object.entries(userInfo)) {
        // ID token claims win; UserInfo only fills gaps.
        if (merged[key] === undefined) merged[key] = value;
      }
    } catch (err) {
      throw new OidcLoginError('token_invalid', 'UserInfo request failed', { cause: err });
    }
  }
  return merged;
}

/** A one-time code for the dashboard, redeemable once for `userId`'s JWT. */
export async function createHandoffCode(userId: string): Promise<string> {
  const code = randomBytes(32).toString('base64url');
  await redis.set(HANDOFF_KEY_PREFIX + code, userId, 'EX', HANDOFF_TTL_SECS);
  return code;
}

/** Redeem a one-time code: the user id, or null when unknown, expired or already used. */
export async function redeemHandoffCode(code: string): Promise<string | null> {
  return redis.getdel(HANDOFF_KEY_PREFIX + code);
}
