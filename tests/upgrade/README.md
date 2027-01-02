# Upgrade and compatibility check

Checks that upgrading from the last release loses no data and changes no API
answer beyond what is listed as intended (#217, item 2). It runs in CI as the
required `upgrade-compat` job and takes about two minutes, most of it building
the release.

```bash
npm run build                      # this checkout's API must be built
npm run test:upgrade               # unit tests of the comparison, then the check
```

With the services of `npm run docker:dev`, point it at their superuser:
`UPGRADE_PG_URL=postgresql://postgres:postgres@localhost:5432/postgres npm run test:upgrade`.

It is not an npm workspace and has no dependencies of its own: it uses `pg`,
`apify-client` and `@aws-sdk/client-s3` from the root install.

## What it does

1. **Seed with the last release.** The newest `vX.Y.Z` tag that does not
   contain `HEAD` (`v1.7.1` on `main` today; on a release commit, the release
   before it) is checked out in a git worktree under `.work/`, installed and
   its API built. A fresh database is migrated with that release's migration,
   its API is started, and `lib/seed.mjs` creates representative data through
   the HTTP API (with `apify-client` where an Actor would be the caller): an
   admin and a second user with API keys (one revoked), an actor pushed twice
   (two versions, two `SUCCEEDED` builds with an input schema and README,
   `defaultRunOptions`, retries), a bare actor with a hand-made version, env
   vars, a proxy password and a `RUNNING` build, runs in every status (created
   through the API, then moved by SQL with fixed timestamps as a runner would),
   run logs, dataset items, JSON, text and binary key-value records, a request
   queue with locked and handled requests, actor-scoped, global and per-run
   webhooks, webhook deliveries, schedules and a retention tombstone. SQL is
   used only where no route can create the data without a runner.
2. **Snapshot.** Every table of the `public` schema (rows keyed by primary key,
   read through `to_jsonb` in UTC, with a row count and content hash per
   table), every sequence, a normalized `pg_dump --schema-only`, and the
   SHA-256 of every S3 object.
3. **Migrate a clone.** The database is cloned (`CREATE DATABASE ... TEMPLATE`)
   and the clone migrated with this checkout. The check fails on any lost
   table, column or row, and on any added table or column, changed value,
   added row or changed sequence that `intended-changes.json` does not list.
   S3 must not change.
4. **Migrate again.** The second run must leave data, sequences and the
   normalized schema dump byte-identical to the first.
5. **Replay.** The release serves the un-migrated database and this checkout
   the migrated clone (same Redis and bucket), so both hold the same ids and
   timestamps. Every request in `requests.json` is sent to both; answers are
   compared as `{ status, contentType, body }` after each side's own base URL
   is replaced by `{{base}}` and the `volatile` paths are dropped. The check
   fails on any difference `intended-differences.json` does not explain.

Both intended lists fail on an entry that explains nothing, so they stay an
exact record of what changed: `intended-differences.json` is the list of API
changes since the last release, each with its reason, its CHANGELOG entry (or
`not in CHANGELOG`) and its pull request, for the release notes.

## When it fails

The output directory (`.out/`, uploaded as the `upgrade-compat` artifact in
CI) holds `problems.txt`, `differences.json` (explained and unexplained),
`replay.json` (every answer from both sides), the snapshots and schema dumps,
`seed-ids.json` and the API logs.

- **A migration lost or changed data:** fix the migration. A change that is
  meant (a backfill, a new column) goes in `intended-changes.json` with a
  reason.
- **A response changed:** if it is a regression, fix it. If it is meant, add
  an entry to `intended-differences.json` with the reason, the CHANGELOG entry
  (write one if there is none) and the pull request. Keep `request` and `path`
  as narrow as the change.
- **A stale entry:** the difference is gone (reverted, or the last release now
  has it). Remove the entry. After a release, most entries go stale at once:
  the new release is the new baseline.

Requests must not change data (reads, or writes that fail validation), so the
two databases stay comparable. Add a request for every new read route.

## Settings

| Variable            | Default                                            | Purpose                                                       |
| ------------------- | -------------------------------------------------- | ------------------------------------------------------------- |
| `UPGRADE_PG_URL`    | `postgresql://test:test@localhost:5432/postgres`   | A role that may create and drop databases                     |
| `UPGRADE_DB_PREFIX` | `crawlee_upgrade`                                  | Databases `<prefix>_old` and `<prefix>_new` (recreated)       |
| `UPGRADE_KEEP_DBS`  | unset                                              | Keep both databases after the run, to inspect them            |
| `UPGRADE_FROM`      | newest release tag not containing `HEAD`           | The release to upgrade from                                   |
| `UPGRADE_PORT_BASE` | `3390`                                             | The release listens on this port, this checkout on the next   |
| `UPGRADE_S3_BUCKET` | `crawlee-upgrade`                                  | Created if needed and emptied at the start                    |
| `UPGRADE_WORK_DIR`  | `tests/upgrade/.work`                              | Where the release is checked out (reused on the next run)     |
| `UPGRADE_OUT_DIR`   | `tests/upgrade/.out`                               | Output directory                                              |
| `REDIS_URL`, `S3_*` | `redis://localhost:6379`, `http://localhost:9000`… | The services, as for the API integration tests                |
| `PG_DUMP`           | `pg_dump`                                          | A `pg_dump` at least as new as the server (e.g. a Docker one) |

Both APIs run with `RETENTION_ENABLED=false` and a one-day scheduler tick, and
the seeded schedules are not due, so nothing writes to the databases behind
the check's back.
