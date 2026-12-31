# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Git Commits

Do not add Co-Authored-By trailers to git commits.

## Overview

Crawlee Cloud is a self-hosted, open-source platform for running Apify Actors on your own infrastructure. It provides an Apify-compatible API (v2) that allows existing Actor code to run without modifications by simply changing the `APIFY_API_BASE_URL` environment variable.

## Repository Structure

This is a monorepo managed with npm workspaces and Turborepo:

- `packages/api` - Fastify-based REST API server (Apify v2 compatible)
- `packages/runner` - Docker container orchestrator that polls and executes Actor runs
- `packages/dashboard` - Next.js web UI for monitoring and management
- `packages/cli` - Command-line tool for deploying and running Actors
- `packages/contract` - `@crawlee-cloud/contract`: the Apify v2 request schemas (Zod) and pure helpers, shared with any other server that implements the same API. Runtime-neutral: no Node built-ins (its tsconfig has no Node types). Published to npm with each `v*` release by `publish-cli.yml` (zod is a peer dependency; the first version is published by hand, see its README)
- `packages/runner-protocol` - `@crawlee-cloud/runner-protocol`: the runner protocol v2 server-side state machine (`step(state, message, now) → { state, effects }`: runs, leases with epochs, timers as effects, `LOST`, drain) plus pure runner-side guards. Pure and runtime-neutral (no Node types, no dependencies, no clock or I/O); hosts own persistence, sockets and timers. Used by `packages/runner-v2`; the API in this repo does not host it yet, and `packages/runner` does not use it. Published to npm with each `v*` release by `publish-cli.yml`, like the contract (the first version is published by hand, see its README)
- `packages/runner-v2` - `@crawlee-cloud/runner-v2` (private, not published): the runner for protocol v2. Enrolls once with a one-time token and keeps one outbound signed WebSocket; no database or Redis access. Executes nothing unless `RUNNER_SLOTS` is above 0, and needs a host that speaks the protocol, so it does not work against this repo's API yet and is not in the Compose or deploy files (image: `docker/Dockerfile.runner-v2`). Optional per-run API shim (`src/shim/`), dataset segment uploads (`src/segments/`), the owner's own S3 bucket (`src/bucket/`) and proxy gateway (`src/proxy/`). `packages/runner` stays the production runner. See its README
- `packages/contract-suite` - private HTTP contract suite: scenarios run with the real `apify-client` against any Apify-compatible base URL (`CONTRACT_BASE_URL`), compared to golden answers recorded from real Apify (`npm run record`, needs `APIFY_TOKEN`; never in CI). `npm test` there runs only its unit tests; the suite runs via `npm run contract`, and in CI as the allowed-to-fail `contract-suite` job. See its README

## Commands

### Development

```bash
# Install dependencies
npm install

# Build all packages
npm run build

# Run API server in dev mode (with watch)
npm run dev

# Run specific package in dev mode
npm run dev --workspace=@crawlee-cloud/api
npm run dev --workspace=@crawlee-cloud/runner
npm run dev --workspace=@crawlee-cloud/dashboard
```

### Testing & Quality

```bash
# Run all tests (turbo runs each package's vitest config; root `npx vitest run` uses `test.projects`)
npm test

# Run tests for specific package
npm test --workspace=@crawlee-cloud/api

# Type checking across all packages
npm run typecheck

# Linting
npm run lint
npm run lint:fix
```

### Database

```bash
# Run migrations (creates/updates PostgreSQL schema)
npm run db:migrate

# Or run directly in API package
npm run db:migrate --workspace=@crawlee-cloud/api
```

### Security

```bash
# Run npm audit for vulnerabilities
npm run security:audit

# Validate environment config for insecure defaults
npm run security:validate-config
```

### Docker Infrastructure

```bash
# Start dev infrastructure (PostgreSQL, Redis, MinIO)
npm run docker:dev

# Stop all containers
npm run docker:down
```

### CLI Development

