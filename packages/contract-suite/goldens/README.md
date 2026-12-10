# Goldens

Golden answers recorded from real Apify, one file per scenario: `<resource>/<scenario>.json`.

This directory is empty until the first recording. Until then every "matches the golden" test is skipped with the note `no golden`, while the "runs and holds its semantics" tests still run.

- Write them only with the recorder (`APIFY_TOKEN=... npm run record --workspace=@crawlee-cloud/contract-suite`), never by hand and never from another server.
- They are normalised (no ids, timestamps, usernames, emails, hosts or tokens; see `../README.md`), and the recorder refuses to write a file that still contains the token, the account's identity or a token-shaped string.
- Review a refresh diff like code: it is a change in Apify's behaviour.
