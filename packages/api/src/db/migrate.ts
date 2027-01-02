/**
 * Database schema for Crawlee Platform.
 *
 * Uses short, human-friendly IDs (Apify-style) instead of UUIDs.
 * Run this migration with: npm run db:migrate
 */

import { pool } from './index.js';
import { migrateImageOwnership } from '../lib/image-ownership.js';

export const schema = `
-- Datasets
CREATE TABLE IF NOT EXISTS datasets (
  id VARCHAR(21) PRIMARY KEY,
  name TEXT UNIQUE,
  user_id VARCHAR(21),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  modified_at TIMESTAMPTZ DEFAULT NOW(),
  accessed_at TIMESTAMPTZ DEFAULT NOW(),
  item_count INTEGER DEFAULT 0
);

-- Key-Value Stores
CREATE TABLE IF NOT EXISTS key_value_stores (
  id VARCHAR(21) PRIMARY KEY,
  name TEXT UNIQUE,
  user_id VARCHAR(21),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  modified_at TIMESTAMPTZ DEFAULT NOW(),
  accessed_at TIMESTAMPTZ DEFAULT NOW()
);

-- Request Queues (metadata only, requests in separate table)
CREATE TABLE IF NOT EXISTS request_queues (
  id VARCHAR(21) PRIMARY KEY,
  name TEXT UNIQUE,
  user_id VARCHAR(21),
  created_at TIMESTAMPTZ DEFAULT NOW(),
  modified_at TIMESTAMPTZ DEFAULT NOW(),
  accessed_at TIMESTAMPTZ DEFAULT NOW(),
  total_request_count INTEGER DEFAULT 0,
  handled_request_count INTEGER DEFAULT 0,
  pending_request_count INTEGER DEFAULT 0,
  had_multiple_clients BOOLEAN DEFAULT FALSE
);

-- Individual requests in request queues
CREATE TABLE IF NOT EXISTS requests (
  id VARCHAR(21) PRIMARY KEY,
  queue_id VARCHAR(21) NOT NULL REFERENCES request_queues(id) ON DELETE CASCADE,
  unique_key TEXT NOT NULL,
  url TEXT NOT NULL,
  method TEXT DEFAULT 'GET',
  payload TEXT,
  retry_count INTEGER DEFAULT 0,
  no_retry BOOLEAN DEFAULT FALSE,
  error_messages TEXT[],
  headers JSONB,
  user_data JSONB,
  handled_at TIMESTAMPTZ,
  order_no BIGSERIAL,
  
  -- Request locking for distributed crawling
  locked_until TIMESTAMPTZ,
  locked_by TEXT,
  
  -- Deduplication constraint
  UNIQUE(queue_id, unique_key)
);

-- Index for fast head queries (pending, not locked, ordered)
CREATE INDEX IF NOT EXISTS idx_requests_pending ON requests (queue_id, order_no)
  WHERE handled_at IS NULL;

-- Covers the two COUNT aggregates inside POST /head/lock that filter by
-- (queue_id, locked_until). Without this, those scan the queue's slice of
-- requests for every poll cycle — fine on day 1, painful as the table grows
-- under sustained crawls. Partial on handled_at IS NULL because handled rows
-- are never re-locked.
CREATE INDEX IF NOT EXISTS idx_requests_locked
  ON requests (queue_id, locked_until)
  WHERE handled_at IS NULL;

-- Actors
CREATE TABLE IF NOT EXISTS actors (
  id VARCHAR(21) PRIMARY KEY,
  name TEXT NOT NULL,
  user_id VARCHAR(21),
  title TEXT,
  description TEXT,
  default_run_options JSONB,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  modified_at TIMESTAMPTZ DEFAULT NOW(),
  current_version_id VARCHAR(21),
  
  UNIQUE(user_id, name)
);

-- Actor runs
CREATE TABLE IF NOT EXISTS runs (
  id VARCHAR(21) PRIMARY KEY,
  actor_id VARCHAR(21) REFERENCES actors(id),
  user_id VARCHAR(21),
  status TEXT DEFAULT 'READY',
  status_message TEXT,
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  
  -- Default storage IDs for this run
  default_dataset_id VARCHAR(21) REFERENCES datasets(id),
  default_key_value_store_id VARCHAR(21) REFERENCES key_value_stores(id),
  default_request_queue_id VARCHAR(21) REFERENCES request_queues(id),
  
  -- Run options
  timeout_secs INTEGER DEFAULT 3600,
  memory_mbytes INTEGER DEFAULT 1024,
  
  -- Container info
  container_url TEXT,
  
  -- Build info (Apify compatibility)
  build_id VARCHAR(21),
  build_number TEXT,
  exit_code INTEGER,
  
  -- Run stats (computed values)
  stats_json JSONB,
  
  created_at TIMESTAMPTZ DEFAULT NOW(),
  modified_at TIMESTAMPTZ DEFAULT NOW()
);

-- Runs list/triage indexes. Without these, the dashboard's runs page does
-- a seq scan over the entire table on every load — at 280 runs/day that's
-- thousands of rows per month per user. Composite indexes are ordered to
-- match the GET /v2/actor-runs query: WHERE user_id = ? AND ... ORDER BY created_at DESC.
CREATE INDEX IF NOT EXISTS idx_runs_user_created
  ON runs(user_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_user_status_created
  ON runs(user_id, status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_runs_user_actor_created
  ON runs(user_id, actor_id, created_at DESC);

-- Webhooks
CREATE TABLE IF NOT EXISTS webhooks (
  id VARCHAR(21) PRIMARY KEY,
  user_id VARCHAR(21),
  event_types TEXT[] NOT NULL,
  request_url TEXT NOT NULL,
  payload_template TEXT,
  is_enabled BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW()
);

-- Users
CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(21) PRIMARY KEY,
  email TEXT UNIQUE NOT NULL,
  password_hash TEXT NOT NULL,
  name TEXT,
  role TEXT DEFAULT 'user',
  created_at TIMESTAMPTZ DEFAULT NOW(),
  modified_at TIMESTAMPTZ DEFAULT NOW()
);

-- API Keys
CREATE TABLE IF NOT EXISTS api_keys (
  id VARCHAR(21) PRIMARY KEY,
  user_id VARCHAR(21) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  key_preview TEXT,
  is_active BOOLEAN DEFAULT TRUE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  last_used_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_api_keys_user ON api_keys(user_id);

-- Actor Versions (Docker images)
CREATE TABLE IF NOT EXISTS actor_versions (
  id VARCHAR(21) PRIMARY KEY,
  actor_id VARCHAR(21) NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  version_number TEXT NOT NULL,
  source_type TEXT DEFAULT 'GIT_REPO', -- GIT_REPO, TARBALL, GITHUB_GIST
  source_url TEXT,
  dockerfile TEXT,
  build_tag TEXT,
  env_vars JSONB,
  is_deprecated BOOLEAN DEFAULT FALSE,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  
  -- Each actor can only have one of each version number
  UNIQUE(actor_id, version_number)
);

-- A given build_tag (e.g. "latest", "beta") may only point at ONE version
-- per actor at a time. A partial index excludes NULL tags (untagged
-- versions are normal) but enforces uniqueness for any actively-set tag.
-- This is the DB-level invariant that makes "current pointer" semantics
-- ironclad against:
--   (a) concurrent push races where two writers' clear-then-set CTEs
--       interleave and both end up holding the tag,
--   (b) any code path that bypasses findOrCreateActorVersion and writes
--       build_tag directly (e.g. the POST /v2/acts/:id/versions route).
CREATE UNIQUE INDEX IF NOT EXISTS idx_actor_versions_actor_tag
  ON actor_versions(actor_id, build_tag) WHERE build_tag IS NOT NULL;

-- Actor Builds (build history)
CREATE TABLE IF NOT EXISTS actor_builds (
  id VARCHAR(21) PRIMARY KEY,
  actor_id VARCHAR(21) NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  version_id VARCHAR(21) REFERENCES actor_versions(id) ON DELETE SET NULL,
  status TEXT DEFAULT 'READY', -- READY, RUNNING, SUCCEEDED, FAILED
  started_at TIMESTAMPTZ,
  finished_at TIMESTAMPTZ,
  
  -- Docker image info
  image_name TEXT,
  image_digest TEXT,
  image_size_bytes BIGINT,
  
  -- Build logs stored in Redis (logs:<buildId>)
  log_count INTEGER DEFAULT 0,
  
  -- Git info
  git_branch TEXT,
  git_commit TEXT,
  
  created_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_actor_versions_actor ON actor_versions(actor_id);
CREATE INDEX IF NOT EXISTS idx_actor_builds_actor ON actor_builds(actor_id);

-- Add foreign key for current_version_id in actors
ALTER TABLE actors DROP CONSTRAINT IF EXISTS actors_current_version_id_fkey;
ALTER TABLE actors ADD CONSTRAINT actors_current_version_id_fkey
  FOREIGN KEY (current_version_id) REFERENCES actor_versions(id);

-- Schedules (cron jobs)
CREATE TABLE IF NOT EXISTS schedules (
  id VARCHAR(21) PRIMARY KEY,
  user_id VARCHAR(21) REFERENCES users(id) ON DELETE CASCADE,
  actor_id VARCHAR(21) NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  cron_expression TEXT NOT NULL,
  timezone TEXT DEFAULT 'UTC',
  is_enabled BOOLEAN DEFAULT TRUE,
  input JSONB,
  last_run_at TIMESTAMPTZ,
  next_run_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  modified_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_schedules_user ON schedules(user_id);
CREATE INDEX IF NOT EXISTS idx_schedules_enabled ON schedules(is_enabled) WHERE is_enabled = true;

-- Webhook deliveries (tracking + retry)
CREATE TABLE IF NOT EXISTS webhook_deliveries (
  id VARCHAR(21) PRIMARY KEY,
  webhook_id VARCHAR(21) NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  run_id VARCHAR(21),
  event_type TEXT NOT NULL,
  status TEXT DEFAULT 'PENDING',
  attempt_count INTEGER DEFAULT 0,
  max_attempts INTEGER DEFAULT 5,
  next_retry_at TIMESTAMPTZ,
  response_status INTEGER,
  response_body TEXT,
  created_at TIMESTAMPTZ DEFAULT NOW(),
  finished_at TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_pending
  ON webhook_deliveries(next_retry_at) WHERE status = 'PENDING';
CREATE INDEX IF NOT EXISTS idx_webhook_deliveries_webhook
  ON webhook_deliveries(webhook_id);

-- Captures the rendered JSON body actually sent to the receiver. Distinct
-- from webhooks.payload_template (the configured form with {{placeholders}})
-- because operators triaging "the receiver rejected this" need to see the
-- exact bytes, not the pre-render shape. NULL for legacy deliveries written
-- before this column existed.
ALTER TABLE webhook_deliveries ADD COLUMN IF NOT EXISTS request_body TEXT;

-- Add columns to webhooks table
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS actor_id VARCHAR(21) REFERENCES actors(id) ON DELETE SET NULL;
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS headers JSONB;
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS description TEXT;
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS modified_at TIMESTAMPTZ DEFAULT NOW();
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS run_id VARCHAR(21) REFERENCES runs(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_webhooks_run_id ON webhooks(run_id) WHERE run_id IS NOT NULL;

-- An actor-scoped webhook must go with its actor. The column was created
-- ON DELETE SET NULL, which turned it into a global webhook firing for every
-- run of the user once the actor was deleted. Swap the FK for CASCADE once
-- (no-op when it already cascades). Rows already orphaned by an earlier
-- delete are indistinguishable from global webhooks and are left alone.
DO $$
DECLARE fk text;
BEGIN
  SELECT conname INTO fk FROM pg_constraint
   WHERE conrelid = 'webhooks'::regclass AND contype = 'f'
     AND confrelid = 'actors'::regclass AND confdeltype <> 'c';
  IF fk IS NOT NULL THEN
    EXECUTE format('ALTER TABLE webhooks DROP CONSTRAINT %I', fk);
    ALTER TABLE webhooks ADD CONSTRAINT webhooks_actor_id_fkey
      FOREIGN KEY (actor_id) REFERENCES actors(id) ON DELETE CASCADE;
  END IF;
END $$;

DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_webhooks_scope') THEN
    ALTER TABLE webhooks ADD CONSTRAINT chk_webhooks_scope
      CHECK (NOT (actor_id IS NOT NULL AND run_id IS NOT NULL));
  END IF;
END $$;

-- Add retry columns to actors table
ALTER TABLE actors ADD COLUMN IF NOT EXISTS max_retries INTEGER DEFAULT 0;
ALTER TABLE actors ADD COLUMN IF NOT EXISTS retry_delay_secs INTEGER DEFAULT 60;

-- Add retry/scheduling columns to runs table
ALTER TABLE runs ADD COLUMN IF NOT EXISTS retry_count INTEGER DEFAULT 0;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS origin_run_id VARCHAR(21);
ALTER TABLE runs ADD COLUMN IF NOT EXISTS run_after TIMESTAMPTZ;

-- Apify's run meta.origin (API, SCHEDULER, ACTOR, ...), stamped when the run
-- is created. NULL for older rows and the runner's automatic retries; the
-- API reports those as API (routes/runs.ts formatRun).
ALTER TABLE runs ADD COLUMN IF NOT EXISTS origin TEXT;

-- Run cost attribution (see docs/superpowers/specs/2026-07-15-run-cost-analysis-design.md).
-- Stamped by the runner at claim time (packages/runner/src/queue.ts):
--   runner_id           — runner identity (DO droplet id, hostname fallback)
--   runner_price_hourly — droplet $/hr captured at claim time; NULL when
--                         unknown (local-docker, price lookup failure).
--                         Claim-time capture keeps historical runs accurate
--                         if DO reprices.
--   runner_provider     — 'digitalocean' | 'local-docker'
ALTER TABLE runs ADD COLUMN IF NOT EXISTS runner_id TEXT;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS runner_price_hourly NUMERIC;
ALTER TABLE runs ADD COLUMN IF NOT EXISTS runner_provider TEXT;

-- Peak observed container memory (working set, MB), sampled every 15s by
-- the runner while the container executes (docker.ts, written by the
-- terminal UPDATE in queue.ts). NULL = unmeasured: pre-feature run, run
-- shorter than one sampling tick, or stats-API failures. This is the
-- data source for per-actor memory right-sizing — memory_mbytes limits
-- were operator guesses until it existed (2026-07-16 incident: over- AND
-- under-provisioned actors on the same fleet), and any future
-- reservation/overcommit packing policy starts from these actuals.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS peak_memory_mb INTEGER;

-- Sibling-overlap lookup for GET /v2/actor-runs/:runId/cost:
-- WHERE runner_id = $1 AND started_at < $end AND COALESCE(finished_at, NOW()) > $start
CREATE INDEX IF NOT EXISTS idx_runs_runner_window
  ON runs(runner_id, started_at);

-- Retention slice #3: tombstone audit log for reaped resources.
-- BIGSERIAL diverges from the project-wide VARCHAR(21) nanoid convention
-- because tombstones are operator-internal — never user-referenced, never
-- URL-shared, benefit from monotonic insertion order for time-window queries.
-- user_id has no FK by design: tombstones must outlive users (audit trail).
CREATE TABLE IF NOT EXISTS retention_tombstones (
  id BIGSERIAL PRIMARY KEY,
  resource_kind TEXT NOT NULL CHECK (resource_kind IN
    ('dataset', 'key_value_store', 'request_queue', 'run')),
  resource_id VARCHAR(21) NOT NULL,
  resource_name TEXT,
  user_id VARCHAR(21),
  reason TEXT NOT NULL CHECK (reason IN ('expired-unnamed', 'expired-run')),
  original_created_at TIMESTAMPTZ,
  metadata JSONB,
  deleted_at TIMESTAMPTZ DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS idx_tombstones_deleted_at
  ON retention_tombstones(deleted_at DESC);

-- Retention slice #3: storage referenced by a run becomes NULL when storage
-- is reaped, instead of failing the DELETE. Lets the reaper run runs and
-- storage in either order without coordination.
--
-- Three explicit DROP+ADD migrations because PG auto-named constraints don't
-- support ALTER MODIFY in place. Constraint names follow PG's default
-- pattern: {table}_{column}_fkey.
ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_default_dataset_id_fkey;
ALTER TABLE runs ADD CONSTRAINT runs_default_dataset_id_fkey
  FOREIGN KEY (default_dataset_id) REFERENCES datasets(id) ON DELETE SET NULL;

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_default_key_value_store_id_fkey;
ALTER TABLE runs ADD CONSTRAINT runs_default_key_value_store_id_fkey
  FOREIGN KEY (default_key_value_store_id) REFERENCES key_value_stores(id) ON DELETE SET NULL;

ALTER TABLE runs DROP CONSTRAINT IF EXISTS runs_default_request_queue_id_fkey;
ALTER TABLE runs ADD CONSTRAINT runs_default_request_queue_id_fkey
  FOREIGN KEY (default_request_queue_id) REFERENCES request_queues(id) ON DELETE SET NULL;

-- Retention slice #3: partial indexes matching the reaper's eligibility
-- predicate, so the sweep query is O(eligible) regardless of total table
-- size. Each storage index covers (accessed_at) over rows where name IS NULL;
-- runs covers (finished_at) over rows where finished_at IS NOT NULL.
CREATE INDEX IF NOT EXISTS idx_datasets_unnamed_accessed
  ON datasets(accessed_at) WHERE name IS NULL;
CREATE INDEX IF NOT EXISTS idx_kv_stores_unnamed_accessed
  ON key_value_stores(accessed_at) WHERE name IS NULL;
CREATE INDEX IF NOT EXISTS idx_request_queues_unnamed_accessed
  ON request_queues(accessed_at) WHERE name IS NULL;
CREATE INDEX IF NOT EXISTS idx_runs_finished
  ON runs(finished_at) WHERE finished_at IS NOT NULL;

-- The scaler polls active rows every 30s (status IN ('READY','RUNNING')
-- GROUP BY, plus a RUNNING-row fetch feeding zombie detection), and the
-- runner's claim query filters on status='READY'. Partial over just the
-- active statuses: stays tiny (bounded by maxRunners * runsPerRunner + queue
-- depth) no matter how many terminal rows accumulate, unlike a full
-- runs(status) index which would be ~all SUCCEEDED/FAILED rows.
CREATE INDEX IF NOT EXISTS idx_runs_status_active
  ON runs(status) WHERE status IN ('READY', 'RUNNING');

ALTER TABLE users  ADD COLUMN IF NOT EXISTS proxy_password_encrypted TEXT;
ALTER TABLE actors ADD COLUMN IF NOT EXISTS proxy_password_encrypted TEXT;

-- SHA-256 of the raw API key, for O(1) hot-path lookup. API keys are
-- 256-bit random tokens (not passwords), so an indexed strong hash is a
-- safe primary lookup; the bcrypt key_hash stays as the source of truth
-- and for rows created before this column existed (backfilled lazily on
-- their next successful bcrypt verification). Without this, every
-- request with an unknown key forces an O(active-keys) bcrypt sweep —
-- a CPU-exhaustion vector (PR #59 review).
ALTER TABLE api_keys ADD COLUMN IF NOT EXISTS key_sha256 TEXT;
CREATE INDEX IF NOT EXISTS idx_api_keys_sha256
  ON api_keys(key_sha256) WHERE is_active = TRUE;

-- Username slug (#110): Apify identifies actors as username/name and the
-- Apify MCP server builds tool names from it, so the email cannot serve.
-- Backfill existing rows oldest-first, then enforce NOT NULL.
-- KEEP-IN-SYNC with generateUsername() in src/auth/username.ts: local
-- part, non-[A-Za-z0-9] runs -> '-', lowercase, trim '-', truncate to 26
-- and trim again, fallback 'user'; reserved names count as taken; on
-- collision append -2, -3, ... shortening the base to stay within 30.
ALTER TABLE users ADD COLUMN IF NOT EXISTS username TEXT;
-- Created before the backfill: NULLs don't collide, and the per-candidate
-- existence check below becomes an index lookup.
CREATE UNIQUE INDEX IF NOT EXISTS users_username_key ON users(username);

DO $$
DECLARE
  r RECORD;
  base TEXT;
  suffix TEXT;
  candidate TEXT;
  n INTEGER;
BEGIN
  FOR r IN SELECT id, email FROM users WHERE username IS NULL ORDER BY created_at, id LOOP
    base := lower(regexp_replace(regexp_replace(r.email, '@[^@]*$', ''), '[^A-Za-z0-9]+', '-', 'g'));
    base := rtrim(left(btrim(base, '-'), 26), '-');
    IF base = '' THEN
      base := 'user';
    END IF;
    n := 1;
    LOOP
      IF n = 1 THEN
        candidate := base;
      ELSE
        suffix := '-' || n;
        candidate := rtrim(left(base, 30 - length(suffix)), '-') || suffix;
      END IF;
      EXIT WHEN candidate NOT IN ('me', 'api', 'apify', 'system', 'anonymous', 'crawlee-cloud', 'library')
        AND NOT EXISTS (SELECT 1 FROM users WHERE username = candidate);
      n := n + 1;
    END LOOP;
    UPDATE users SET username = candidate WHERE id = r.id;
  END LOOP;
END $$;

ALTER TABLE users ALTER COLUMN username SET NOT NULL;

-- Actor definition (input schema, README, rest of .actor/actor.json) per
-- build, as Apify exposes it on build.actorDefinition (#112). Per build, not
-- per actor, so rolling back to an older version restores its schema. Up to
-- ~3.5 MB per row (a request is capped at 2 MB serialized in
-- schemas/actors.ts; one that lacks input/readme inherits the stored ones,
-- at most 500 KB + 1 MB): list queries must select explicit columns, not b.*.
ALTER TABLE actor_builds ADD COLUMN IF NOT EXISTS actor_definition JSONB;

-- Build numbers (<version>.<n>, #117) count a version's earlier builds.
CREATE INDEX IF NOT EXISTS idx_actor_builds_version ON actor_builds(version_id, created_at);

-- Run-scoped API tokens. The runner mints one per run when it starts the
-- container (packages/runner/src/run-token.ts) and passes the raw token as
-- APIFY_TOKEN; only its SHA-256 is stored (same convention as
-- api_keys.key_sha256: 256-bit random tokens, so an indexed strong hash is
-- a safe lookup). The API authenticates it as the run's owner, restricted
-- to the routes an actor needs (src/auth/run-tokens.ts), and only while
-- the run is RUNNING and expires_at is in the future. Rows are deleted when
-- the run finishes; the cascades clean up after the retention reaper and
-- user deletion. No UNIQUE on run_id: a resurrected run is claimed again
-- and gets a fresh token.
CREATE TABLE IF NOT EXISTS run_tokens (
  id VARCHAR(21) PRIMARY KEY,
  run_id VARCHAR(21) NOT NULL REFERENCES runs(id) ON DELETE CASCADE,
  user_id VARCHAR(21) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_sha256 TEXT NOT NULL UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  expires_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_run_tokens_run ON run_tokens(run_id);

-- Actor tasks (#148): a saved input and run options for one of the owner's
-- actors, served under /v2/actor-tasks (routes/actor-tasks.ts). Names are
-- unique per user, like actor names, because a task is addressed as
-- username~name. A task goes with its actor (CASCADE); its runs stay.
-- options and input are never NULL: {} when none is set.
CREATE TABLE IF NOT EXISTS actor_tasks (
  id VARCHAR(21) PRIMARY KEY,
  user_id VARCHAR(21) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  actor_id VARCHAR(21) NOT NULL REFERENCES actors(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  title TEXT,
  description TEXT,
  options JSONB NOT NULL DEFAULT '{}'::jsonb,
  input JSONB NOT NULL DEFAULT '{}'::jsonb,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  modified_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  UNIQUE(user_id, name)
);
CREATE INDEX IF NOT EXISTS idx_actor_tasks_actor ON actor_tasks(actor_id);

-- The task a run was started from (Apify's run.actorTaskId); NULL for a run
-- started from the actor directly. No FK on purpose: a run keeps naming
-- its task after the task is deleted, as on Apify, and deleting a task
-- then needs no UPDATE over its whole run history. The partial index
-- serves a task's run list and its runs/last, like
-- idx_runs_user_actor_created does for actors.
ALTER TABLE runs ADD COLUMN IF NOT EXISTS actor_task_id VARCHAR(21);
CREATE INDEX IF NOT EXISTS idx_runs_user_task_created
  ON runs(user_id, actor_task_id, created_at DESC) WHERE actor_task_id IS NOT NULL;

-- Task-scoped webhooks (Apify condition.actorTaskId): fire only for runs
-- started from that task, and go with it. At most one scope per webhook.
ALTER TABLE webhooks ADD COLUMN IF NOT EXISTS actor_task_id VARCHAR(21)
  REFERENCES actor_tasks(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_webhooks_actor_task_id
  ON webhooks(actor_task_id) WHERE actor_task_id IS NOT NULL;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'chk_webhooks_task_scope') THEN
    ALTER TABLE webhooks ADD CONSTRAINT chk_webhooks_task_scope
      CHECK (actor_task_id IS NULL OR (actor_id IS NULL AND run_id IS NULL));
  END IF;
END $$;

-- Schedules that run a task (Apify action RUN_ACTOR_TASK): actor_id is
-- still set, to the task's actor (a task never changes actor), so every
-- reader of actor_id keeps working; input then holds the schedule's
-- overrides of the task's saved input. A schedule goes with its task.
ALTER TABLE schedules ADD COLUMN IF NOT EXISTS actor_task_id VARCHAR(21)
  REFERENCES actor_tasks(id) ON DELETE CASCADE;
CREATE INDEX IF NOT EXISTS idx_schedules_actor_task_id
  ON schedules(actor_task_id) WHERE actor_task_id IS NOT NULL;

-- image_repository_owners (actor image ownership) is created and backfilled
-- by migrateImageOwnership() in src/lib/image-ownership.ts, after this
-- schema: grandfathering needs the TypeScript image-reference parser.
`;

export async function migrate(): Promise<void> {
  console.log('Running database migrations...');
  await pool.query(schema);
  const client = await pool.connect();
  try {
    await migrateImageOwnership(client);
  } finally {
    client.release();
  }
  console.log('Migrations completed successfully');
}

// Run migration if called directly
if (process.argv[1]?.endsWith('migrate.ts') || process.argv[1]?.endsWith('migrate.js')) {
  import('./index.js')
    .then(({ initDatabase }) => initDatabase().then(() => migrate().then(() => process.exit(0))))
    .catch((err) => {
      console.error('Migration failed:', err);
      process.exit(1);
    });
}