```bash
# Run CLI in development
npm run dev --workspace=@crawlee-cloud/cli

# Example CLI commands
cd packages/cli
npm run dev -- login
npm run dev -- push my-actor
npm run dev -- run my-actor
```

## Architecture

### Core Flow

1. **API Server** (`packages/api`) receives Actor run requests via REST endpoints
2. Creates run record in PostgreSQL with `READY` status
3. Publishes notification to Redis (`run:new` channel)
4. **Runner** (`packages/runner`) polls/receives notification
5. Runner pulls run from database, spawns Docker container with Actor environment
6. Actor executes using Apify SDK, storing data via API endpoints
7. Runner updates run status to `SUCCEEDED`, `FAILED`, or `TIMED-OUT`
8. Optional webhooks are triggered on completion

### API Server (packages/api)

Built with Fastify, implements Apify v2 API endpoints:

- **Routes** (`src/routes/`) - Organized by resource type:
  - `actors.ts` - Actor CRUD and metadata
  - `runs.ts` - Run lifecycle management
  - `datasets.ts` - Dataset storage (items stored in S3, metadata in PostgreSQL)
  - `key-value-stores.ts` - Key-value storage (values in S3, metadata in PostgreSQL)
  - `request-queues.ts` - Request queue operations (requests in PostgreSQL with distributed locking)
  - `logs.ts` - Run logs (stored in Redis)
  - `auth.ts` - User authentication (JWT-based)
  - `registry.ts` - Actor version/build management
  - `users.ts` - User management
  - `webhooks.ts` - Webhook CRUD, deliveries, and test dispatch
  - `schedules.ts` - Cron-based scheduled runs
  - `scaler.ts` - Autoscaler status (admin-only)
  - `system.ts` - System info and retention status (admin-only)
  - `store.ts` - `GET /v2/store`: searches the caller's own actors (there is no public store)
  - `not-found.ts` - 404 envelope for unknown routes (`page-not-found`, deliberately not `record-not-found`)

- **Validation Schemas** (`packages/contract/src/schemas/`, imported from `@crawlee-cloud/contract`) - Zod schemas for request validation:
  - `actors.ts` - Actor create/update/run schemas
  - `datasets.ts` - Dataset create schema
  - `key-value-stores.ts` - KV store create schema
  - `request-queues.ts` - Queue create, add request, batch add, update request schemas
  - `runs.ts` - Run update schema
  - `registry.ts`, `schedules.ts`, `store.ts`, `users.ts`, `webhooks.ts` - schemas for the matching routes
  - `common.ts` - shared pieces

- **Configuration** (`src/`):
  - `config.ts` - Typed configuration with dev defaults and production enforcement
  - `config-validator.ts` - Security validation at startup (weak secrets, insecure defaults, CORS)
  - `http-setup.ts` - Shared CORS, compression, content-type parsers, error handler, and body limit (`configureHttp()`; production and the integration test app both use it)

