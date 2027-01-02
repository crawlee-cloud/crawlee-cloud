# Deployment Guide

Deploy Crawlee Cloud to your own infrastructure.

## Requirements

- **Node.js** 20+
- **Docker** & Docker Compose
- **PostgreSQL** 14+
- **Redis** 6+
- **S3-compatible storage** (MinIO, AWS S3, etc.)

---

## Quick Start (Development)

The fastest way to get the full stack running:

```bash
# Clone repository
git clone https://github.com/crawlee-cloud/crawlee-cloud.git
cd crawlee-cloud

# Start everything (the API container runs database migrations on startup)
docker compose up -d --build
```

> **Important:** The stock `docker-compose.yml` does **not** read a `.env` file — it hard-codes dev admin credentials (`ADMIN_EMAIL=admin@crawlee.cloud`, `ADMIN_PASSWORD=crawlee.cloud`), so that is the login for this flow. Setting `ADMIN_EMAIL` / `ADMIN_PASSWORD` in `.env` applies to the non-Docker flow below and to `deploy/vps/docker-compose.prod.yml` (which does substitute `${ADMIN_EMAIL}`). Note that `.env.example` does not include `ADMIN_EMAIL`, `ADMIN_PASSWORD`, or `CORS_ORIGINS` — add these keys yourself where needed.

This brings up the full stack — API (which also runs the cron scheduler), Runner, Dashboard, PostgreSQL, Redis, and MinIO (which creates the storage bucket on first start). Once running:

- **Dashboard:** `http://localhost:3001` — monitor runs, view datasets, manage Actors
- **API:** `http://localhost:3000`

---

## Building from Source (Non-Docker Development)

If you want to run the API outside Docker (e.g., for debugging or local development), use the infrastructure-only Compose file:

```bash
# Start infrastructure only (PostgreSQL, Redis, MinIO)
docker compose -f docker-compose.dev.yml up -d

# Install dependencies and build
npm install
npm run build

# Run database migrations (required before first start)
npm run db:migrate

# Start the API server in dev mode
npm run dev
```

> **Note:** This flow only starts the API server. The Runner and Dashboard will not be running, so pushed Actors will not execute. Use the full `docker compose up -d` flow above if you need the complete stack.

---

## Production Deployment

### Using Docker Compose

```bash
docker compose up -d
```

This starts:

- API Server (port 3000), which also runs the cron scheduler
- Runner
- Dashboard (port 3001)
- PostgreSQL
- Redis
- MinIO (which creates the storage bucket on first start)

