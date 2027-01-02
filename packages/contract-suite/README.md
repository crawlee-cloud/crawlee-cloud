# @crawlee-cloud/contract-suite (private)

An HTTP contract suite for the Apify API v2. It runs scenarios with the real [`apify-client`](https://www.npmjs.com/package/apify-client) (and raw HTTP where the client hides what matters, such as `Content-Type`) against **any Apify-compatible base URL**, and compares the answers with golden files recorded from real Apify.

It covers datasets (every list-items parameter and all 7 formats), key-value stores, request queues (locks and batch operations), Actors, versions and builds, tasks, runs (including run-sync), schedules, webhooks and dispatches, logs, `users/me` and the error envelope. Scenarios that need a platform able to build and run Actors use real Apify SDK and Crawlee Actors (`fixtures/actors/`).

The suite is expected to be red against Crawlee Cloud at first: it records what Apify does, and the API is brought to parity scenario by scenario.

## Layout decision

**Decision:** a separate private workspace package, `packages/contract-suite`, next to `@crawlee-cloud/contract`.

**Alternatives considered:**

- `packages/contract/suite/` inside the published contract package. Rejected: the suite needs Node-only dependencies (`apify-client`, `node:fs`, `node:child_process`, vitest). Keeping them out of the contract's main entry would rely on `files`/`exports` discipline forever, and the contract package's tsconfig deliberately has no Node types.
- Inside `packages/api/test/`. Rejected: the suite must run against servers other than this API, and must not import the API's code.

**Why:** the contract package stays runtime-neutral and small, the suite can depend on whatever a Node test runner needs, and it is never published (it is `private`).

## Two tests per scenario

Each scenario (in `suite/*.contract.ts`) produces two tests:

1. **runs and holds its semantics**: runs the scenario against the target. The scenario's assertions are golden-free semantics from the Apify API reference (for example: `limit=3&offset=2` returns items 3 to 5, `desc` reverses, `fields` projects, a lock held by one `clientKey` cannot be prolonged by another). A missing endpoint or a wrong answer fails here, with or without goldens.
2. **matches the golden**: normalises what the scenario observed and compares it with `goldens/<resource>/<scenario>.json`. If the golden does not exist yet, the test is **skipped with the note `no golden`** (not passed, not crashed).

## Running against a server

```bash
CONTRACT_BASE_URL=https://api.example.com \
CONTRACT_TOKEN=... \
npm run contract --workspace=@crawlee-cloud/contract-suite
```

| Variable                 | Meaning                                                                                                                                                                                                                                  |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `CONTRACT_BASE_URL`      | Server root (the client appends `/v2`; a trailing `/v2` is stripped). Unset: the whole suite is skipped.                                                                                                                                 |
| `CONTRACT_TOKEN`         | API token for that server. Never printed; scrubbed from observations.                                                                                                                                                                    |
| `CONTRACT_CAPABILITIES`  | Comma list of what the target can do beyond the API: `actors` (build and run Actors from source files), `webhook-delivery` (deliver webhooks to `CONTRACT_WEBHOOK_URL`). Scenarios needing a missing capability are skipped with a note. |
| `CONTRACT_EXTRA_HEADERS` | JSON object of headers added to every request, for targets behind an access proxy. Not echoed on parse errors.                                                                                                                           |
| `CONTRACT_WEBHOOK_URL`   | Request URL used by webhook scenarios. Default `https://example.com/contract-webhook`.                                                                                                                                                   |
| `CONTRACT_GOLDENS_DIR`   | Goldens directory. Default `goldens/` in this package.                                                                                                                                                                                   |
| `CONTRACT_MAX_RETRIES`   | apify-client retries per request. Default 2; use 0 against a local server so failures are fast.                                                                                                                                          |

Every resource the suite creates is named `contract-<tag>-...` (one random tag per run) and deleted after its scenario, so the suite can run against shared servers.

### Against a local Crawlee Cloud API

`scripts/start-core.sh` is what CI runs: it migrates the database, starts the built API with a throwaway admin, creates an API key and writes `CONTRACT_BASE_URL`/`CONTRACT_TOKEN` to an env file. `scripts/local-infra.sh` starts PostgreSQL, Redis and MinIO in containers on non-default ports.

```bash
eval "$(packages/contract-suite/scripts/local-infra.sh up)"
npm run build
packages/contract-suite/scripts/start-core.sh /tmp/contract-target.env
set -a; . /tmp/contract-target.env; set +a
CONTRACT_MAX_RETRIES=0 npm run contract --workspace=@crawlee-cloud/contract-suite
kill "$(cat packages/contract-suite/.core-api.pid)"
packages/contract-suite/scripts/local-infra.sh down
```

The API alone does not run Actors (that needs a runner and an image build path), so leave `CONTRACT_CAPABILITIES` empty unless the target has them.

### In CI

The `contract-suite` job in `.github/workflows/ci.yml` ("Contract suite vs API (known failures)") boots the API this way and runs `npm run contract:ci`. It needs no secrets.

`contract:ci` runs the suite and compares the scenarios that failed with [`known-failures.json`](known-failures.json), a list of `{ "id": "<resource>/<scenario id>", "reason": "..." }` entries for the scenarios the API does not pass yet (with no capabilities, as in CI). A scenario fails when any of its two tests fails. The command exits 1 when:

- a scenario fails that is not listed: a regression, or a new scenario the API does not pass (fix the API, or list the scenario with a reason);
- a listed scenario passes, is skipped or no longer exists: remove it from the list, so the list only shrinks;
- a suite file cannot run, vitest fails without a failing test, or no scenario ran at all (no `CONTRACT_BASE_URL`).

`webhooks/test-dispatch` depends on the outside receiver at `CONTRACT_WEBHOOK_URL`: its result can change with that host, not only with the API.

## Recording goldens

Goldens come from real Apify only. Recording needs an Apify API token in the environment; it runs every scenario (all capabilities on) against `https://api.apify.com`, and writes one normalised golden per scenario that passed its semantics. Recording spends a few Apify credits (two small Actor builds and a handful of short runs).

```bash
APIFY_TOKEN=... npm run record --workspace=@crawlee-cloud/contract-suite
APIFY_TOKEN=... npm run record --workspace=@crawlee-cloud/contract-suite -- datasets   # one file
```

- The recorder refuses to run without `APIFY_TOKEN`, and refuses to run in CI unless `CONTRACT_RECORD_IN_CI=1` (meant for a dedicated scheduled refresh job with the token as a secret).
- The token is passed to the suite process as `CONTRACT_TOKEN` only, and never printed or written.
- A scenario whose semantics fail against Apify is **not** recorded: that means the scenario assumes something Apify does not do, and the scenario must be fixed.
- `CONTRACT_RECORD=1` set by hand cannot write into `goldens/` from a server other than Apify.
- The pre-write check also refuses IP addresses, and checks a percent-decoded copy of the golden.
- The recorder reads `users/me` first to learn the account's id, username and email; if that fails, recording stops (fail closed) rather than risk unscrubbed goldens. Scenarios observe `users/me` as shape only.
- Before a golden is written it is checked for the token, the account's user id, username and email, and anything token-shaped; any hit aborts the write.
- `CONTRACT_RECORD_BASE_URL` (with `CONTRACT_GOLDENS_DIR` pointing to a scratch directory) runs the recorder against another server, to test the recorder itself. Never commit goldens recorded that way.

### Refreshing

Re-run the recorder (all of it, or a file filter) and review the diff like code: a changed golden is a change in Apify's behaviour that the API may now need to follow. Goldens carry the recording date and `apify-client` version; keep refreshes on a schedule (for example monthly, or when `apify-client` publishes a minor release).

## Normalisation

`src/normalize.ts` turns an observation into an account-free, stable document. The same function runs on both sides (recording and comparing), so different ids, hosts and timestamps from two servers map to the same golden:

| What                                                                                                                                                                                                                                                                                                                                    | Becomes                                                     |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------- |
| string values under `id` or `*Id` keys (server-chosen ids), and the same ids anywhere inside other strings (URLs, logs), as well as the ids of resources the scenario created (`ctx.knownId`, which the `create*` helpers call)                                                                                                         | `<id>`                                                      |
| timestamps under `*At`/`*Date`/`*Time` keys, and ISO 8601 / RFC 2822 dates inside strings (RSS, XML, HTML, logs)                                                                                                                                                                                                                        | `<timestamp>`                                               |
| `username`, `email`                                                                                                                                                                                                                                                                                                                     | `<username>`, `<email>`                                     |
| the token, the `CONTRACT_EXTRA_HEADERS` values, the account's user id, username and email anywhere (raw, percent-encoded, JSON-escaped, any case; see the limits below); token-shaped strings; `token=` query parameters                                                                                                                | `<redacted>`                                                |
| `signature=` query parameters                                                                                                                                                                                                                                                                                                           | `<signature>`                                               |
| the target's origin inside strings                                                                                                                                                                                                                                                                                                      | `<base>`                                                    |
| the run tag in resource names                                                                                                                                                                                                                                                                                                           | `<tag>`                                                     |
| every number under volatile keys (`stats`, `usage`, `readCount`, `storageBytes`, `durationMillis`, and so on)                                                                                                                                                                                                                           | `<number>`                                                  |
| any value under a key matching `password`, `secret`, `token`, `apikey` or ending in `key` (except `key`, `uniqueKey`, `clientKey`, `idempotencyKey`, `exclusiveStartKey`, `nextExclusiveStartKey`, `isSecret`), and the whole `proxy` and `profile` subtrees; the pre-write check refuses a golden where such a key still holds a value | `<redacted>`                                                |
| `clientIp` (and `ip`, `ipAddress`, `remoteAddress`); IPv4/IPv6 addresses inside strings                                                                                                                                                                                                                                                 | `<redacted>`, `<ip>`                                        |
| `userAgent` and `buildNumber` strings; `containerUrl` and `*.runs.apify.net` hosts; the webhook request URL (`CONTRACT_WEBHOOK_URL`, only as a whole URL); `https://console.apify.com`                                                                                                                                                  | `<string>`, `<container-url>`, `<webhook-url>`, `<console>` |
| presigned-URL parameters (`X-Amz-*`, `Signature`, `Expires`, `Credential`, `Policy`, `Key-Pair-Id`) and AWS access key ids                                                                                                                                                                                                              | `<redacted>`                                                |
| `error.message` (prose differs between servers; `type` and status carry the contract)                                                                                                                                                                                                                                                   | `<string>`                                                  |
| object keys                                                                                                                                                                                                                                                                                                                             | sorted, so goldens diff well                                |

Limits of account-value scrubbing:

- Values of 8 characters or more, and anything with an `@`, are matched as case-insensitive substrings. Shorter ones (a 3 to 7 character username) are matched in exact case and only as a whole word or path segment, so a username `run` does not eat `RUNNING` or `/actor-runs`. So with the username `alice`, `ALICE` is left as is, and the pre-write check does not catch it either. Values under 3 characters are not scrubbed.
- Object keys are never scrubbed of account values (the token and `CONTRACT_EXTRA_HEADERS` values, and server ids, are still replaced in keys). A username that is also, or is part of, a field name (`status`, `contenttype`) therefore leaves that key alone, so comparing against a target with such a username still works; recording from such an account is refused by the pre-write check.

Binary bodies (xlsx) are recorded as their first four bytes (`504b0304`, a zip archive).

`src/match.ts` compares shape and semantics, not bytes: every key in the golden must be present (extra keys are allowed), placeholders match any value of their kind, other values must be equal, arrays must have the same length.

## Writing a scenario

```ts
defineContractSuite('datasets', [
  {
    id: 'my-scenario', // golden file name
    title: 'what it checks',
    requires: ['actors'], // optional capabilities
    async run(ctx) {
      const ds = await createDataset(ctx, 'ds-mine'); // deleted afterwards
      ctx.observe('dataset', await ctx.client.dataset(ds.id).get()); // goes into the golden
      const r = await ctx.capture('update', () =>
        ctx.client.dataset(ds.id).update({ name: ctx.name('x') })
      );
      expectOk(r); // the result or the error (status, type) is observed either way
    },
  },
]);
```

Only assert semantics you are sure Apify has (the recorder will tell you otherwise); for anything uncertain, observe it and let the golden decide.

Keep observations comparable across servers:

- Arrays are compared element by element. Sort lists whose order no contract fixes (for example by `uniqueKey`) before observing them, or observe only their counts.
- Observe a field list with `keySet(value)` (an object), not `Object.keys(value)` (an array), so a server that returns extra fields still matches.
- Read request queue counters with `settledQueue`: Apify updates them asynchronously.
- Register ids you create outside the helpers with `ctx.knownId(id)`, so they are replaced inside URLs too.
