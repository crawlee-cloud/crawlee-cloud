# @crawlee-cloud/contract

The request schemas (Zod) and pure helpers of Crawlee Cloud's Apify-compatible API v2. The Crawlee Cloud API server validates with them, and any other server that implements the same API can import them so both accept and reject the same requests.

- `schemas/`: request bodies and query strings per resource (actors, runs, datasets, key-value stores, request queues, schedules, webhooks, store, users, registry).
- `dataset-items.ts`: list-items parameter parsing (`fields`, `omit`, boolean flags) and the item projection.
- `encoding.ts`: UTF-8 byte length and lenient base64 decoding with Node's `Buffer` rules; input containing a character at or above U+0100, which `Buffer` handles differently across Node releases, is rejected.

The package is runtime-neutral: it uses no Node built-ins and compiles without Node types, so it runs on Node, in browsers and on edge runtimes.
