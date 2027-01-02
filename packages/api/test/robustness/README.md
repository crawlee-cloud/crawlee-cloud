# Input robustness suite

Item 3 of the 2.0.0 test plan (#217): oversized, malformed and random bodies and
query strings against every route of the real API, running with a capped heap.

```bash
npm run build
# DATABASE_URL, REDIS_URL, S3_* as for the integration tests
npm run test:robustness --workspace=@crawlee-cloud/api
```

## What it does

1. Runs the built migrations, then starts `dist/index.js` in a child process
   with `node --max-old-space-size=256` and a random admin account.
   `route-probe.mjs` is preloaded (`--import`) and writes the app's real route
   list through Fastify's `fastify.initialization` diagnostics channel.
2. Creates one of each resource (actor, version, build, run, dataset, store and
   record, queue and request, webhook, schedule, API key), so requests reach the
   handlers' validation instead of a 404.
3. Sends every case to every route, one at a time, as the admin (JWT) and a
   subset without credentials:
   - every route: the query cases. Each known query parameter alone with two
     hostile values drawn per route (negative, `abc`, empty, repeated, NUL,
     8000 characters, `1e309`, 20 digits), all parameters at once with each
     value but the long one, prototype and bracket keys, 2000 parameters and
     bad percent-encoding (plus, once, a query over Node's 16 KiB header
     limit, which is answered before routing);
   - POST, PUT and PATCH routes also get the body cases: no body, empty JSON,
     XML and multipart content types, invalid JSON, invalid UTF-8, JSON
     scalars, 10k and 200k deep nesting, a 1M-item array, `__proto__` and
     `constructor.prototype` keys, bodies over the 10 MiB limit (with a
     Content-Length, chunked, octet-stream), gzip and brotli bombs (64 MiB
     inflated), invalid gzip, an unknown encoding, every field of a valid seed
     body replaced by each of 18 values (wrong types, NUL, lone surrogates, a
     1M-item array, a 300k-key object, a 9 MiB string, 10k nesting), 20 seeded
     fuzz bodies and random bytes.
4. Fails a case on a 5xx, a non-4xx where the input is invalid whatever the
   route, an error without the `{ error: { type, message } }` envelope, an
   error answer more than 4 times the request (and over 1 MiB), no answer in
   30 s, an answer slower than 15 s, or the API dying. A dead API is restarted
   and the run goes on, so one run reports every failure.
5. Checks the API still answers `/health/live` and its peak RSS stayed under
   768 MiB (Linux only): the heap is capped at 256 MiB, and a run peaks at
   550 to 620 MiB with the 10 MiB request buffers.

## Coverage of new routes

`inventory.ts` holds what can't be derived: a valid seed body per body route
(`BODY_SEEDS`), the fixture for each path parameter (`PATH_PARAMS`) and the
excluded routes with a reason (`EXCLUDED`). A route missing from these fails
`test/robustness-inventory.test.ts`, which runs with `npm test` and needs no
infrastructure, and the same check in this suite on the real process.

## Known failures

`expected-failures.json` lists the case IDs (`METHOD url :: case :: auth`) that
fail today, each with a reason. The run fails on any failure not listed (a
regression) and on any listed case that passes (remove it: the list only
shrinks). Regenerate it from a run's report with `ROBUSTNESS_REPORT=path`.

## Settings

| Variable                            | Default | Meaning                                              |
| ----------------------------------- | ------- | ---------------------------------------------------- |
| `ROBUSTNESS_SEED`                   | `217`   | Seed of the fuzz and query draws                     |
| `ROBUSTNESS_FUZZ_RUNS`              | `20`    | Fuzz bodies per body route                           |
| `ROBUSTNESS_QUERY_VALUES_PER_PARAM` | `2`     | Hostile values per query parameter and route (max 8) |
| `ROBUSTNESS_HEAP_MB`                | `256`   | `--max-old-space-size` of the API                    |
| `ROBUSTNESS_MAX_RSS_MB`             | `768`   | Peak RSS bound                                       |
| `ROBUSTNESS_REQUEST_TIMEOUT_MS`     | `30000` | A case with no answer by then is a hang              |
| `ROBUSTNESS_SLOW_MS`                | `15000` | A slower answer is a failure                         |
| `ROBUSTNESS_PORT`                   | `3390`  | Port of the API under test                           |
| `ROBUSTNESS_ONLY`                   |         | Comma-separated substrings of case IDs to run        |
| `ROBUSTNESS_REPORT`                 |         | Write every failure as JSON to this file             |
| `ROBUSTNESS_PROGRESS_FILE`          |         | Append one line per case, as the run goes            |

A run with another seed or more draws finds more, and its failures are not all
in the known list: use `ROBUSTNESS_REPORT` to read them.
