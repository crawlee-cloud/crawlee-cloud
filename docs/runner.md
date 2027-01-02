# Runner

The Runner executes Actors in isolated Docker containers.

## How It Works

1. Polls PostgreSQL for runs with `READY` status (using `FOR UPDATE SKIP LOCKED`)
2. Subscribes to Redis `run:new` channel for instant notifications
3. Fetches runner API key from Redis (if not already loaded)
4. Pulls the Actor's Docker image and starts the container
5. Streams logs to Redis during execution
6. Updates run status and cleans up after completion

---

## Configuration

| Variable                     | Description                                                                                                                                                                                    | Default                                                       |
| ---------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------- |
| `API_BASE_URL`               | API server URL                                                                                                                                                                                 | `http://localhost:3000`                                       |
| `API_TOKEN`                  | Unused. Actor containers get a per-run token and the runner uses the auto-provisioned key stored in Redis at `runner:api-key`; kept so existing configurations still load.                     | `runner-token`                                                |
| `DATABASE_URL`               | PostgreSQL connection string                                                                                                                                                                   | `postgresql://postgres:postgres@localhost:5432/crawlee_cloud` |
| `REDIS_URL`                  | Redis connection string                                                                                                                                                                        | `redis://localhost:6379`                                      |
| `DOCKER_SOCKET`              | Docker socket path                                                                                                                                                                             | `/var/run/docker.sock`                                        |
| `DOCKER_NETWORK`             | Docker network name                                                                                                                                                                            | `crawlee-cloud_default`                                       |
| `IMAGE_REGISTRY`             | Registry to pull actor images from (e.g. `ghcr.io/your-org`). Empty means local image builds. Also used by the auto-scaler — see [Cloud / registry credentials](#cloud--registry-credentials). | _(empty)_                                                     |
| `IMAGE_REGISTRY_USER`        | Username for the registry login                                                                                                                                                                | _(empty)_                                                     |
| `IMAGE_REGISTRY_TOKEN`       | Token / password for the registry login                                                                                                                                                        | _(empty)_                                                     |
| `MAX_CONCURRENT_RUNS`        | Max concurrent containers                                                                                                                                                                      | `10`                                                          |
| `DEFAULT_MEMORY_MB`          | Default container memory (MB)                                                                                                                                                                  | `1024`                                                        |
| `DEFAULT_TIMEOUT_SECS`       | Default run timeout (seconds)                                                                                                                                                                  | `3600`                                                        |
| `HOST_TOTAL_MEMORY_MB`       | Host RAM the memory admission gate budgets against. Override for exotic setups where the runner's view of RAM isn't the actors' host.                                                          | Detected physical RAM                                         |
| `RUNNER_MEMORY_RESERVE_MB`   | RAM held back for the OS, dockerd, and the runner process itself                                                                                                                               | `768`                                                         |
| `RUNNER_MAX_READY_WAIT_SECS` | How long an unfittable `READY` run may wait before busy hosts stop claiming past it and drain toward idle                                                                                      | `300`                                                         |
| `RUNNER_DISK_CLAIM_MAX_PCT`  | Disk-used % at or above which the runner stops claiming runs — see [Disk Pressure Control](#disk-pressure-control). Validated into 1–100 at startup.                                           | `90`                                                          |
| `RUNNER_DISK_EVICT_PCT`      | Disk-used % at or above which cleanup also evicts unused actor images tagged under `IMAGE_REGISTRY`. Must be below the claim gate (warned + clamped at startup).                               | `80`                                                          |
| `APIFY_PROXY_PASSWORD`       | Platform-level fallback proxy password injected into actor containers                                                                                                                          | _(empty)_                                                     |
| `APIFY_PROXY_HOSTNAME`       | Proxy hostname override. Empty means the SDK default (`proxy.apify.com`).                                                                                                                      | _(empty)_                                                     |
| `APIFY_PROXY_PORT`           | Proxy port override. `0` means the SDK default (`8000`).                                                                                                                                       | `0`                                                           |
| `RUNNER_ID`                  | Identity used for heartbeats and cost attribution. On DigitalOcean, cloud-init pins it to the droplet ID.                                                                                      | Hostname                                                      |
| `RUNNER_PRICE_HOURLY`        | Hourly price stamped onto claimed runs for cost analysis. Unset means "not recorded" in cost views.                                                                                            | _(unset)_                                                     |
| `RUNNER_PROVIDER`            | Provider label stamped onto claimed runs (`digitalocean` via cloud-init)                                                                                                                       | `local-docker`                                                |
| `SHUTDOWN_TIMEOUT_SECS`      | Grace period for running containers before a forced exit on shutdown                                                                                                                           | `60`                                                          |
| `PROXY_ENCRYPTION_KEY`       | ⚠️ **Required in production** — see below.                                                                                                                                                     | _(unset)_                                                     |
| `LOG_LEVEL`                  | Log verbosity                                                                                                                                                                                  | `info`                                                        |

> **Note:** On startup, the API server creates a dedicated runner API key and stores it in Redis. The runner automatically fetches this key. You only need to set `API_TOKEN` manually if running the runner outside of the standard Docker Compose setup.

> **⚠️ `PROXY_ENCRYPTION_KEY`:** the runner **exits fatally at startup in production** (`NODE_ENV=production`) if this is unset. It must be exactly 64 hex characters (32 bytes) and **identical to the value on the API server** — both processes encrypt/decrypt the same database columns. If it is unset outside production, the key is derived as a fallback from `sha256(API_SECRET)`, which must then also match on both processes; a mismatch makes every decrypt fail silently and runs proceed without their resolved proxy credentials. Generate one with:
>
> ```bash
> node -e "console.log(require('crypto').randomBytes(32).toString('hex'))"
> ```

---

## Service Authentication

The runner authenticates with the API server using an auto-provisioned API key:

1. During startup, the API server creates a `cp_`-prefixed API key dedicated to the runner.
2. This key is stored in Redis at `runner:api-key`.
3. On initialization, the runner fetches the key from Redis and uses it for its own API calls (crawler-stats ingest, failure-log archive).
4. If the runner starts before the API server is ready, it retries fetching the key on each run.

This key never enters an Actor container. Each container instead gets a per-run token as `APIFY_TOKEN`: the runner creates it in the `run_tokens` table when it starts the run and deletes it when the container exits. The API accepts it only while the run is `RUNNING` (and for up to 30 seconds after an abort, while the container shuts down), as the run's owner, on the routes an Actor needs (see [Run tokens](./api.md#run-tokens)). If the token can't be created (for example the run has no owner, or the API hasn't run its migrations yet), the run fails instead of falling back to a shared key.

---

## Running

```bash
cd packages/runner
npm run build
npm start
```

### Docker Mode

The Runner needs access to the Docker socket:

```bash
docker run \
  -v /var/run/docker.sock:/var/run/docker.sock \
  crawlee-cloud/runner
```

---

## Runner v2 (preview)

`packages/runner-v2` is a runner that needs **only HTTPS to the API**: no
`DATABASE_URL`, no `REDIS_URL`, no API key. It enrolls once with a one-time
token, then keeps one outbound WebSocket to the API, receives signed and
sealed job specs and reports run status and logs over that socket. The API
hosts it when `RUNNER_PROTOCOL_V2=true` (off by default: nothing changes for
existing installs). The protocol is the state machine of
`@crawlee-cloud/runner-protocol`; see the
[runner-v2 README](../packages/runner-v2/README.md) for the runner's own
settings.

### Enable it on the API

| Variable                        | Description                                                                                                                                                                                                                                                                                                                                    | Default                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------- |
| `RUNNER_PROTOCOL_V2`            | Host runner protocol v2: enrollment, the runners' WebSocket and the admin routes below.                                                                                                                                                                                                                                                        | `false`                 |
| `RUNNER_V2_ACTOR_API_URL`       | The API URL Actor containers on v2 runners use (`APIFY_API_BASE_URL`), as seen from those machines. Required when v2 is on.                                                                                                                                                                                                                    | `PUBLIC_API_URL`        |
| `RUNNER_V2_JOBSPEC_SIGNING_KEY` | Base64 of a 32-byte Ed25519 seed that signs job specs. Runners pin its public key at enrollment, so it must not change. **Required in production.** Outside production it is generated at first start and kept in the `runner_v2_host` table. Generate one with `node -e "console.log(require('crypto').randomBytes(32).toString('base64'))"`. | _(generated, dev only)_ |
| `RUNNER_V2_WORKSPACE_ID`        | The workspace id runners enroll into (1 to 64 letters, digits, `_` or `-`).                                                                                                                                                                                                                                                                    | `default`               |

### Enroll a runner

```bash
# 1. As an admin, mint a one-time token (valid 15 minutes by default, shown once).
curl -X POST "$API/v2/runners/enrollment-tokens" -H "Authorization: Bearer $ADMIN_TOKEN" \
  -H 'content-type: application/json' -d '{"name":"box-1","expiresInSecs":900}'
#    Optional "machineId": the token then enrolls only a runner started with that RUNNER_MACHINE_ID.

# 2. Start the runner with it: no database, Redis or API key.
docker run -d -v /var/run/docker.sock:/var/run/docker.sock -v runner-data:/data \
  -e RUNNER_API_URL=https://api.example.com -e RUNNER_ENROLL_TOKEN=ccrt_... \
  -e RUNNER_ALLOWED_IMAGES='ghcr.io/acme/*' <runner image built from docker/Dockerfile.runner-v2>
```

| Route                                     | Who    | What                                                                                                                                               |
| ----------------------------------------- | ------ | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v2/runners/enrollment-tokens`      | admin  | Mint a one-time token (`name`, `machineId`, `expiresInSecs` 60 to 604800).                                                                         |
| `GET /v2/runners`                         | admin  | Enrolled runners with health (`ONLINE`, `DISCONNECTED`, `REMOVED`, ...), capacity and active runs.                                                 |
| `DELETE /v2/runners/:runnerId`            | admin  | Remove a runner. `409` while it holds a run. The runner is told to stop for good (close `4403`) and cannot reconnect; enroll it again to reuse it. |
| `POST /runners/enroll`                    | runner | Called by the runner with its token and public keys. A retry with the same keys after a lost answer gets the same runner.                          |
| `GET /runners/connect?workspace=&runner=` | runner | The runner's WebSocket. Signed challenge (Ed25519) before anything else.                                                                           |

### Which runs go to v2 runners

Both runner kinds can serve one install. The API takes a `READY` run for v2
only while a connected v2 runner has a free slot and enough memory for it;
the run is marked (`runs.dispatch_protocol = 'v2'`) and v1 runners skip
marked runs. With no v2 runner online, everything stays with v1 runners. **Upgrade
v1 runners together with the API** when you turn v2 on: an older v1 runner
does not know the mark and could claim a run the API already gave to a v2
runner.

A run on a v2 runner follows the usual lifecycle in `runs`: `RUNNING` when
the container starts, then `SUCCEEDED` (exit code 0), `FAILED`, `TIMED-OUT`
or `ABORTED`; its container gets the same environment as on a v1 runner
(per-run token, `mergeActorEnv` rules), its output goes to the run log, and
an abort reaches the runner at once.

- **Webhooks.** With v2 on, the API sends due `webhook_deliveries` itself
  (same payload, retries and SSRF guard as the v1 runner, every 10 s and at
  once when a v2 run ends), so a v2-only install needs no v1 runner. v1
  runners may keep their own processor: a delivery is claimed by one process
  at a time (`FOR UPDATE SKIP LOCKED`). `WEBHOOK_ALLOW_PRIVATE_CIDRS` on the
  API applies.
- **Retries.** A v2 run that ends `FAILED` is retried under the Actor's
  `maxRetries` / `retryDelaySecs`, like on v1 (one active retry per chain).
  A run whose runner vanished for longer than the grace period (15 minutes)
  ends `FAILED` and counts as an infrastructure failure: it gets at least 2
  retries after at least 60 s, as a v1 run whose image pull failed. A retry
  is an ordinary `READY` run, for whichever runner takes it.
- **Images.** A v2 runner runs exactly the image its signed job spec names,
  so the spec names a digest, never a tag that could move after signing
  (the protocol's shared check refuses an unpinned image). `crc push` records
  the digest (or the local image ID of a build that was never pushed), and
  such runs go as they are. For any other image (set by hand, or the default
  `<IMAGE_REGISTRY>/actor-<name>:latest` of an image-less Actor) the API asks
  the registry for the tag's digest when it offers the run, and signs that.
  Registries named by an Actor are reached over https, public addresses
  only; the host of `IMAGE_REGISTRY` and the hosts in
  `RUNNER_V2_INSECURE_REGISTRIES` are the operator's own and may be private
  (the latter over plain http). `IMAGE_REGISTRY_USER` / `IMAGE_REGISTRY_TOKEN`
  are sent to the host of `IMAGE_REGISTRY` only. A tag that can't be resolved
  (unknown, a private registry without credentials, a local-only build) fails
  the run with the reason. The image must also match the runner's
  `RUNNER_ALLOWED_IMAGES`, and the runner needs its own pull access.
- **Proxy.** The v1 resolution (Actor, then user, then the API's
  `APIFY_PROXY_PASSWORD`) goes into the job spec as `proxy: { mode: "apify" }`.
  The runner starts a per-run gateway, so the container gets the gateway's
  address and a random password, never the account's. `APIFY_PROXY_HOSTNAME`
  / `APIFY_PROXY_PORT` on the API are passed on; a runner accepts a host
  other than `proxy.apify.com:8000` only when started with
  `RUNNER_APIFY_PROXY_HOST` naming it. A password with `:`, `@`, spaces or
  non-ASCII characters can't be used and the run goes without a proxy (the
  run log says so).

| Variable (API)                                                     | Description                                                                                                      | Default   |
| ------------------------------------------------------------------ | ---------------------------------------------------------------------------------------------------------------- | --------- |
| `RUNNER_V2_INSECURE_REGISTRIES`                                    | Comma-separated `host[:port]` registries the API may reach over http (and on a private network) to resolve tags. | _(empty)_ |
| `APIFY_PROXY_PASSWORD`, `APIFY_PROXY_HOSTNAME`, `APIFY_PROXY_PORT` | The platform proxy tier for v2 runs (the v1 runner reads the same names).                                        | _(empty)_ |

### Limits of the preview

- **One hosting API instance.** The API instance that holds an advisory
  lock hosts the protocol; other instances answer a runner's connection with
  `503` and it retries until it reaches the host. Spreading the hosting over
  several instances is future work.
- **Not yet:** crawler statistics and failure-log archiving for v2 runs, the
  dashboard page for runners, and the runner-side storage features (`linked`
  / `private` buckets). The host state is saved after each step; an API crash
  can lose the last few steps, which the runner's reconnect and the host's
  reconcile loop repair.
- **Rate limits.** `/runners/enroll` and `/runners/connect` are outside
  `/v2`. Enrollment takes a 256-bit one-time token and a runner's connection
  is signed, and each socket has its own frame budget (200, then 50 per
  second).

---

## Container Lifecycle

| Phase   | Description                        |
| ------- | ---------------------------------- |
| Pull    | Download Actor image from registry |
| Create  | Create container with environment  |
| Start   | Execute the container              |
| Monitor | Stream logs, wait for exit         |
| Cleanup | Remove container                   |

---

## Actor Environment Variables

The Runner injects these variables into Actor containers:

| Variable                           | Description                                                                                          |
| ---------------------------------- | ---------------------------------------------------------------------------------------------------- |
| `APIFY_ACTOR_ID`                   | ID of the Actor being run                                                                            |
| `APIFY_ACTOR_RUN_ID`               | Current run ID                                                                                       |
| `APIFY_USER_ID`                    | Owner of the run (`anonymous` when unknown)                                                          |
| `APIFY_API_BASE_URL`               | Points to your API server                                                                            |
| `APIFY_API_PUBLIC_BASE_URL`        | Public API URL (same value as `APIFY_API_BASE_URL`)                                                  |
| `APIFY_TOKEN`                      | Per-run token, valid while the run is `RUNNING` (and briefly after an abort)                         |
| `APIFY_DEFAULT_DATASET_ID`         | Default dataset for `pushData`                                                                       |
| `APIFY_DEFAULT_KEY_VALUE_STORE_ID` | Default KV store                                                                                     |
| `APIFY_DEFAULT_REQUEST_QUEUE_ID`   | Default request queue                                                                                |
| `APIFY_IS_AT_HOME`                 | Set to `1` so the SDK behaves as if running on the platform                                          |
| `APIFY_HEADLESS`                   | Set to `1` to force headless browsers                                                                |
| `APIFY_MEMORY_MBYTES`              | Memory limit for the run (MB)                                                                        |
| `APIFY_TIMEOUT_AT`                 | ISO timestamp when the run times out                                                                 |
| `APIFY_INPUT_KEY`                  | KV store key holding the run input (`INPUT`)                                                         |
| `APIFY_CONTAINER_PORT`             | Port the Actor may listen on (`4321`)                                                                |
| `APIFY_CONTAINER_URL`              | URL of the run container (`http://run-<runId>:4321`)                                                 |
| `CRAWLEE_STORAGE_DIR`              | Local storage dir for newer crawlers (`/tmp/storage`)                                                |
| `APIFY_PROXY_PASSWORD`             | Resolved proxy password — only set when a proxy resolves (see [Proxy Resolution](#proxy-resolution)) |
| `APIFY_PROXY_HOSTNAME`             | Proxy hostname — only set when configured                                                            |
| `APIFY_PROXY_PORT`                 | Proxy port — only set when configured                                                                |

Environment variables are merged in order: base env < actor env (from actor.json) < runtime env (from CLI `-e` flag), except for variables reserved for the platform. Such variables are dropped and listed in a `WARN` line of the run log. Reserved are:

- every `APIFY_*` variable, except the SDK settings users may set: `APIFY_HEADLESS`, `APIFY_LOG_LEVEL`, `APIFY_LOG_FORMAT`, `APIFY_PROXY_PASSWORD`, `APIFY_PROXY_HOSTNAME`, `APIFY_PROXY_PORT`, `APIFY_CHROME_EXECUTABLE_PATH`, `APIFY_XVFB`, `APIFY_PERSIST_STATE_INTERVAL_MILLIS`, `APIFY_SYSTEM_INFO_INTERVAL_MILLIS`, `APIFY_PURGE_ON_START`, `APIFY_LOCAL_STORAGE_DIR`, `APIFY_DISABLE_OUTDATED_WARNING`, `APIFY_SDK_LATEST_VERSION`, `APIFY_INPUT_SECRETS_PRIVATE_KEY_FILE`, `APIFY_INPUT_SECRETS_PRIVATE_KEY_PASSPHRASE` and `APIFY_METAMORPH_AFTER_SLEEP_MILLIS`;
- the `ACTOR_*` names newer SDKs read before the `APIFY_*` ones for identity, storages, limits and URLs (`ACTOR_RUN_ID`, `ACTOR_DEFAULT_DATASET_ID`, `ACTOR_MEMORY_MBYTES`, `ACTOR_TIMEOUT_AT`, `ACTOR_EVENTS_WEBSOCKET_URL`, …), and the `ACTOR_*` twin of anything the platform sets. Other `ACTOR_*` variables (an actor's own settings) pass through;
- `CRAWLEE_STORAGE_DIR`, `CRAWLEE_DEFAULT_DATASET_ID`, `CRAWLEE_DEFAULT_KEY_VALUE_STORE_ID`, `CRAWLEE_DEFAULT_REQUEST_QUEUE_ID` and `CRAWLEE_MEMORY_MBYTES`. Other `CRAWLEE_*` variables pass through.

---

## Graceful Shutdown

On SIGTERM/SIGINT:

1. Stop accepting new jobs
2. Wait for running containers to finish (up to `SHUTDOWN_TIMEOUT_SECS`, then force exit)
3. Clean up resources
4. Exit

---

## Heartbeat

Every 30 seconds the runner publishes system metrics (CPU, memory, disk, active run IDs, capacity, health) to Redis at `runner:heartbeat:{runnerId}` with a 90-second TTL — if the runner dies, its heartbeat expires automatically. The auto-scaler and the dashboard's Runners page read these keys to track live runner state.

---

## Memory Admission Control

Before claiming a run, the runner checks that the sum of active containers' memory limits plus the new run's limit fits under `HOST_TOTAL_MEMORY_MB - RUNNER_MEMORY_RESERVE_MB`. Runs that don't fit are left for another runner, preventing coincident memory peaks from OOM-ing the host. If an unfittable `READY` run has waited longer than `RUNNER_MAX_READY_WAIT_SECS`, busy hosts stop claiming past it and drain toward idle so it isn't starved forever.

At claim time the runner also stamps cost attribution onto the run — `runner_id`, `runner_price_hourly` (from `RUNNER_PRICE_HOURLY`), and `runner_provider` — which powers the dashboard's per-run cost views.

---

## Disk Pressure Control

A near-full disk fails every image pull in about 90 seconds — and because work is runner-pull, a disk-full runner out-claims healthy capacity and drains the `READY` queue by fast-failing it, while the failed runs hide the real demand from the auto-scaler. Two thresholds (percent of root-disk used) prevent this:

- **Claim gate (`RUNNER_DISK_CLAIM_MAX_PCT`, default 90):** at or above this, the runner stops claiming and idles. The queue backs up visibly, so the scaler's starvation escalation provisions healthy capacity instead of feeding a broken host.
- **Image eviction (`RUNNER_DISK_EVICT_PCT`, default 80):** at or above this, the periodic cleanup also removes unused **tagged** actor images — but only tags under the configured `IMAGE_REGISTRY` prefix, the only images with a guaranteed re-pull path (and exactly where fleet disk growth comes from). Locally built images are never evicted: with no registry there is no way to get them back. Removals are per-tag and non-forced, so the Docker daemon protects images that are in use.

The eviction threshold must sit below the claim gate — otherwise the runner would stop claiming before image eviction ever becomes eligible, idling itself permanently on a disk it could have cleaned; startup warns and clamps if it isn't. Engaging the claim gate kicks a cleanup immediately (debounced per episode) rather than waiting for the periodic sweep.

Infrastructure failures also get a small retry floor: image-pull failures and missing-image container-create errors retry twice with a 60-second delay even when the actor's own retry policy is disabled — host problems shouldn't consume an actor's retry budget or fail runs that would succeed on a healthy node. The floor never reduces a more generous actor policy.

---

## Actor Image Ownership

Crawlee Cloud is built for one team: registration is disabled and the only account is the admin created from `ADMIN_EMAIL`. **On such an install image ownership changes nothing**, because admins may use any image (rule 0 below). It exists for non-admin users, should an install add them. The rest of this section applies to them.

An actor's image (`defaultRunOptions.image`, written by `crc push`) is pulled with the runner's registry credential and may reuse images cached on the runner host, so a non-admin user must not be able to point an actor at another user's image. Ownership is tracked per **repository** — the reference normalised to `registry/path`, with tag and digest stripped and Docker Hub's `docker.io/library/` made explicit — in the `image_repository_owners` table. Owning `ghcr.io/org/actor-x` covers every tag and digest of it.

When an image is set, the first matching rule decides. Every ownership rule comes before the namespace rule, so a namespace that happens to cover another user's repository never overrides it:

0. **Admin:** the caller has the `admin` role. Any image is allowed; an unclaimed one is still recorded as theirs. This also covers a changed `ADMIN_EMAIL`, which creates a new admin user that must keep using the old admin's images.
1. **Public:** the repository is under a prefix in `ALLOWED_IMAGE_PREFIXES`. Anyone may use it and nobody can claim it.
2. **Owner:** the caller is recorded as an owner of the repository.
3. **Rejected:** another user is recorded as owner.
4. **Namespace:** the repository is under the caller's own prefix, `IMAGE_OWNER_PREFIX` with `{username}` expanded. The usernames `crawlee-cloud` and `library`, and any starting with `actor-`, never get a namespace (the first two are no longer handed out), because they would cover the platform's local images, Docker Hub's official images, or another actor's fallback image (`<registry>/actor-<name>`).
5. **Rejected:** `IMAGE_OWNER_PREFIX` is set, and the repository is outside the caller's namespace.
6. **First claim:** otherwise the image is allowed, and the caller is recorded as its owner.

**Fallback images.** An actor without an image runs `<IMAGE_REGISTRY>/actor-<name>:latest`, or `crawlee-cloud/actor-<name>:latest` without a registry. These follow the same rules; ownership is never inferred from actor names, because names are only unique per user and can be changed. When this version is first installed, the migration records the owner of each fallback image already in use: the user with the oldest image-less actor of that name (unless an actor already sets that image explicitly). After that, the first user to run or set an unclaimed `actor-<name>` image owns it. Two consequences for non-admin users to plan for: the API needs `IMAGE_REGISTRY` on its first start of this version, or registry default images aren't recorded by the migration; and with `IMAGE_OWNER_PREFIX` set, an unclaimed `actor-<name>` default image is outside every namespace, so an image-less actor created after the upgrade can't run it. Push such actors' images into the user's namespace: set `CRAWLEE_CLOUD_REGISTRY_URL` to `IMAGE_OWNER_PREFIX` with `{username}` filled in (e.g. `registry.example.com/team/alice`).

Without `IMAGE_OWNER_PREFIX`, repository names are first come, first served: the first user to set an unclaimed image owns it. That includes private repositories the runner's own Docker credentials can read, so if non-admin users share the install, set `IMAGE_OWNER_PREFIX` (or keep tenant images out of what the runner's credentials can see).

The API applies the rule to every request that sets an image (`POST /v2/acts` create and upsert, `PUT /v2/acts/:id`). A rejected image returns `403 insufficient-permissions`, and an unparseable reference returns `400`. In both cases nothing is written. The runner applies the same rule when it claims a run, to the run owner and the resolved image. That includes the name-based fallback used when no image is set, which never passes through the API. The runner records first claims the same way the API does, under the same per-repository lock. A disallowed run fails with `Image not allowed: …`. If the ownership table is missing because the API migrations have not run, the runner refuses every non-public image.

| Variable                 | Description                                                                                                                                                                                                                                                                                                                                                                                                                                  | Default   |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------- |
| `ALLOWED_IMAGE_PREFIXES` | Comma-separated public base-image prefixes any user may run, e.g. `apify,docker.io/library`. A prefix without a registry host means Docker Hub. Matches only on `/` boundaries.                                                                                                                                                                                                                                                              | _(empty)_ |
| `IMAGE_OWNER_PREFIX`     | Per-user namespace template, e.g. `registry.example.com/{username}`. **Recommended for any install with more than one user.** When set, users can only claim new repositories inside their own namespace. This closes the first-claim gap on a shared registry. It must contain `{username}`; the API and runner refuse to start otherwise (`{userId}` is not supported: user IDs are case-sensitive and not always valid repository names). | _(empty)_ |

Set both variables to the same values on the API and on every runner (`docker-compose.yml` passes them, and `WEBHOOK_ALLOW_PRIVATE_CIDRS`, through from the shell or `./.env`). The runner claims no runs until the API's migrations have created `image_repository_owners` and `run_tokens`. The API also reads `IMAGE_REGISTRY` (as given to runners) so that the migration records owners for the registry fallback images.

**Upgrading.** The migration (`npm run db:migrate`) creates `image_repository_owners` once and grandfathers existing images. Every image currently set on an actor, and every image recorded on its successful deploy builds, becomes owned by that actor's owner. If several users already share a repository, it is grandfathered for each of them, and the migration logs a warning so you can review it. A single-user installation needs no configuration.

**Digest pinning.** `crc push` reports the immutable identity of what it built. It sends `imageDigest` (the registry digest) after a push to a registry or GHCR, and `imageId` (the local image ID) for local and SSH builds. The digest is also recorded on the build (`imageDigest` in `/v2/acts/:id/builds`). The pin is write-only: actor responses leave `imageDigest` / `imageId` out of `defaultRunOptions`. Clients send the fetched options back as the base of their next write, so an echoed pin would keep runs on the previous build after the tag moved. Any write that replaces `defaultRunOptions` without them, such as an older CLI's push or a dashboard save, clears the pin.

- **`imageDigest` recorded:** the runner runs `repository@digest`. It reuses a cached image only when the image's `RepoDigests` record that exact `repository@digest` (a bare cache hit is not enough: with the classic image store a digest reference can resolve by image ID to another repository's image). After the pull it tags the image `repository:sha256-<hex>`, so the dangling-image prune keeps it and disk-pressure eviction can still remove it.
- **`imageId` recorded:** the runner reuses the cached tag only if its image ID matches. Otherwise it pulls once and refuses the run if the ID still differs.
- **Neither recorded** (older CLI, or the image was set by hand): the runner keeps the previous behaviour. It pulls images under `IMAGE_REGISTRY` on every run, and runs other images from the local cache by tag. The ownership check still applies.

The registry credential (`IMAGE_REGISTRY_USER` / `IMAGE_REGISTRY_TOKEN`) is sent only for repositories under `IMAGE_REGISTRY`, never to other hosts an image might name. Credentials from the runner's Docker config are used only under `IMAGE_REGISTRY` and `REGISTRY_AUTH_PREFIXES`, and matched to the image's own registry host (see [How the runner finds registry credentials](#how-the-runner-finds-registry-credentials)).

---

## Proxy Resolution

Proxy credentials are resolved per run in three tiers: actor-level, then user-level, then the platform default (`APIFY_PROXY_PASSWORD`). Stored credentials are encrypted with AES-256-GCM and decrypted using `PROXY_ENCRYPTION_KEY` (shared with the API server). The winning tier is logged to the run's lifecycle log for triage — never the credential itself — and the resolved values are injected into the container as `APIFY_PROXY_*` variables.

---

## Webhook Delivery

On run completion the runner delivers webhooks with Apify-compatible payloads. Custom `payload_template` strings go through a template engine (`{{key}}` substitution with dot-notation lookups) that is kept byte-identical to the API's "test webhook" path, so a template verified in the dashboard behaves the same in production. Failed deliveries are picked up by a retry processor that runs every 10 seconds.

**Private destinations are blocked.** Delivery resolves the webhook host itself, refuses the request if any resolved address is loopback, private, link-local, CGNAT or otherwise non-public, and connects to exactly the address it checked. Redirects (at most 3) are re-checked on every hop. A blocked destination fails at once, without retries, with a generic error message.

If your webhook receivers live on your own network (a Docker service name or a LAN host), allow those ranges explicitly on the API **and** every runner:

| Variable                      | Description                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            | Default   |
| ----------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------- |
| `WEBHOOK_ALLOW_PRIVATE_CIDRS` | Comma-separated CIDRs webhooks may reach even though they are non-public, e.g. `172.18.0.0/16,10.20.0.0/16`. Entries must be at least `/8` (IPv4) or `/32` (IPv6); IPv6 entries must be inside `fc00::/7`. Loopback, `0.0.0.0/8`, link-local (including the cloud metadata address `169.254.169.254`), multicast and reserved ranges can never be allowed. A bad entry stops the API and the runner at startup. Response bodies from these receivers are not stored or shown; the HTTP status code is, in the delivery history. Keep it narrow: anything listed is reachable by every user's webhooks. | _(empty)_ |

---

## Auto-scaling

The API server can automatically provision and destroy runner VMs based on queue pressure. Disabled by default — set `SCALER_ENABLED=true` to opt in. Has zero impact on single-Droplet or docker-compose deployments.

### Providers

| Provider       | When to use                                                                              |
| -------------- | ---------------------------------------------------------------------------------------- |
| `noop`         | Default. Scaler runs but takes no action. Useful for testing config.                     |
| `local-docker` | Spins up runner containers on the same Docker daemon. Dev / single-host setups.          |
| `digitalocean` | Creates and destroys DigitalOcean Droplets. Requires `DO_TOKEN` and `SCALER_SSH_KEY_ID`. |

### Core scaler variables

| Variable                        | Default       | Description                                                                                                                                                                                                                                                              |
| ------------------------------- | ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `SCALER_ENABLED`                | `false`       | Set to `true` to start the scaling loop.                                                                                                                                                                                                                                 |
| `SCALER_PROVIDER`               | `noop`        | One of `noop`, `local-docker`, `digitalocean`.                                                                                                                                                                                                                           |
| `SCALER_MIN_RUNNERS`            | `1`           | Minimum runners kept warm at all times.                                                                                                                                                                                                                                  |
| `SCALER_MAX_RUNNERS`            | `5`           | Hard cap on provisioned runners. Clamped to `>= MIN_RUNNERS`.                                                                                                                                                                                                            |
| `SCALER_SCALE_UP_THRESHOLD`     | `5`           | Don't scale up unless `READY` queue depth exceeds this (and we're already at `MIN_RUNNERS`).                                                                                                                                                                             |
| `SCALER_RUNS_PER_RUNNER`        | `5`           | How many concurrent runs each runner can handle. Drives demand math: `desired = ceil(totalDemand / runsPerRunner)`.                                                                                                                                                      |
| `SCALER_POLL_INTERVAL_SECS`     | `30`          | How often the scaler evaluates demand.                                                                                                                                                                                                                                   |
| `SCALER_IDLE_TIMEOUT_SECS`      | `600`         | After the queue empties, wait this long before scaling down. Avoids thrashing during natural lulls.                                                                                                                                                                      |
| `SCALER_REAPER_DEAD_AFTER_SECS` | `180`         | A booting runner with no heartbeat for longer than this is marked `dead` and destroyed. Bump on slow apt mirrors.                                                                                                                                                        |
| `SCALER_MAX_READY_WAIT_SECS`    | `300`         | Starvation escalation: once the oldest `READY` run has waited longer than this, provision one extra runner even when demand math says none is needed. The capacity-side half of starvation protection; the runner's `RUNNER_MAX_READY_WAIT_SECS` is the claim-side half. |
| `SCALER_RUNNER_SIZE`            | `s-2vcpu-4gb` | Provider-specific instance size (DigitalOcean droplet slug).                                                                                                                                                                                                             |
| `SCALER_RUNNER_REGION`          | `nyc1`        | Provider-specific region.                                                                                                                                                                                                                                                |
| `SCALER_SSH_KEY_ID`             | _(empty)_     | DigitalOcean SSH key fingerprint or ID — required for `digitalocean` provider so you can shell in for forensics.                                                                                                                                                         |
| `SCALER_API_BASE_URL`           | _(empty)_     | URL the freshly-booted runner will call back to. Must be reachable from the runner VM.                                                                                                                                                                                   |

### Cloud / registry credentials

| Variable                 | Default     | Description                                                                                                                         |
| ------------------------ | ----------- | ----------------------------------------------------------------------------------------------------------------------------------- |
| `DO_TOKEN`               | _(empty)_   | DigitalOcean API token. `DIGITALOCEAN_TOKEN` is accepted as an alias.                                                               |
| `IMAGE_REGISTRY`         | _(empty)_   | Registry to pull actor images from (e.g. `ghcr.io/your-org`). Without it, runners require local image builds.                       |
| `IMAGE_REGISTRY_USER`    | _(empty)_   | Username for the registry login.                                                                                                    |
| `IMAGE_REGISTRY_TOKEN`   | _(empty)_   | Token / password for the registry login.                                                                                            |
| `REGISTRY_AUTH_PREFIXES` | _(empty)_   | Comma-separated repository prefixes, besides `IMAGE_REGISTRY`, whose pulls may use the runner's Docker config / credential helpers. |
| `DOCKER_CONFIG`          | `~/.docker` | Directory of the Docker client config the runner reads for `IMAGE_REGISTRY` credentials (see below).                                |
| `GHCR_TOKEN`             | _(empty)_   | GitHub Container Registry PAT. Inlined into the runner's cloud-init so it can `docker login ghcr.io` before pulling actor images.   |
| `GHCR_REPO`              | _(empty)_   | GHCR repository slug used for image lookups.                                                                                        |

#### How the runner finds registry credentials

Credentials are used only for images under `IMAGE_REGISTRY` or under a prefix in `REGISTRY_AUTH_PREFIXES`, and never for public images (`ALLOWED_IMAGE_PREFIXES`). Every other image is pulled anonymously, so a user can't point an actor at a private image the runner's credentials happen to reach. For an image that qualifies, the runner looks up credentials for its registry host, in this order:

1. `IMAGE_REGISTRY_USER` / `IMAGE_REGISTRY_TOKEN`, only for images under the `IMAGE_REGISTRY` path (for `ghcr.io/acme`: `ghcr.io/acme/...`, not `ghcr.io/acme-other/...`).
2. Docker's client config (`$DOCKER_CONFIG/config.json`, default `~/.docker/config.json` of the user running the runner):
   - a `credHelpers` entry for the host, e.g. `{"credHelpers": {"123.dkr.ecr.eu-west-1.amazonaws.com": "ecr-login"}}`;
   - otherwise `credsStore`, or an `auths` entry written by `docker login`.
3. No credentials: an anonymous pull.

To pull private images from another registry with a credential helper (ECR, GCP Artifact Registry, ACR), list its repository prefix in `REGISTRY_AUTH_PREFIXES`, e.g. `REGISTRY_AUTH_PREFIXES=123456789012.dkr.ecr.eu-west-1.amazonaws.com/actors`. Keep the prefixes narrow: any unclaimed repository under them that the runner's credentials can read can be claimed by the first non-admin user who sets it as an actor image (see [Actor Image Ownership](#actor-image-ownership)). If non-admin users share the install, set `IMAGE_OWNER_PREFIX` as well. Credential helpers run at every pull, so short-lived tokens (ECR, GCP Artifact Registry) never go stale. Install the helper binary (`docker-credential-<name>`) on the runner host's `PATH`. When the runner itself runs in a container, mount the config directory and set `DOCKER_CONFIG`. Credentials and helper output are never logged.

### Security flags

| Variable              | Default | Description                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------------- | ------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `SCALER_INSECURE_TLS` | `false` | ⚠️ **Opt-in TLS bypass.** When `true`, freshly-provisioned runners boot with `NODE_TLS_REJECT_UNAUTHORIZED=0`, disabling cert verification on every outbound HTTPS call. Only valid use case: trusted internal CAs / self-signed certs the runner can't otherwise verify. The API logs a warning at startup when set. **Do not enable on the public internet** — every call to your API, S3, or registries becomes MITM-vulnerable. |
| `METRICS_PUBLIC`      | `false` | When `true`, `GET /metrics` is exposed without auth. By default the endpoint is admin-only because it leaks process internals and per-route counters useful for fingerprinting. Use only when your Prometheus scraper can't pass an `Authorization` header (private network).                                                                                                                                                       |

### Status endpoint

`GET /v2/scaler/status` (admin-only) returns the live runner list, heartbeats, queue stats, and config. There is intentionally no `_PUBLIC` flag — the response includes runner IPs and provider config that have no public use case.

### Operational notes

- **Cloud-init secrets:** the cloud-init script that bootstraps each runner contains `DATABASE_URL`, `REDIS_URL`, and registry tokens in plaintext. On DigitalOcean this is readable from the metadata service (`http://169.254.169.254/metadata/v1/user-data`) by anything running on the VM, including actor containers if you don't firewall the metadata IP. Treat runner VMs as having access to those secrets.
- **Scaling math:** `desired = ceil((ready + running) / runsPerRunner)`, clamped to `[MIN_RUNNERS, MAX_RUNNERS]`. When the queue is empty, scale-down only happens after `IDLE_TIMEOUT_SECS` of continuous idleness — preventing churn during normal traffic dips.
- **Reaper:** runners with no heartbeat for `REAPER_DEAD_AFTER_SECS` are marked `dead` and destroyed every tick, independent of demand. Failed destroys stay in the runner list so the next tick retries — this preserves capacity accounting.