- **Platform Services** (`src/`):
  - `scheduler.ts` - Cron tick loop that dispatches scheduled runs
  - `retention.ts` - Data retention/cleanup job (tombstones, configurable via `RETENTION_*`)
  - `scaler/` - Runner autoscaler with pluggable cloud providers (`providers/`)
  - `metrics.ts` - Prometheus metrics (`/metrics`, admin-only unless `METRICS_PUBLIC=true`)
  - `health.ts` - Liveness/readiness probes (`/health/live`, `/health/ready`)
  - `lib/run-cost.ts` - Compute-unit cost attribution for runs
  - `lib/safe-http.ts` - SSRF-safe outbound HTTP for user-supplied URLs (webhook test dispatch); BYTE-IDENTICAL copy of the runner's `safe-http.ts`, enforced by a test in each package
  - `lib/run-body.ts` - Run-start body parsing (Apify contract plus the permanent legacy wrapper)
  - `lib/resolve-actor.ts` - Actor lookup for every `:actorId` route (ID, name, `username~name`)
  - `lib/image-policy.ts` / `lib/image-ownership.ts` - Actor image ownership rule and its database side; `image-policy.ts` is IDENTICAL to the runner's copy, keep in sync
  - `lib/public-urls.ts` - `consoleUrl` / `recordPublicUrl` fields that `apify-client` 3 validates
  - `webhooks/apply-template.ts` - Apify-compatible webhook payload templating (kept in sync with the runner's copy)

- **Storage Layer** (`src/storage/`):
  - `s3.ts` - S3-compatible object storage (MinIO, AWS S3, etc.)
  - `redis.ts` - Redis for caching, queues, and logs

- **Database** (`src/db/`):
  - `index.ts` - PostgreSQL connection pool
  - `migrate.ts` - Schema migrations (idempotent SQL)

- **Authentication** (`src/auth/`):
  - JWT-based auth with API keys stored in PostgreSQL
  - `middleware.ts` - Auth middleware for protected routes

### Runner (packages/runner)

Docker orchestration service:

- **Queue Processing** (`src/queue.ts`):
  - Polls PostgreSQL for runs with `READY` status using `FOR UPDATE SKIP LOCKED`
  - Subscribes to Redis `run:new` channel for instant notifications
  - Processes runs concurrently (configurable via `MAX_CONCURRENT_RUNS`)
  - Handles webhook triggers on run completion

- **Docker Execution** (`src/docker.ts`):
  - Uses `dockerode` library to spawn containers
  - Injects Apify SDK environment variables (`APIFY_TOKEN`, `APIFY_API_BASE_URL`, etc.)
  - Streams logs to Redis during execution
  - Enforces memory limits and timeouts
  - Merges env vars: base env < actor env (from actor.json) < runtime env (from CLI `-e` flag); reserved platform vars (`APIFY_*` except a small allowlist, some `CRAWLEE_*`) can't be overridden (`mergeActorEnv`)
  - Gives each container a per-run token (`run-token.ts`, `run_tokens` table) instead of the runner's own key

- **Supporting Modules** (`src/`):
  - `heartbeat.ts` - Publishes runner metrics to Redis every 30s (`runner:heartbeat:{runnerId}`, TTL 90s)
  - `proxy-resolver.ts` / `proxy-crypto.ts` - Three-tier proxy resolution (actor → user → platform) with AES-256-GCM credential decryption (`PROXY_ENCRYPTION_KEY`, required in production)
  - `webhook-template.ts` - Webhook payload templating + retry processor (KEEP-IN-SYNC copy of the API's `webhooks/apply-template.ts`)
  - `safe-http.ts` - SSRF-safe outbound HTTP used for every webhook delivery (DNS resolved once, every address checked, connection pinned to the checked IP, manual redirects re-checked per hop, timeout + body cap). Byte-identical to the API's `lib/safe-http.ts`; the shared vectors live in `test/safe-http.suite.ts`
  - `image-guard.ts` / `image-policy.ts` - Re-check image ownership at claim time and decide how the image is fetched
  - `registry-auth.ts` - Registry credentials for pulls (`IMAGE_REGISTRY*`, then Docker config and credential helpers)
  - `startup-checks.ts` - Refuses to start on invalid platform settings (keep in sync with `assertPlatformConfig()` in the API's `config-validator.ts`)
  - `client-errors.ts` - Keeps dropped Postgres/Redis connections from crashing the runner
  - `wait.ts` - Readiness/wait helpers

### Database Schema

Key tables (see `packages/api/src/db/migrate.ts`):

- `actors` - Actor definitions with versioning
- `runs` - Run metadata and status
- `datasets` - Dataset metadata (items in S3)
- `key_value_stores` - KV store metadata (values in S3)
- `request_queues` - Queue metadata
- `requests` - Individual queue requests with distributed locking (`locked_until`, `locked_by`)
- `actor_versions` - Docker image versions
- `actor_builds` - Build history
- `users` - User accounts
- `api_keys` - API authentication keys
- `webhooks` - Event webhooks
- `webhook_deliveries` - Webhook delivery attempts and retry state
- `schedules` - Cron schedules for actor runs
- `retention_tombstones` - Markers for retention-deleted resources
- `run_tokens` - Per-run container tokens (SHA-256 only)
- `image_repository_owners` - Which users own which Actor image repository

### CLI (packages/cli)

Commands:

- `login` - Authenticate with platform
- `push` - Package and upload Actor (name always comes from `.actor/actor.json`; no positional arg)
- `run` - Start Actor run
- `call` - Run Actor and wait for completion
- `logs` - Stream real-time logs
- `init` - Initialize a new Actor project
- `dev` - Run Actor locally in development mode
- `status` - Show platform and Actor status
- `list` (alias `ls`) - List actors and runs
- `info` - Show current profile/connection info
- `profile` - Manage named auth profiles (`list`/`use`/`rm`)
- `migrate` - Copy resources to another Apify-compatible API (`--dry-run` plans, `--yes` writes)

Configuration stored in `~/.crawlee-cloud/config.json`

## Configuration

Environment variables are defined in `.env.example` (basic) and `.env.secure.example` (security-focused). Key variables:

- `DATABASE_URL` - PostgreSQL connection string
- `REDIS_URL` - Redis connection string
- `S3_ENDPOINT`, `S3_ACCESS_KEY`, `S3_SECRET_KEY`, `S3_BUCKET` - S3-compatible storage
- `API_SECRET` - Internal API authentication
- `ADMIN_EMAIL`, `ADMIN_PASSWORD` - Initial admin user setup
- `PORT` - API server port (default: 3000)

## Development Patterns

### Adding New API Endpoints

1. Create the Zod validation schema in `packages/contract/src/schemas/` and export it from `packages/contract/src/index.ts`
2. Create route handler in `packages/api/src/routes/`, importing the schema
3. Register the route plugin in `registerV2Routes()` (`packages/api/src/routes/index.ts`) with the `/v2` prefix — production and the integration test app both use it
4. Follow Apify API response format for compatibility

### Database Changes

1. Update schema in `packages/api/src/db/migrate.ts`
2. Run `npm run db:migrate` to apply changes
3. Schema is idempotent (uses `IF NOT EXISTS`)

### Testing

Tests use Vitest with workspace configuration:

- API tests located in `packages/api/test/`
- Each test file mocks the auth middleware with `vi.mock` before route imports
- Integration tests may require Docker infrastructure

### Type Safety

- TypeScript strict mode enabled
- ESLint with `typescript-eslint` recommended rules
- Some rules relaxed for practical development (see `eslint.config.mjs`)
- Use `@typescript-eslint/consistent-type-imports` for type-only imports

## Apify SDK Compatibility

Actors use standard Apify SDK with environment variable overrides:

- `APIFY_API_BASE_URL` - Points to local API server
- `APIFY_TOKEN` - Per-run token (`cpr_`): acts as the run's owner, limited to actor routes, valid only while the run is RUNNING (see `packages/api/src/auth/run-tokens.ts`)
- `APIFY_ACTOR_RUN_ID` - Current run ID
- `APIFY_DEFAULT_DATASET_ID` - Default dataset for `Actor.pushData()`
- `APIFY_DEFAULT_KEY_VALUE_STORE_ID` - Default KV store
- `APIFY_DEFAULT_REQUEST_QUEUE_ID` - Default request queue

## Key Implementation Details

### Request Queue Locking

Request queues use PostgreSQL row-level locking for distributed crawling:

- `locked_until` timestamp prevents multiple workers from processing same request
- `locked_by` tracks which worker holds the lock
- `FOR UPDATE SKIP LOCKED` prevents deadlocks

### Deduplication

Request deduplication via unique constraint on `(queue_id, unique_key)`:

- `unique_key` is hash of URL + method + other parameters
- Prevents duplicate requests in queue automatically

### Storage Architecture

Hybrid storage model:

- Metadata in PostgreSQL (fast queries, transactions)
- Large objects in S3 (scalable, cost-effective)
- Logs in Redis (fast writes, automatic expiration)

### ID Generation

Uses short, human-friendly IDs (nanoid, 21 chars) instead of UUIDs, matching Apify's style.
