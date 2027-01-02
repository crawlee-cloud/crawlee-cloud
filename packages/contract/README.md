# @crawlee-cloud/contract

```bash
npm install @crawlee-cloud/contract zod@^4.6.6
```

The request schemas (Zod) and pure helpers of Crawlee Cloud's Apify-compatible API v2. The Crawlee Cloud API server validates with them, and any other server that implements the same API can import them so both accept and reject the same requests.

- `schemas/`: request bodies and query strings per resource (actors, runs, datasets, key-value stores, request queues, schedules, webhooks, store, users, registry).
- `dataset-items.ts`: list-items parameter parsing (`fields`, `omit`, boolean flags) and the item projection.
- `encoding.ts`: UTF-8 byte length and lenient base64 decoding with Node's `Buffer` rules; input containing a character at or above U+0100, which `Buffer` handles differently across Node releases, is rejected.
- `constants.ts`: run statuses, webhook event types, store page sizes and the actor definition size caps.
- `responses.ts`: the response types of each resource (below).
- `pagination.ts`: `listPage`, the list envelope.
- `run-status.ts`: the runner protocol's run statuses and their Apify status.

The package is runtime-neutral: it uses no Node built-ins and compiles without Node types, so it runs on Node, in browsers and on edge runtimes.

```ts
import { ActorRunQuerySchema, CreateDatasetSchema } from '@crawlee-cloud/contract';

const query = ActorRunQuerySchema.parse(request.query); // throws a ZodError on invalid input
```

zod 4 (`^4.6.6`) is a peer dependency, so the schemas are built with your copy of zod and `instanceof ZodError` checks in your error handler keep working. A failed parse lists its problems in `error.issues`.

**Breaking in 2.0:** the peer dependency moved from `zod ^3.24.0` to `zod ^4.6.6`, because zod 3 has an unpatched high-severity advisory ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5)). Install zod 4 alongside the package. The schemas accept the same requests as before, except non-finite numbers and integers beyond ±2^53-1; the issues they report use zod 4's codes and messages (see the [changelog](https://github.com/crawlee-cloud/crawlee-cloud/blob/main/CHANGELOG.md)).

### Without zod: `@crawlee-cloud/contract/helpers`

The constants and pure helpers are also exported without the schemas. Nothing behind this entry point imports zod, so it doesn't load it:

```ts
import { RUN_STATUSES, parseKeyList, buildItemProjection } from '@crawlee-cloud/contract/helpers';
```

It exports `constants.ts`, `limits.ts`, `encoding.ts`, `responses.ts`, `pagination.ts`, `run-status.ts` and the list-items helpers `parseKeyList` and `buildItemProjection`. `isTrueQuery` validates with zod, so it is only in the main entry point, which also exports everything listed here. The package is ESM only and ships its TypeScript source next to `dist/`, so source maps and go-to-definition resolve.

### Response shapes

Types for the `data` of each response: `Actor`, `ActorListItem`, `ActorVersion`, `Build`, `Run`, `Dataset`, `KeyValueStore`, `KeyValueStoreKeys`, `RequestQueue`, `QueueRequest`, `RequestQueueHead`, `LockedRequestQueueHead`, `RequestRegistration`, `BatchAddResult`, `RequestLock`, `Webhook`, `WebhookDelivery`, `Schedule`, `UserMe` and `StoreActor`, plus a `*List` page type for each list. They are what Crawlee Cloud's API returns: Apify's fields and Crawlee Cloud's own (marked as extensions in the doc comments). A key that is sometimes left out is optional; one that is always there but may be null says `| null`.

Timestamps are ISO strings on the wire. A server that builds responses from `Date` objects passes its date type, so the compiler checks its serializers:

```ts
import { listPage, type Run, type RunList } from '@crawlee-cloud/contract/helpers';

function formatRun(row: RunRow): Run<Date> {
  return { id: row.id, startedAt: row.started_at /* ... */ };
}

const page: RunList<Date> = listPage(rows.map(formatRun), { total, offset, limit, desc: true });
// { total, count: rows.length, offset, limit, desc, items }
```

apify-client 3 validates responses against Apify's OpenAPI spec and throws when a required key is missing. `APIFY_REQUIRED_KEYS` lists those keys per shape (the compiler checks each list against the type), and `missingApifyKeys(shape, value)` returns the ones a value lacks (absent or `undefined`; `null` counts as present):

```ts
missingApifyKeys('run', body.data); // [] when it conforms
```

### Run statuses

`RUN_STATUSES` are Apify's (`READY`, `RUNNING`, `SUCCEEDED`, `FAILED`, `TIMING-OUT`, `TIMED-OUT`, `ABORTING`, `ABORTED`). A control plane running the runner protocol v2 ([`@crawlee-cloud/runner-protocol`](../runner-protocol)) keeps its own lifecycle, `PROTOCOL_RUN_STATUSES`, and maps it for the API:

| Internal                         | API          |
| -------------------------------- | ------------ |
| `QUEUED`, `LEASED`, `STARTING`   | `READY`      |
| `RUNNING`, `LOST`                | `RUNNING`    |
| `ABORTING`                       | `ABORTING`   |
| `TIMING_OUT`                     | `TIMING-OUT` |
| `SUCCEEDED`, `FAILED`, `ABORTED` | the same     |
| `TIMED_OUT`                      | `TIMED-OUT`  |

`toApifyRunStatus(status)` maps one; `protocolRunStatusesFor('READY')` gives the internal statuses behind an API status (for a list filter); `isRunStatus` and `isTerminalRunStatus` check a string. The protocol package has no dependencies, so the mapping is also kept there (`APIFY_STATUS`); a test here checks the two agree.

## Versioning

The package is versioned in lockstep with Crawlee Cloud (the same `vX.Y.Z` tag as the API and CLI), so a release may publish a version with no change to the schemas. A schema change that rejects requests the previous version accepted is called out in the [changelog](https://github.com/crawlee-cloud/crawlee-cloud/blob/main/CHANGELOG.md).

## Publishing (maintainers)

The `v*` tag workflow ([`.github/workflows/publish-cli.yml`](../../.github/workflows/publish-cli.yml)) publishes this package after the CLI, with provenance, through npm trusted publishing. `prepack` cleans and builds `dist/`.

npm's trusted-publisher setting only exists once a package does, so the first version is published by hand, once:

```bash
cd packages/contract
npm login                      # an account with publish rights on the @crawlee-cloud scope
npm publish --access public    # `prepack` builds dist/
```

Then, on npmjs.com, open the package's settings, add a trusted publisher for GitHub Actions with the `crawlee-cloud/crawlee-cloud` repository and the `publish-cli.yml` workflow, and set publishing access to require two-factor authentication and disallow tokens. Until the first version exists, the workflow skips this package with a warning instead of failing the release.
