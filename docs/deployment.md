# Deployment Guide

Deploy Crawlee Cloud to your own infrastructure.

## Requirements

- **Node.js** 20+
- **Docker** & Docker Compose
- **PostgreSQL** 14+
- **Redis** 6+
- **S3-compatible storage** (the bundled SeaweedFS, AWS S3, etc.)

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

This brings up the full stack — API (which also runs the cron scheduler), Runner, Dashboard, PostgreSQL, Redis, and SeaweedFS (S3-compatible storage, which creates the storage bucket on every start if it is missing). Once running:

- **Dashboard:** `http://localhost:3001` — monitor runs, view datasets, manage Actors
- **API:** `http://localhost:3000`

---

## Building from Source (Non-Docker Development)

If you want to run the API outside Docker (e.g., for debugging or local development), use the infrastructure-only Compose file:

```bash
# Start infrastructure only (PostgreSQL, Redis, SeaweedFS for S3)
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
- SeaweedFS, the S3-compatible storage (which creates the storage bucket on every start if it is missing)

Upgrading an install that ran the bundled MinIO (Crawlee Cloud 1.x)? Its data stays in the old volume until you copy it: see [Migrating from the bundled MinIO](#migrating-from-the-bundled-minio).

With the stock `docker-compose.yml`, the API container runs the database migrations each time it starts. The production Compose file (`deploy/vps/docker-compose.prod.yml`) does not: `deploy/vps/deploy.sh` runs them once before starting the stack, and after an upgrade you run them yourself:

```bash
docker compose -f docker-compose.prod.yml run --rm --build api node packages/api/dist/db/migrate.js
```

If you are running from source outside Docker, run `npm run db:migrate` instead before starting the server.

The **Dashboard** at `http://localhost:3001` provides a web UI for monitoring Actor runs, viewing datasets and key-value stores, and managing Actors.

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
| `S3_FORCE_PATH_STYLE` | Use path-style S3 URLs (for SeaweedFS, MinIO)                                                                                                                  | No (default: true)                                   |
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

## Bundled S3 storage (SeaweedFS)

The compose files and the Render and Railway templates bundle [SeaweedFS](https://github.com/seaweedfs/seaweedfs) (`chrislusf/seaweedfs:4.60`, Apache-2.0) as the S3-compatible storage, started by `docker/seaweedfs/start.sh`:

- **Keys** come from `S3_ACCESS_KEY` / `S3_SECRET_KEY` on the storage service and are read on every start; they are the only S3 identity. To rotate them, change them on both the API and the storage service and restart both: the old keys stop working.
- **Bucket:** `S3_BUCKET` (default `crawlee-cloud`) is created at startup if it is missing. The compose healthcheck (`start.sh check`, a signed `HEAD` of the bucket) reports healthy only once the keys work and the bucket exists, and the API waits for it.
- **Network:** only the S3 gateway listens on the network (`:9000`). SeaweedFS's master, volume and filer servers bind to `127.0.0.1` inside the container, because the filer's HTTP API has no authentication and Actor containers share the Docker network. There is no web console (MinIO's `:9001` console is gone).
- **Data** lives in `/data` (the `seaweedfs_data` volume).

To use external storage instead (AWS S3, R2, Spaces, your own MinIO), set the `S3_*` variables on the API and drop the bundled service.

### Migrating from the bundled MinIO

Crawlee Cloud 1.x bundled MinIO (`bitnamilegacy/minio`). SeaweedFS cannot read MinIO's data files, so an upgraded stack starts with a new, empty `seaweedfs_data` volume and leaves the old `minio_data` volume untouched. Until you copy the objects over, datasets and key-value records written before the upgrade read as empty or missing (their metadata in PostgreSQL is kept). Copy them once, with the old MinIO started from its volume next to the new storage:

```bash
# 1. After updating the checkout, stop the old stack (volumes are kept)
docker compose down --remove-orphans

# 2. Find the old volume; the prefix is the compose project name (by default the directory name)
docker volume ls --filter name=minio_data        # e.g. crawlee-cloud_minio_data

# 3. Start only the new storage (creates the bucket)
docker compose up -d --wait seaweedfs

# 4. Start the old MinIO once more from its volume, on the stack's network and unpublished
docker run -d --name crawlee-minio-old --network crawlee-network \
  -e MINIO_ROOT_USER=minioadmin -e MINIO_ROOT_PASSWORD=minioadmin \
  -v crawlee-cloud_minio_data:/bitnami/minio/data \
  bitnamilegacy/minio:2025.7.23-debian-12-r5
until docker exec crawlee-minio-old curl -sf http://localhost:9000/minio/health/live; do sleep 1; done

# 5. Copy every object (content types included), then compare both sides
cat > rclone.env <<'EOF'
RCLONE_CONFIG_OLD_TYPE=s3
RCLONE_CONFIG_OLD_PROVIDER=Minio
RCLONE_CONFIG_OLD_ENDPOINT=http://crawlee-minio-old:9000
RCLONE_CONFIG_OLD_ACCESS_KEY_ID=minioadmin
RCLONE_CONFIG_OLD_SECRET_ACCESS_KEY=minioadmin
RCLONE_CONFIG_NEW_TYPE=s3
RCLONE_CONFIG_NEW_PROVIDER=SeaweedFS
RCLONE_CONFIG_NEW_ENDPOINT=http://seaweedfs:9000
RCLONE_CONFIG_NEW_ACCESS_KEY_ID=minioadmin
RCLONE_CONFIG_NEW_SECRET_ACCESS_KEY=minioadmin
EOF
docker run --rm --network crawlee-network --env-file rclone.env rclone/rclone:1.76.1 \
  copy --metadata --stats-one-line -v old:crawlee-cloud new:crawlee-cloud
docker run --rm --network crawlee-network --env-file rclone.env rclone/rclone:1.76.1 \
  check old:crawlee-cloud new:crawlee-cloud          # expect "0 differences found"

# 6. Remove the temporary MinIO and start the stack
docker rm -f crawlee-minio-old && rm rclone.env
docker compose up -d
```

For `deploy/vps/docker-compose.prod.yml`, run the same steps in `deploy/vps` with `-f docker-compose.prod.yml` on every `docker compose` command, the network `crawlee-prod-network`, and your `S3_ACCESS_KEY` / `S3_SECRET_KEY` from `.env` in place of `minioadmin` (both the old MinIO and SeaweedFS use them). On Render and Railway, the updated template adds a new storage service with its own disk and leaves the old MinIO service and disk in place: run the same `rclone copy` and `rclone check` from anywhere that reaches both services' S3 endpoints, then delete the old service.

Once the data looks right in the dashboard, remove the old volume (`docker volume rm crawlee-cloud_minio_data`). Until then, rolling back is checking out the previous release and running `docker compose up -d`: the old volume was never changed. Objects written to SeaweedFS after the upgrade are not in it.

---

## Troubleshooting

### Runner fails with "column run_after does not exist"

The database schema is out of date. Run migrations:

```bash
npm run db:migrate
```

With the stock `docker-compose.yml`, the API container migrates each time it starts, so restarting it is enough:

```bash
docker compose restart api
```

With the production Compose file (`deploy/vps/docker-compose.prod.yml`), run the migration yourself:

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
