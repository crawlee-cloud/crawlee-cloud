# Deploy Crawlee Cloud

Choose your deployment method:

## One-Click Deploy (PaaS) — Two Steps

**Step 1:** Deploy API + Dashboard + managed databases with one click:

| Provider     | Deploy                                                                                                                                                                               | Notes                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------- |
| Railway      | [![Deploy on Railway](https://railway.app/button.svg)](https://railway.app/new/template?template=https://github.com/crawlee-cloud/crawlee-cloud&referralCode=crawlee)                | References PostgreSQL + Redis plugins — add them in the Railway dashboard. |
| Render       | [![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/crawlee-cloud/crawlee-cloud)                          | Free tier available.                                                       |
| DigitalOcean | [![Deploy to DO](https://www.deploytodo.com/do-btn-blue.svg)](https://cloud.digitalocean.com/apps/new?repo=https://github.com/crawlee-cloud/crawlee-cloud/tree/main&refcode=crawlee) | Managed PostgreSQL + Redis.                                                |

> **Railway:** the template references `${{Postgres.*}}` / `${{Redis.*}}` variables from Railway's database plugins — the file itself does not provision them, so add the PostgreSQL and Redis plugins in the Railway dashboard before deploying.
>
> **Render:** the blueprint asks for two values at deploy time. `PROXY_ENCRYPTION_KEY` must be exactly 64 hex characters (`openssl rand -hex 32`); Render's generated values are base64, which the API refuses, so it cannot be generated for you. `CORS_ORIGINS` is the dashboard's URL (e.g. `https://crawlee-dashboard.onrender.com`). The S3 credentials, `API_SECRET` and `ADMIN_PASSWORD` are generated.
>
> **Both (Railway, Render):** the API runs its database migrations before it starts, and its health check is `/health/ready`, so a deploy goes green only once PostgreSQL, Redis and the bundled MinIO answer. Neither blueprint has been through a real deploy yet (see the "not yet verified" status in the main README). Keep the `PROXY_ENCRYPTION_KEY` value (on Railway it is generated: copy it from the API service's variables): the Runner in Step 2 needs the same one.

> **DigitalOcean:** the deploy form asks for two secrets the API will not start without: `API_SECRET` (32 or more characters) and `PROXY_ENCRYPTION_KEY` (exactly 64 hex characters; generate one with `openssl rand -hex 32`). Keep the `PROXY_ENCRYPTION_KEY` value: the Runner in Step 2 needs the same one.

**Step 2:** Connect a Runner on a small VPS (the template uses a $12/mo 2 GB Droplet) so Actors can execute. See [Connecting a Runner](#connecting-a-runner-required-for-paas-deployments) below.

> **Why two steps?** The Runner needs Docker socket access to spawn Actor containers, which PaaS platforms don't provide. A small VPS (2 GB RAM, about $12/month) handles this.

## DigitalOcean (Automated Full Stack)

Deploys the entire stack with a single script: API + Dashboard on App Platform, Runner on a Droplet, managed PostgreSQL and Redis clusters.

### Prerequisites

- [doctl](https://docs.digitalocean.com/reference/doctl/how-to/install/) installed and authenticated (`doctl auth init`)
- An SSH key added to your DO account

### Deploy

```bash
git clone https://github.com/crawlee-cloud/crawlee-cloud.git
cd crawlee-cloud
bash deploy/digitalocean/setup.sh
```

The script will:

1. Create a managed PostgreSQL cluster (`crawlee-cloud-db`)
2. Create a managed Redis/Valkey cluster (`crawlee-cloud-redis`)
3. Deploy API + Dashboard on App Platform (auto-runs migrations)
4. Create a Runner Droplet with Docker pre-installed
5. Configure the Runner with database/Redis connection strings
6. Print admin credentials, URLs, and management commands

### Cost

| Component                    | Size                              | Monthly       |
| ---------------------------- | --------------------------------- | ------------- |
| App Platform: API            | `apps-s-1vcpu-2gb` (1 vCPU, 2 GB) | $25.00        |
| App Platform: Dashboard      | `apps-s-1vcpu-2gb` (1 vCPU, 2 GB) | $25.00        |
| PostgreSQL (managed, 1 node) | `db-s-1vcpu-1gb`                  | $15.15        |
| Valkey (managed, 1 node)     | `db-s-1vcpu-1gb`                  | $15.00        |
| Runner Droplet               | `s-1vcpu-2gb`                     | $12.00        |
| Spaces (S3 object storage)   | 250 GB included                   | $5.00         |
| **Total**                    |                                   | **$97.15/mo** |

Prices from DigitalOcean's catalogue (`doctl apps tier instance-size list`, `doctl compute size list`), checked 2026-12-03; they exclude bandwidth overage and backups. The App Platform services can autoscale: each extra API instance adds $25/mo. The older `basic-s` size ($20) is marked for deprecation by DigitalOcean and can't run more than one instance. DigitalOcean's catalogue flags every current `apps-*` size as `feature_preview`; that is the current lineup, not an opt-in beta. To use another size (for example `apps-s-1vcpu-1gb` at $12 for the lightly used dashboard), change `instance_size_slug` for the service in all three specs: `.do/deploy.template.yaml` (api and dashboard), `deploy/digitalocean/app.yaml` (api and dashboard) and the spec in `deploy/digitalocean/setup.sh` (api and dashboard). `packages/api/test/deploy-configs.test.ts` pins the sizes in this table, so update it and the table with them.

### Architecture

```
                    DigitalOcean App Platform
                   ┌─────────────────────────┐
  Users ──────────>│  API        Dashboard   │
                   │  (Fastify)  (Next.js)   │
                   └────────┬────────────────┘
                            │
              ┌─────────────┼─────────────┐
              v             v             v
         PostgreSQL      Redis       DO Spaces
         (managed)     (Valkey)      (S3 storage)
              ^             ^
              │             │
                   ┌────────┴────────┐
                   │  Runner Droplet │
                   │  (Docker host)  │
                   └─────────────────┘
```

### Note on S3 Storage

The setup script configures placeholder values for S3. After deployment, create a [DO Spaces](https://cloud.digitalocean.com/spaces) bucket and update the `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` in the App Platform dashboard.

## Full Stack on VPS

Deploys everything (API + Dashboard + Runner + databases) on a single VPS with automatic HTTPS via Caddy.

### Requirements

- Ubuntu 22.04+ VPS (DigitalOcean Droplet, Hetzner, Linode, etc.)
- A domain name pointed to your server's IP
- Ports 80 and 443 open

### Deploy

SSH into your server and run:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/crawlee-cloud/crawlee-cloud/main/deploy/vps/deploy.sh)
```

Or clone and run manually:

```bash
git clone https://github.com/crawlee-cloud/crawlee-cloud.git
cd crawlee-cloud
bash deploy/vps/deploy.sh
```

The script will:

1. Prompt for your domain and admin email
2. Install Docker (if needed)
3. Generate all secrets automatically
4. Start all services with Caddy for auto-HTTPS
5. Print your admin credentials and URLs

### DNS Setup

Point these DNS records to your server's IP:

- `crawlee.yourdomain.com` (A record) - API
- `dashboard.crawlee.yourdomain.com` (A record) - Dashboard

Caddy will automatically provision HTTPS certificates via Let's Encrypt once DNS is active.

### Management

```bash
cd /opt/crawlee-cloud/deploy/vps

# View logs
docker compose -f docker-compose.prod.yml logs -f

# Restart
docker compose -f docker-compose.prod.yml restart

# Stop
docker compose -f docker-compose.prod.yml down

# Update: migrate with the new image, then restart on it. Chained with &&
# so a failed migration does not replace the running API.
cd /opt/crawlee-cloud && git pull && cd deploy/vps \
  && docker compose -f docker-compose.prod.yml run --rm --build api node packages/api/dist/db/migrate.js \
  && docker compose -f docker-compose.prod.yml up -d --build --remove-orphans
```

> **Before the first update after v1.7.0:** `deploy/vps/.env` must contain `PROXY_ENCRYPTION_KEY` (exactly 64 hex characters). The API and the Runner do not start in production without it, and an `.env` written by an older installer does not have it. Check with `grep -cE '^[[:space:]]*(export[[:space:]]+)?PROXY_ENCRYPTION_KEY[[:space:]]*=' /opt/crawlee-cloud/deploy/vps/.env`. If it prints `0`, add one line, `PROXY_ENCRYPTION_KEY=<value>`, using the key your install already runs with if you set one by hand, or a new one from `openssl rand -hex 32` otherwise. Re-running `deploy.sh` does this for you and keeps the rest of `.env` as it is. Never change the key once proxy passwords are stored: they are encrypted with it.

## Connecting a Runner (required for PaaS deployments)

PaaS platforms (Railway, Render, DO) can't run Actors because they don't provide Docker socket access. You need a separate Runner on a small VPS (a 2 GB DigitalOcean Droplet at $12/month or a comparable Hetzner server is enough).

### What you need from your PaaS deployment

Before starting, grab these 5 values from your PaaS dashboard:

| Value                    | Where to find it                                                                                                                                                                                                                                                                                                                              |
| ------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **API URL**              | Your deployed API service URL (e.g. `https://crawlee-api-production.up.railway.app`)                                                                                                                                                                                                                                                          |
| **API Secret**           | The `API_SECRET` environment variable in your API service                                                                                                                                                                                                                                                                                     |
| **Database URL**         | The `DATABASE_URL` from your managed PostgreSQL addon                                                                                                                                                                                                                                                                                         |
| **Redis URL**            | The `REDIS_URL` from your managed Redis addon                                                                                                                                                                                                                                                                                                 |
| **Proxy encryption key** | The `PROXY_ENCRYPTION_KEY` environment variable in your API service. The Runner must use the same value. It only checks at startup that the key is set and is 64 hex characters, so a different key is not caught there: proxy passwords fail to decrypt and runs start without their proxy (logged as `[proxy-resolver] Failed to decrypt`). |

### Quick setup (recommended)

SSH into your VPS and run:

```bash
bash <(curl -fsSL https://raw.githubusercontent.com/crawlee-cloud/crawlee-cloud/main/deploy/runner/deploy-runner.sh)
```

The script will prompt for the 5 values above, install Docker if needed, and start the Runner.

### Manual setup

If you prefer to set things up manually:

```bash
git clone https://github.com/crawlee-cloud/crawlee-cloud.git
cd crawlee-cloud
bash deploy/runner/deploy-runner.sh
```

### Verifying the connection

Once the Runner is running, you should see it picking up jobs:

```bash
cd /opt/crawlee-cloud-runner/deploy/runner
docker compose -f docker-compose.runner.yml logs -f
```

Try starting an Actor run from the Dashboard or API — you should see the Runner pick it up within seconds.

### Runner management

```bash
cd /opt/crawlee-cloud-runner/deploy/runner

# View logs
docker compose -f docker-compose.runner.yml logs -f

# Stop
docker compose -f docker-compose.runner.yml down

# Update
cd /opt/crawlee-cloud-runner && git pull
cd deploy/runner && docker compose -f docker-compose.runner.yml up -d --build
```
