# @crawlee-cloud/contract

```bash
npm install @crawlee-cloud/contract zod@^3.24
```

The request schemas (Zod) and pure helpers of Crawlee Cloud's Apify-compatible API v2. The Crawlee Cloud API server validates with them, and any other server that implements the same API can import them so both accept and reject the same requests.

- `schemas/`: request bodies and query strings per resource (actors, runs, datasets, key-value stores, request queues, schedules, webhooks, store, users, registry).
- `dataset-items.ts`: list-items parameter parsing (`fields`, `omit`, boolean flags) and the item projection.
- `encoding.ts`: UTF-8 byte length and lenient base64 decoding with Node's `Buffer` rules; input containing a character at or above U+0100, which `Buffer` handles differently across Node releases, is rejected.

The package is runtime-neutral: it uses no Node built-ins and compiles without Node types, so it runs on Node, in browsers and on edge runtimes.

```ts
import { ActorRunQuerySchema, CreateDatasetSchema } from '@crawlee-cloud/contract';

const query = ActorRunQuerySchema.parse(request.query); // throws a ZodError on invalid input
```

zod is a peer dependency, so the schemas are built with your copy of zod and `instanceof ZodError` checks in your error handler keep working. The package is ESM only and ships its TypeScript source next to `dist/`, so source maps and go-to-definition resolve.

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