The API image runs the database migrations each time it starts, then starts the server only if they succeeded (see [Migrations on start](#migrations-on-start)). `deploy/vps/deploy.sh` also runs them once with the new image before it replaces the running stack, so a failed migration leaves the old API running; do the same when you upgrade by hand:

```bash
docker compose -f docker-compose.prod.yml run --rm --build api node packages/api/dist/db/migrate.js
```

If you are running from source outside Docker, run `npm run db:migrate` instead before starting the server.

The **Dashboard** at `http://localhost:3001` provides a web UI for monitoring Actor runs, viewing datasets and key-value stores, and managing Actors.

### Using published images

Every release publishes multi-arch (`linux/amd64`, `linux/arm64`) images to GHCR, with SBOM and provenance attestations:

| Image                              | Built from                     | Notes                                                                 |
| ---------------------------------- | ------------------------------ | --------------------------------------------------------------------- |
| `ghcr.io/crawlee-cloud/api`        | `docker/Dockerfile.api`        | Node 24, non-root, migrates on start                                  |
| `ghcr.io/crawlee-cloud/dashboard`  | `docker/Dockerfile.dashboard`  | Node 24, non-root, API URL set at runtime                             |
| `ghcr.io/crawlee-cloud/runner`     | `docker/Dockerfile.runner`     | Node 24, needs the Docker socket (runs as root), no Docker CLI        |
| `ghcr.io/crawlee-cloud/runner-v2`  | `docker/Dockerfile.runner-v2`  | Node 24, runner protocol v2 (`packages/runner-v2`)                    |
| `ghcr.io/crawlee-cloud/actor-base` | `docker/Dockerfile.actor-base` | Node 20 (unchanged for existing Actors); Node 24 under `-node24` tags |

Tags for release `vX.Y.Z`: `X.Y.Z`, `X.Y`, `X`, `sha-<commit>`, and `latest` for the newest stable release. Prereleases (`vX.Y.Z-rc.1`) get only `X.Y.Z-rc.1` and `sha-<commit>`. For actor-base, the Node 24 line adds `-node24` to each tag (`X.Y.Z-node24`, `latest-node24`). The digests of each release are listed in the summary of its **Publish container images** workflow run, or look one up:

```bash
docker buildx imagetools inspect ghcr.io/crawlee-cloud/api:2.0.0
```

Pin by digest for a reproducible install: a tag can be moved, a digest cannot. In a Compose file, replace each `build:` block with an `image:` line:

```yaml
services:
  api:
    # 2.0.0; the digest is the multi-arch index, so it works on amd64 and arm64
    image: ghcr.io/crawlee-cloud/api:2.0.0@sha256:<digest of api 2.0.0>
  runner:
    image: ghcr.io/crawlee-cloud/runner:2.0.0@sha256:<digest of runner 2.0.0>
  dashboard:
    image: ghcr.io/crawlee-cloud/dashboard:2.0.0@sha256:<digest of dashboard 2.0.0>
    environment:
      # Read per request: the same image works for any deployment.
      - CRAWLEE_CLOUD_API_URL=https://api.example.com
```

Docker checks the digest and ignores the tag when both are given; keep the tag for readability. Use the same version for the API, runner and dashboard.

#### Dashboard API URL

The dashboard reads the API's address when it serves a page, not when it is built, so a published image needs no rebuild. First non-empty wins:

1. `CRAWLEE_CLOUD_API_URL` in the dashboard container's environment
2. `NEXT_PUBLIC_API_URL` in the dashboard container's environment (what the Compose, Render, Railway and DigitalOcean configs already set)
3. `NEXT_PUBLIC_API_URL` given as a build arg when the image was built
4. `http://localhost:3000`

Set it to the API's public URL as the browser reaches it (`https://api.example.com`), or to `/` when a reverse proxy serves the API under the dashboard's own origin (the browser then calls `/v2/...` on the dashboard host). Add the dashboard's origin to the API's `CORS_ORIGINS` unless both share one origin. `NEXT_PUBLIC_ROUTE_PREFIX` and `NEXT_PUBLIC_ASSET_PREFIX` (dashboard behind a path such as `/dashboard`) are still build args: build your own image for those.

#### Migrations on start

The API image's entrypoint (`docker/api-entrypoint.sh`) runs `node packages/api/dist/db/migrate.js` before the server and exits with the migration's status if it fails, so a plain `docker run` needs no separate step. The schema is idempotent, so this is safe on every start. It runs only for the image's default command: any other command (`docker run <image> sh`, the migration itself) runs as given. Set `MIGRATE_ON_START=false` to skip it, e.g. when several API replicas start at once: run the migration as its own job (`docker run --rm <image> node packages/api/dist/db/migrate.js`) and start the replicas with `MIGRATE_ON_START=false`.

#### Runner image

The runner talks to the Docker Engine API on `DOCKER_SOCKET` through `dockerode`; the image has no Docker CLI. Registry credential helpers (`docker-credential-<name>`, see [the runner docs](./runner.md)) are not included: install the ones you use in an image built `FROM ghcr.io/crawlee-cloud/runner:<version>`.

### Environment Variables

Create a `.env` file with your production settings:

| Variable              | Description                                                                                                                                                    | Required                                             |
| --------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| `NODE_ENV`            | Set to `production` for production                                                                                                                             | Yes                                                  |
| `PORT`                | API server port                                                                                                                                                | No (default: 3000)                                   |
| `DATABASE_URL`        | PostgreSQL connection string                                                                                                                                   | Yes                                                  |
| `REDIS_URL`           | Redis connection string                                                                                                                                        | Yes                                                  |
| `S3_ENDPOINT`         | S3-compatible endpoint URL                                                                                                                                     | Yes                                                  |
| `S3_ACCESS_KEY`       | S3 access key                                                                                                                                                  | Yes                                                  |
| `S3_SECRET_KEY`       | S3 secret key                                                                                                                                                  | Yes                                                  |
| `S3_BUCKET`           | S3 bucket name                                                                                                                                                 | Yes                                                  |
| `S3_REGION`           | S3 region                                                                                                                                                      | No (default: us-east-1)                              |
| `S3_FORCE_PATH_STYLE` | Use path-style S3 URLs (for MinIO)                                                                                                                             | No (default: true)                                   |
| `API_SECRET`          | JWT signing secret (min 32 chars)                                                                                                                              | Yes                                                  |
| `CORS_ORIGINS`        | Comma-separated allowed origins                                                                                                                                | Yes                                                  |
| `ADMIN_EMAIL`         | Initial admin user email                                                                                                                                       | Yes (for first setup)                                |
| `ADMIN_PASSWORD`      | Initial admin user password                                                                                                                                    | Yes (for first setup)                                |
| `LOG_LEVEL`           | Log verbosity                                                                                                                                                  | No (default: info)                                   |
| `PUBLIC_API_URL`      | Public base URL of the API (e.g. `https://api.example.com`), used for `recordPublicUrl` and other URLs in API responses. Set it behind a TLS-terminating proxy | No (default: the request's own protocol and `Host`)  |
| `DASHBOARD_URL`       | Public base URL of the dashboard, used for `consoleUrl` in API responses                                                                                       | No (default: `consoleUrl` is the resource's API URL) |

> **Note:** `ADMIN_EMAIL` and `ADMIN_PASSWORD` are required for the initial setup. Without them, no admin user is created and you will not be able to authenticate.

### Example `.env`

```bash
NODE_ENV=production
PORT=3000
DATABASE_URL=postgresql://user:pass@db:5432/crawlee
REDIS_URL=redis://redis:6379
S3_ENDPOINT=https://s3.amazonaws.com
S3_ACCESS_KEY=AKIAIOSFODNN7EXAMPLE
S3_SECRET_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY
S3_BUCKET=crawlee-cloud-storage
API_SECRET=your-secure-random-string-at-least-32-characters
CORS_ORIGINS=https://your-domain.com
ADMIN_EMAIL=admin@your-domain.com
ADMIN_PASSWORD=your-secure-admin-password
```

### Security Validation

On startup, the API server validates configuration and will:

- **In production**: Refuse to start if insecure defaults are detected (weak secrets, default DB passwords, default S3 credentials, missing CORS config)
- **In development**: Log warnings but continue

You can also validate your config before deploying:

```bash
npm run security:validate-config
```

---

## Scaling

| Component  | Scaling Strategy                    |
| ---------- | ----------------------------------- |
| API Server | Horizontal (stateless)              |
| Runner     | Horizontal (multiple instances)     |
| PostgreSQL | Managed service recommended         |
| Redis      | Redis Cluster for high availability |
| S3         | Managed service recommended         |

---

## Health Checks

```bash
curl http://localhost:3000/health
```

Returns:

```json
{ "status": "ok", "version": "1.7.0" }
```

The `version` field reflects the release you have installed.

---

## Backups

- **PostgreSQL**: Use `pg_dump` or managed backups
- **S3**: Enable bucket versioning
- **Redis**: Enable RDB/AOF persistence

---

## Troubleshooting

### Runner fails with "column run_after does not exist"

The database schema is out of date. Run migrations:

```bash
npm run db:migrate
```

The API image migrates each time it starts (unless `MIGRATE_ON_START=false`), so restarting it is enough:

```bash
docker compose restart api
```

Or run the migration by itself, e.g. with the production Compose file (`deploy/vps/docker-compose.prod.yml`):

```bash
docker compose -f docker-compose.prod.yml run --rm --build api node packages/api/dist/db/migrate.js
```

### Actor runs fail with "401 Invalid token"

The Runner needs a valid API key to communicate with the API server. Ensure the API server started successfully and created the runner API key. Check the API logs for the message `Runner API key created`:

```bash
docker compose logs api
```

If the message is missing, the API may have failed during startup. Check for other errors in the logs.

### API crashes with "Cannot find module"

The project needs to be rebuilt. This commonly happens after pulling new changes:

```bash
npm run build
```

Then restart the server.
