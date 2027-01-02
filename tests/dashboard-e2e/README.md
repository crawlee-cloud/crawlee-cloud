# Dashboard browser test

Opens the production build of the dashboard in Chromium (Playwright), logs in,
opens every page, starts a run, and fails on any console error, uncaught page
error, failed request or 4xx/5xx response. It runs twice: once with the
dashboard at `/`, and once under `/dashboard` behind a path-stripping proxy,
the way the DigitalOcean App Platform spec (`deploy/digitalocean/app.yaml`)
serves it.

It is a standalone package, not an npm workspace, like `tests/mcp-e2e`: its
dependency (Playwright) stays out of the root install, `npm test` and
Turborepo. CI runs it in the `dashboard-e2e` job.

```bash
npm run build                       # the API is started from packages/api/dist
export DATABASE_URL=postgresql://postgres:postgres@localhost:5432/crawlee_cloud \
  REDIS_URL=redis://localhost:6379 \
  S3_ENDPOINT=http://localhost:9000 S3_ACCESS_KEY=minioadmin S3_SECRET_KEY=minioadmin \
  S3_BUCKET=crawlee-cloud S3_REGION=us-east-1 S3_FORCE_PATH_STYLE=true
npm run test:dashboard-e2e
```

The infrastructure is the dev one (`npm run docker:dev`); the S3 bucket must
exist. Chromium comes from Playwright: run
`npx --prefix tests/dashboard-e2e playwright install chromium` once.

## What it does

`run.mjs`:

1. Builds the dashboard twice with `next build` and copies each standalone
   output to `.out/builds/<name>`, in the layout of the production image
   (`docker/Dockerfile.dashboard`). `NEXT_PUBLIC_*` values are inlined at build
   time, so each target needs its own build:
   - `root`: `NEXT_PUBLIC_API_URL=http://localhost:3240`
   - `prefixed`: `NEXT_PUBLIC_ROUTE_PREFIX=/dashboard`,
     `NEXT_PUBLIC_ASSET_PREFIX=/dashboard`, and `NEXT_PUBLIC_API_URL` set to
     the proxy's own origin, as on DigitalOcean

   Your `packages/dashboard/.next` is moved aside during the builds and put
   back afterwards.

2. Runs the migrations and starts the API from `packages/api/dist` with a
   random admin (`ADMIN_EMAIL` / `ADMIN_PASSWORD`, new on every run, since the
   API only creates an admin whose email is new).
3. Starts both dashboards (`node server.js`) and `proxy.mjs`, which sends
   `/dashboard/*` to the prefixed dashboard with the prefix removed and every
   other path (including WebSocket upgrades) to the API.
4. Runs `dashboard.test.mjs` with `node --test`, then stops everything.

`dashboard.test.mjs` seeds an actor (with an image, never pulled), a dataset
with items, a key-value store with a record, a request queue with a request,
a run, a webhook and a schedule through the API, then for each target:

- an unauthenticated visit to `/runs` must land on the login page,
- logging in through the form must land on the overview,
- every page under `packages/dashboard/src/app` must render at its own URL with
  no error. The routes are read from the file system, so a new page is tested
  without touching the test. A new dynamic route (`[param]`) fails until it
  gets a seeded value in `resolveRoute()`,
- a run started from "New run" must open its page, be `READY` in the API (no
  runner is running), and appear in the runs list.

Problems that are expected go in `ALLOWED` in `dashboard.test.mjs`, each with
a reason. It is empty.

## Environment

| Variable                      | Default | Meaning                                              |
| ----------------------------- | ------- | ---------------------------------------------------- |
| `DATABASE_URL`, `REDIS_URL`   |         | Required, as for the API                             |
| `S3_*`                        |         | Required, as for the API                             |
| `E2E_API_PORT`                | `3240`  | API port                                             |
| `E2E_DASHBOARD_PORT`          | `3241`  | Root dashboard port                                  |
| `E2E_PROXY_PORT`              | `3242`  | Proxy port (prefixed dashboard at `/dashboard`)      |
| `E2E_PREFIXED_DASHBOARD_PORT` | `3243`  | Prefixed dashboard port, behind the proxy            |
| `E2E_SKIP_BUILD`              |         | `1` reuses the builds in `.out/builds`               |
| `E2E_TARGET`                  |         | `root` or `prefixed` to test only one of the targets |

## Output

Everything goes to `.out/` (gitignored): `build-<name>.log`, `api.log`,
`dashboard-<name>.log`, `migrate.log`, and a full-page screenshot of the last
page of each target (`last-<name>.png`).
