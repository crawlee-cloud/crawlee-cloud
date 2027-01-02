/**
 * A real OpenID Provider for the SSO integration tests: `oidc-provider`
 * (the certified provider by the author of openid-client) on a local port,
 * with PKCE required, one signing key (ES256, as Kanidm signs, or RS256)
 * and an interaction handler that signs in whichever account the test
 * chose, so no login form is scraped. Everything else (discovery, JWKS,
 * authorization, token and UserInfo endpoints, `iss` in the authorization
 * response) is the provider's own.
 */
import http from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import Provider from 'oidc-provider';
import { exportJWK, generateKeyPair } from 'jose';

export interface TestAccount {
  sub: string;
  email?: string;
  email_verified?: boolean;
  name?: string;
  groups?: string[];
}

export interface TestIdpOptions {
  /** Default 0: any free port. */
  port?: number;
  clientId: string;
  /** Unset: a public client (token_endpoint_auth_method none). */
  clientSecret?: string;
  redirectUri: string;
  alg: 'ES256' | 'RS256';
  /**
   * oidc-provider's default (true) returns scope claims (email, groups)
   * only from UserInfo when an access token is issued; false puts them in
   * the ID token too.
   */
  conformIdTokenClaims?: boolean;
}

export interface TestIdp {
  issuer: string;
  accounts: Map<string, TestAccount>;
  /** The account the next sign-in authenticates as. */
  signInAs: (sub: string) => void;
  /** PKCE values the token endpoint received (to assert S256 was used). */
  pkceMethods: string[];
  /** When true, the JWKS endpoint publishes a different key than the one that signs. */
  setWrongJwks: (wrong: boolean) => void;
  close: () => Promise<void>;
}

export async function startTestIdp(opts: TestIdpOptions): Promise<TestIdp> {
  // Listen first so the issuer can name the port that was picked.
  const route: { handler?: RequestListener } = {};
  const server = http.createServer((req, res) => route.handler?.(req, res));
  await new Promise<void>((resolve) => server.listen(opts.port ?? 0, '127.0.0.1', resolve));
  const issuer = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const accounts = new Map<string, TestAccount>();
  let current: string | undefined;
  const pkceMethods: string[] = [];

  const { privateKey } = await generateKeyPair(opts.alg, { extractable: true });
  const jwk = {
    ...(await exportJWK(privateKey)),
    kid: `test-${opts.alg}`,
    alg: opts.alg,
    use: 'sig',
  };
  const { publicKey: otherKey } = await generateKeyPair(opts.alg, { extractable: true });
  const wrongJwks = JSON.stringify({
    keys: [{ ...(await exportJWK(otherKey)), kid: jwk.kid, alg: opts.alg, use: 'sig' }],
  });
  let serveWrongJwks = false;

  const provider = new Provider(issuer, {
    clients: [
      {
        client_id: opts.clientId,
        ...(opts.clientSecret
          ? { client_secret: opts.clientSecret, token_endpoint_auth_method: 'client_secret_basic' }
          : { token_endpoint_auth_method: 'none' }),
        redirect_uris: [opts.redirectUri],
        response_types: ['code'],
        grant_types: ['authorization_code'],
        id_token_signed_response_alg: opts.alg,
      },
    ],
    jwks: { keys: [jwk] },
    // Required for every client, confidential ones included (as Kanidm does).
    pkce: { required: () => true },
    claims: {
      openid: ['sub'],
      email: ['email', 'email_verified'],
      profile: ['name'],
      groups: ['groups'],
    },
    conformIdTokenClaims: opts.conformIdTokenClaims ?? true,
    features: { devInteractions: { enabled: false } },
    interactions: { url: (_ctx, interaction) => `/interaction/${interaction.uid}` },
    cookies: { keys: ['oidc-idp-test-cookie-key'] },
    findAccount: (_ctx, sub) => {
      const account = accounts.get(sub);
      if (!account) return undefined;
      return {
        accountId: sub,
        claims: () => {
          const claims: Record<string, unknown> = { sub };
          for (const [k, v] of Object.entries(account)) if (v !== undefined) claims[k] = v;
          return claims as { sub: string };
        },
      };
    },
  });

  provider.on('grant.success', (ctx) => {
    const method = (ctx.oidc.entities.AuthorizationCode as { codeChallengeMethod?: string })
      ?.codeChallengeMethod;
    if (method) pkceMethods.push(method);
  });

  const providerHandler = provider.callback();
  route.handler = (req, res) => {
    if (serveWrongJwks && req.url === '/jwks') {
      res.setHeader('content-type', 'application/jwk-set+json');
      res.end(wrongJwks);
      return;
    }
    if (!req.url?.startsWith('/interaction/')) {
      void providerHandler(req, res);
      return;
    }
    void (async () => {
      try {
        const details = await provider.interactionDetails(req, res);
        if (details.prompt.name === 'login') {
          if (!current) throw new Error('signInAs() was not called');
          await provider.interactionFinished(
            req,
            res,
            { login: { accountId: current } },
            { mergeWithLastSubmission: false }
          );
          return;
        }
        // consent: grant what was asked for.
        const grant = new provider.Grant({
          accountId: details.session!.accountId,
          clientId: details.params.client_id as string,
        });
        grant.addOIDCScope(String(details.params.scope));
        const grantId = await grant.save();
        await provider.interactionFinished(
          req,
          res,
          { consent: { grantId } },
          { mergeWithLastSubmission: true }
        );
      } catch (err) {
        // Log the failure for whoever reads the test output; the client
        // (the test's fetch) gets a fixed message, never the error text or
        // stack.
        console.error('test IdP interaction failed', err);
        res.statusCode = 500;
        res.end('interaction failed');
      }
    })();
  };

  return {
    issuer,
    accounts,
    signInAs: (sub) => {
      current = sub;
    },
    pkceMethods,
    setWrongJwks: (wrong) => {
      serveWrongJwks = wrong;
    },
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.closeAllConnections();
        server.close((err) =>
          err ? reject(err instanceof Error ? err : new Error(String(err))) : resolve()
        );
      }),
  };
}
