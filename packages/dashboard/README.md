# Crawlee Cloud Dashboard

Next.js web UI for monitoring and managing your self-hosted [Crawlee Cloud](https://crawlee.cloud) instance.

## What's inside

- **Actors** — list, create, edit, and inspect actor versions and builds
- **Runs** — start runs, watch live logs over WebSocket, browse outputs
- **Datasets** — paginated browser with JSON/CSV export
- **Key-Value Stores** — inspect and edit values inline
- **Request Queues** — list pending and handled requests with locking state
- **Builds** — track build history and active version per actor
- **Schedules** — cron-style scheduled runs
- **Webhooks** — configure event-driven notifications
- **Runners** — view connected runners, capacity, and recent assignments
- **Retention** — reaper status for expired datasets, stores, queues, and runs
- **Docs** — in-app documentation hub linking to guides and API references
- **Settings** — API tokens, users, and instance configuration

Built with Next.js 16 App Router, React 19, Tailwind v4, and Radix UI primitives.

## Development

From the repo root:

```bash
npm install
npm run dev --workspace=@crawlee-cloud/dashboard
```

`npm run dev` serves the dashboard at [http://localhost:3001](http://localhost:3001), alongside the API on port 3000. It talks to the API server at `NEXT_PUBLIC_API_URL` (defaults to `http://localhost:3000`).

## Configuration

| Variable                   | Description                                                                                               |
| -------------------------- | --------------------------------------------------------------------------------------------------------- |
| `NEXT_PUBLIC_API_URL`      | Base URL of the Crawlee Cloud API server                                                                  |
| `NEXT_PUBLIC_ROUTE_PREFIX` | Path the dashboard is served under behind a proxy that strips it (e.g. `/dashboard`); links and redirects |
| `NEXT_PUBLIC_ASSET_PREFIX` | Same prefix for `/_next` assets, so the proxy sends them to the dashboard and not the API                 |

All three are inlined at build time (`next build`), not read at runtime. The
DigitalOcean spec (`deploy/digitalocean/app.yaml`) serves the dashboard at
`/dashboard` this way. `tests/dashboard-e2e` tests both setups in a browser.

Authentication is a simple token cookie checked in the Next.js middleware — there is no NextAuth dependency and no extra auth configuration.

## Deployment

The dashboard ships as part of the full stack — see [`deploy/`](../../deploy/) at the repo root for DigitalOcean and VPS deployment guides.
