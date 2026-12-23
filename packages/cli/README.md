# Crawlee Cloud CLI

The official CLI tool for [Crawlee Cloud](https://crawlee.cloud).

Manage your Crawlee Cloud resources, deploy Actors, and view logs directly from your terminal.

## Installation

```bash
npm install -g @crawlee-cloud/cli
```

Or use directly with npx:

```bash
npx @crawlee-cloud/cli <command>
```

## Usage

```bash
crawlee-cloud <command> [options]
# Alias
crc <command> [options]
```

### Commands

- `login` - Login to your Crawlee Cloud account (supports `--profile` for multi-environment setups)
- `info` - Show the active profile, API URL, server status, and authenticated user
- `profile` - Manage saved login profiles (`list`, `use`, `rm`)
- `init` - Scaffold a new Actor project from an Apify template
- `push` - Deploy an Actor to the cloud
- `run` - Run an Actor locally
- `call` - Run an Actor on the platform (with optional `--wait`)
- `list` - List actors and runs
- `logs` - Stream logs from a running Actor
- `status` - Check the status of a run
- `dev` - Run an Actor locally with hot reload
- `migrate` - Plan (`--dry-run`) or copy (`--yes`) your resources to another API

## Example

```bash
# Login
crc login

# Push the current directory as an Actor (name comes from .actor/actor.json)
crc push

# Run the Actor
crc call my-actor
```

## Configuration

Connect to your self-hosted Crawlee Cloud server:

```bash
# Login to your server
crc login --url https://your-server.com
```

You'll be prompted for your API token. Credentials are stored in `~/.crawlee-cloud/config.json`.

### Profiles (multi-environment)

Switch between local, staging, and production with named profiles. Each profile holds its own API URL + token.

```bash
# Save credentials under a named profile
crc login --profile local   --url http://localhost:3000     --token <T>
crc login --profile staging --url https://crc.staging.com   --token <T>
crc login --profile prod    --url https://crc.prod.com      --token <T>

# List all profiles (active marked with *)
crc profile list

# Switch the active profile
crc profile use staging

# Remove a profile
crc profile rm staging

# Check what's currently active and reachable
crc info
crc info --json   # for scripts / CI healthchecks
```

For per-invocation overrides without changing the active profile, use the `CRAWLEE_CLOUD_PROFILE` env var:

```bash
CRAWLEE_CLOUD_PROFILE=prod crc push    # one-off push to prod, no `profile use` needed
```

`crc info` exits non-zero if the server is unreachable or the token is invalid, which makes it suitable as a CI gate before `crc push`:

```bash
crc info --json >/dev/null && crc push
```

### Migrating to another API (`migrate`)

`crc migrate --dry-run --to <url>` reads your resources from one Apify-compatible API (the source: the active profile, or `--profile <name>`) and the API at `--to`, and prints what a migration would do. With `--dry-run` it only sends GET requests and writes nothing. Without `--dry-run` it prints the same plan and, with `--yes`, copies the data.

```bash
crc migrate --dry-run --to https://api.example.com
crc migrate --dry-run --profile prod --to https://api.example.com --json
crc migrate --to https://api.example.com --yes
crc migrate --to https://api.example.com --yes --state ./my-migration.json
```

- **Target token**: `--to-token`, else `CRAWLEE_CLOUD_TO_TOKEN`, else the saved profile whose API URL equals `--to`. Prefer the environment variable or a profile: a token passed as `--to-token` lands in your shell history and process list (the command warns on stderr). `--to-token -` reads the token from stdin. The command refuses (exit `2`) when the target is the same API URL with the same token as the source. Tokens are never printed.
- **Scope**: only Actors you own are planned (`my=1`; Store Actors are not listed). Webhooks are matched by URL, events and the Actor or task they are bound to; ad-hoc and run-bound webhooks are not planned.
- **Planned**: Actors and their versions, schedules (they would be created disabled), webhooks, named datasets and named key-value stores. Tasks are included only when both APIs serve `/v2/actor-tasks`; otherwise the row is skipped with a note. Builds are listed as needing a build on the target.
- **Not moved**: request queues, run history, unnamed storages, API keys and users.
- Names that already exist on the target are reported as conflicts; the size estimate comes from the storages' stats, and is a lower bound when some report none.
- **Copy** (`--yes`): in dependency order: Actors, their versions, schedules (always created **disabled**; enable them on the target when ready), webhooks, named datasets (items copied in pages) and named key-value stores (binary records are kept byte for byte with their content type). Webhooks are re-created, so the signing secrets that receivers verify change. Builds are not copied: each Actor is reported as needing a build on the target. Tasks are copied only when both APIs serve `/v2/actor-tasks`.
- **One run at a time**: a copy takes an exclusive lock file `<state>.lock` (pid and start time) next to the state file; a second run on the same state file exits 1 while that process is alive, and a lock whose process is gone is taken over with a warning. The lock is removed on exit, on error and on Ctrl-C/SIGTERM; `--dry-run` takes none. `--to-token -` on a terminal with nothing piped in exits 2 instead of waiting. The lock protects runs on one machine only; a state file on a shared disk is not supported.
- **Safe to re-run**: anything whose name already exists on the target is skipped and reported, never overwritten. Progress is kept in `.crawlee-cloud-migrate.json` in the current directory (or `--state <path>`), keyed by the source and target URLs; it holds no tokens, but does hold both account ids and the ids of what this run created; a file from another account, or a malformed one, is refused. Servers that return no account id, or a constant one, cannot be told apart by the account check. Recorded progress is trusted, not re-checked. Actor environment variables are copied as they are, and a schedule keeps only its first action. With `--json` stdout is one JSON document. If a run stops (network error, or the API keeps answering 429/503 after a bounded number of retries that honour `Retry-After`), run the same command again to continue; datasets resume from the last copied item. A dataset page counts as delivered only when its items can be read back from the target; after a timeout, 5xx or 429/503 the page (or any created Actor, version, task, schedule, webhook, dataset or store) is looked up on the target first and sent again only when it is not there. A dataset page is sent at a target index read from the target immediately beforehand (the core reserves indices even for a failed POST), recorded in the state file with the source offset, and a page that landed in part is completed with only the missing items. Timeouts: 30 s to response headers (for a request with a body this includes the upload), then 60 s without bytes while a body is transferred (no total cap on large records); a body that fails mid-transfer fails that item and the rest continues. The target datasets must have no other writer while the migration runs: a dataset page is placed by the target's item count, and a count that falls behind what the migration already wrote fails that dataset. Paging trusts the source's own answers, never page content (identical rows are real data): the offset it echoes must equal the one asked for, and paging ends at the response's total, an empty page, or the dataset's item count. A source that sends no offset echo and ignores `offset` is not detected (the copy would repeat its first page); the core and Apify both echo the offset. With no item count, no echo and no total, paging stops with a failed dataset after 100 000 pages. A failed key whose record is gone from the source is skipped (`record no longer on the source`) and no longer blocks the store. Dataset items are POSTed in chunks under 5 MB (an item over 5 MB fails its dataset, naming the offset). Version sources are mapped (git repo, tarball and gist URLs; source-file versions and versions with no source are skipped, not created); a schedule's input comes from its Actor action's `runInput`, and task actions in schedules are not migrated; an Actor that already exists on the target gets no tasks, schedules or webhooks. A failing key-value record or version is reported with its key and the rest continues (the store or Actor is then `partial` and the exit code is 1; the failed record keys are kept in the state file and a re-run tries them again first, and the store counts as done only once none is left; a failed version is created on the next run); a record the target refuses with HTTP 415 is stored as `application/octet-stream` and noted `content type not kept`.
- Without `--yes` the plan is printed and nothing is written.
- Exit codes: `0` done (or plan printed), `1` an API is unreachable, rejects its token, the copy stopped or some items failed, `2` copying was requested without `--yes` or the target equals the source.

### Environment Variables

| Variable                     | Description                                                        |
| ---------------------------- | ------------------------------------------------------------------ |
| `CRAWLEE_CLOUD_API_URL`      | Override the active profile's API base URL                         |
| `CRAWLEE_CLOUD_TOKEN`        | Override the active profile's API token                            |
| `CRAWLEE_CLOUD_PROFILE`      | Override the active profile name for this invocation               |
| `CRAWLEE_CLOUD_TO_TOKEN`     | Target token for `crc migrate` (used unless `--to-token` is given) |
| `CRAWLEE_CLOUD_REGISTRY_URL` | Docker registry URL used by `crc push` for image push, optional    |
| `GHCR_TOKEN`                 | GitHub Container Registry token used by the `crc push --ghcr` path |
| `GHCR_USER`                  | GHCR username for `crc push --ghcr` (default: `github`)            |

## Documentation

For full documentation, visit the [Crawlee Cloud Documentation](https://github.com/crawlee-cloud/crawlee-cloud).

## Publishing (maintainers)

The CLI publishes to npm as `@crawlee-cloud/cli`, together with `@crawlee-cloud/contract` and `@crawlee-cloud/runner-protocol`, automatically when a `v*` tag is pushed to the repo, via [`.github/workflows/publish-cli.yml`](../../.github/workflows/publish-cli.yml).

The release flow is:

1. Open a `chore(release): vX.Y.Z` PR that bumps **all 7** workspace `package.json` files (root + api + cli + contract + dashboard + runner + runner-protocol) and the lockfile in lockstep.
2. Merge it.
3. Tag the merge commit `vX.Y.Z` and push the tag.
4. The publish workflow validates that the tag matches `packages/cli/package.json`, `packages/contract/package.json` and `packages/runner-protocol/package.json`, builds, and publishes all three with provenance via npm trusted publishing (no `NPM_TOKEN` secret required). A version already on npm is skipped, so re-running a partly published tag finishes the release. A package that has never been published (the first release of `runner-protocol`) is skipped with a warning: publish its first version by hand and configure its trusted publisher, as described in [`packages/runner-protocol/README.md`](../runner-protocol/README.md#versioning-and-publishing).

Manual publish (escape hatch — only use if the workflow is broken):

```bash
cd packages/cli
npm login            # interactive
npm publish --access public   # `prepack` builds dist/ automatically
```
