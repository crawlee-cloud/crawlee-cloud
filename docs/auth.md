# Authentication and single sign-on

The dashboard offers two ways to sign in:

- **Email and password.** The first admin is created from `ADMIN_EMAIL` / `ADMIN_PASSWORD` ([deployment](./deployment.md#environment-variables)). Set `AUTH_PASSWORD_LOGIN=false` to turn it off once SSO works.
- **Single sign-on (OIDC)** with any OpenID Connect provider: Kanidm, Keycloak, Authentik, and others. Users click **Sign in with SSO** and are created on their first sign-in; a group from the provider can make them admins.

Both give the same session (a JWT valid for 7 days). The CLI and the Apify client keep using API keys, which a user creates in the dashboard's settings after signing in.

## How SSO works

1. The dashboard's button opens `GET /v2/auth/oidc/login` on the API. The API discovers the provider (`<OIDC_ISSUER_URL>/.well-known/openid-configuration`), creates a random `state`, `nonce` and PKCE code verifier, keeps them in Redis for 10 minutes, binds the state to the browser with an HttpOnly cookie, and redirects to the provider.
2. The user signs in at the provider, which redirects to `OIDC_REDIRECT_URL` (the API's `GET /v2/auth/oidc/callback`) with an authorization code.
3. The API checks that the state matches the cookie and has not been used, redeems the code at the token endpoint with the PKCE verifier (`S256`) and, for a confidential client, its secret, and validates the ID token: signature against the provider's JWKS, signing algorithm (one of `OIDC_ID_TOKEN_ALGS`), issuer, audience, expiry and nonce. Email and groups missing from the ID token are read from the UserInfo endpoint.
4. The API finds or creates the user (below) and redirects to `<DASHBOARD_URL>/login/sso#code=…`. The code is single-use, valid for 60 seconds, and sits in the URL fragment, which browsers never send to a server. The dashboard exchanges it with `POST /v2/auth/oidc/exchange` for the session.

The protocol is handled by [`openid-client`](https://github.com/panva/openid-client). A sign-in that fails sends the browser to the dashboard with a short reason (`#error=not_allowed`, …), which the dashboard shows. The API log has the details.

## Settings

SSO is on when `OIDC_ISSUER_URL` is set. A setting that cannot work (no client ID, a redirect URL that is not the callback, scopes without `openid`) stops the API at startup.

| Variable                 | Description                                                                                                                                                                                         | Default                                          |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------ |
| `OIDC_ISSUER_URL`        | The provider's issuer, exactly as it publishes it (a trailing slash matters). Must be `https` in production                                                                                         | unset (SSO off)                                  |
| `OIDC_CLIENT_ID`         | The client ID registered at the provider                                                                                                                                                            | required with SSO                                |
| `OIDC_CLIENT_SECRET`     | The client secret. Leave unset for a public client (PKCE only)                                                                                                                                      | unset                                            |
| `OIDC_TOKEN_AUTH_METHOD` | How the secret is sent to the token endpoint: `client_secret_basic`, `client_secret_post` or `none`                                                                                                 | `client_secret_basic` with a secret, else `none` |
| `OIDC_REDIRECT_URL`      | The browser-facing URL of the API's callback, ending in `/v2/auth/oidc/callback` (e.g. `https://api.example.com/v2/auth/oidc/callback`). Register it at the provider. Must be `https` in production | required with SSO                                |
| `OIDC_SCOPES`            | Space-separated scopes; must include `openid`. Add `groups` for providers that send groups only for that scope (Kanidm)                                                                             | `openid email profile`                           |
| `OIDC_GROUPS_CLAIM`      | The claim that lists the user's groups or roles. A dotted name reads a nested claim (`realm_access.roles`)                                                                                          | `groups`                                         |
| `OIDC_ADMIN_GROUP`       | Members of this group are admins, everyone else is a user. Synced on every SSO sign-in                                                                                                              | unset (roles are not synced)                     |
| `OIDC_USER_GROUP`        | When set, only members of this group (or of `OIDC_ADMIN_GROUP`) may sign in                                                                                                                         | unset (everyone the provider lets through)       |
| `OIDC_ID_TOKEN_ALGS`     | Comma-separated ID token signature algorithms to accept (`RS256`, `ES256`, `PS256`, `EdDSA`, …; never `none` or `HS*`)                                                                              | `RS256,ES256`                                    |
| `OIDC_DISPLAY_NAME`      | The button label: "Sign in with _name_"                                                                                                                                                             | `SSO`                                            |
| `AUTH_PASSWORD_LOGIN`    | `false` turns off email/password sign-in: `POST /v2/auth/login` answers `403` and the dashboard shows only the SSO button. Needs SSO configured                                                     | `true`                                           |
| `DASHBOARD_URL`          | The dashboard's public URL; the callback sends the browser to `<DASHBOARD_URL>/login/sso`. Required with SSO, `https` in production                                                                 | unset                                            |

Also check:

- `CORS_ORIGINS` includes the dashboard's origin (the dashboard calls `/v2/auth/config` and `/v2/auth/oidc/exchange`).
- The dashboard's `NEXT_PUBLIC_API_URL` and `OIDC_REDIRECT_URL` use the same API host: the state cookie is set by the login route and must come back to the callback. The button links to `OIDC_REDIRECT_URL` with `/callback` replaced by `/login`, so a path prefix in front of `/v2` (a reverse proxy) works.
- Redis is shared by all API replicas (it already is): a sign-in can start and finish on different replicas.
- `docker-compose.yml` and `deploy/vps/docker-compose.prod.yml` pass these variables from the shell or `.env`; on other platforms set them on the API service.

## Accounts and roles

An SSO user is identified by the provider's issuer and subject (`sub`), which are stored on the user. On each sign-in:

1. A user already linked to this issuer and subject signs in as themselves.
2. Otherwise, a user with the same email (case-insensitive) is **linked**, but only if the provider marks the email verified (`email_verified: true`) and the user is not linked to another SSO identity. This is how the `ADMIN_EMAIL` admin and other existing users move to SSO. Without a verified email the sign-in is refused (`email_not_verified`), so a provider that lets people choose any email cannot take over an existing account.
3. Otherwise a new user is created, with a username derived from the email and no password (they cannot use password login).

The provider must send an email (`email` scope). The email and name stored for a user are not updated on later sign-ins.

Roles, with `OIDC_ADMIN_GROUP` set: every SSO sign-in makes members admins and demotes everyone else, including users that were made admins another way. The exception is the `ADMIN_EMAIL` account: an admin group change never demotes it, so the bootstrap admin keeps working if the group is misconfigured. Without `OIDC_ADMIN_GROUP`, SSO never changes a role and new users are users.

An SSO sign-in updates the user's role in the database, and every session acts with the role the user has **now**: the API reads it from the user's row on each request instead of trusting the role written into the session token. So when someone is removed from `OIDC_ADMIN_GROUP`, their existing dashboard sessions lose admin as soon as the role is updated, without waiting for them to expire (7 days). The same goes for a role changed directly in the database (`UPDATE users SET role = 'user' WHERE email = …`), and deleting a user ends their sessions. The provider is consulted only at sign-in, so removing someone from the group at the provider changes nothing until they sign in again or an operator updates the role; to cut off access at once, update or delete the user. There is no sign-out at the provider (signing out of the dashboard ends only the dashboard session). API keys always act with the `user` role.

## Provider examples

In each example the API is at `https://api.example.com` and the dashboard at `https://dashboard.example.com`:

```bash
OIDC_REDIRECT_URL=https://api.example.com/v2/auth/oidc/callback
DASHBOARD_URL=https://dashboard.example.com
CORS_ORIGINS=https://dashboard.example.com
```

### Kanidm

Kanidm requires PKCE with `S256` and signs ID tokens with `ES256`; both work with the defaults. Create the client, allow the redirect URL, and map the scopes to a group of users:

```bash
kanidm system oauth2 create crawlee-cloud "Crawlee Cloud" https://dashboard.example.com
kanidm system oauth2 add-redirect-url crawlee-cloud https://api.example.com/v2/auth/oidc/callback
kanidm group create crawlee_users
kanidm group create crawlee_admins
kanidm group add-members crawlee_users alice bob
kanidm group add-members crawlee_admins alice
kanidm system oauth2 update-scope-map crawlee-cloud crawlee_users openid email profile groups
kanidm system oauth2 update-scope-map crawlee-cloud crawlee_admins openid email profile groups
kanidm system oauth2 show-basic-secret crawlee-cloud
```

```bash
OIDC_ISSUER_URL=https://idm.example.com/oauth2/openid/crawlee-cloud
OIDC_CLIENT_ID=crawlee-cloud
OIDC_CLIENT_SECRET=<from show-basic-secret>
OIDC_SCOPES=openid email profile groups
OIDC_ADMIN_GROUP=crawlee_admins@idm.example.com
OIDC_DISPLAY_NAME=Kanidm
```

Kanidm's issuer is per client (`/oauth2/openid/<client name>`). Its `groups` claim names groups by their SPN (`<group>@<domain>`); use the exact value your Kanidm sends in `OIDC_ADMIN_GROUP`. Kanidm only issues tokens to members of a scope-mapped group, so `OIDC_USER_GROUP` is optional.

### Keycloak

In the realm, create an OpenID Connect client:

- **Client authentication** on (confidential), **Standard flow** on.
- **Valid redirect URIs**: `https://api.example.com/v2/auth/oidc/callback`.
- **Advanced → Proof Key for Code Exchange Code Challenge Method**: `S256`.
- **Client scopes → crawlee-cloud-dedicated → Add mapper → By configuration → Group Membership**: token claim name `groups`, **Full group path** off, added to the ID token and UserInfo.

```bash
OIDC_ISSUER_URL=https://keycloak.example.com/realms/<realm>
OIDC_CLIENT_ID=crawlee-cloud
OIDC_CLIENT_SECRET=<Credentials tab>
OIDC_ADMIN_GROUP=crawlee-admins
OIDC_DISPLAY_NAME=Keycloak
```

To use realm roles instead of groups, set `OIDC_GROUPS_CLAIM=realm_access.roles` and make sure the roles mapper adds them to the ID token or UserInfo. Keycloak sends `email_verified` from the user's **Email verified** switch. If the client is set to sign ID tokens with `ES256` (**Advanced → ID token signature algorithm**), the realm needs an ECDSA key (**Realm settings → Keys → Add provider → ecdsa-generated**).

### Authentik

Create an **OAuth2/OpenID Provider** and an application that uses it:

- **Client type**: Confidential. **Redirect URIs**: strict, `https://api.example.com/v2/auth/oidc/callback`.
- **Signing key**: a certificate (an RSA key signs `RS256`, an EC key `ES256`); without one Authentik signs with `HS256`, which is refused.
- Scopes `openid`, `email` and `profile` (Authentik's `profile` scope includes `groups`).

```bash
OIDC_ISSUER_URL=https://authentik.example.com/application/o/<application slug>/
OIDC_CLIENT_ID=<Client ID>
OIDC_CLIENT_SECRET=<Client Secret>
OIDC_ADMIN_GROUP=crawlee-admins
OIDC_DISPLAY_NAME=Authentik
```

Note the trailing slash in Authentik's issuer. Restrict who may use the application with Authentik's policy bindings, or with `OIDC_USER_GROUP`. If the provider does not report the email as verified, existing accounts are not linked by email (new users are still created); check the `email` scope mapping.

## Troubleshooting

| Error shown after sign-in | Cause                                                                                                                                                                  |
| ------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `invalid_state`           | The state cookie did not come back: the dashboard's API URL and `OIDC_REDIRECT_URL` use different hosts, cookies are blocked, or the callback URL was opened elsewhere |
| `expired`                 | More than 10 minutes at the provider, or the callback was used twice                                                                                                   |
| `provider_error`          | The provider refused (the user cancelled, or is not allowed to use the client)                                                                                         |
| `provider_unavailable`    | Discovery failed: check `OIDC_ISSUER_URL` and that the API can reach the provider                                                                                      |
| `token_invalid`           | The code could not be redeemed (wrong secret or redirect URL) or the ID token failed validation (signature, `OIDC_ID_TOKEN_ALGS`, issuer, audience, expiry, nonce)     |
| `email_missing`           | The provider sent no email: request the `email` scope and give the user an email                                                                                       |
| `email_not_verified`      | A user with this email exists and the provider did not mark the email verified                                                                                         |
| `account_conflict`        | The user with this email is linked to another SSO identity, or several users share the email                                                                           |
| `not_allowed`             | The user is in neither `OIDC_USER_GROUP` nor `OIDC_ADMIN_GROUP`                                                                                                        |
