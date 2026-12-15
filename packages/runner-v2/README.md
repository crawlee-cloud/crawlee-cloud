# @crawlee-cloud/runner-v2

The runner for the runner protocol v2. It runs on your machine, enrolls once with a one-time token, and keeps one outbound, signed WebSocket to the API. It needs no inbound ports.

**Status:** private (not published) until it runs Actors. This first version enrolls, connects and stays online, but takes no runs. It reports `slots: 0`, so the API never offers it work. Running Actors (job specs, leases, the container sandbox) comes next.

## Run it

```sh
docker run -d --name runner --restart unless-stopped \
  -v /var/run/docker.sock:/var/run/docker.sock \
  -v runner-data:/data \
  -e RUNNER_API_URL=https://<your API host> \
  -e RUNNER_ENROLL_TOKEN=<one-time token from the dashboard> \
  -e RUNNER_ALLOWED_IMAGES='ghcr.io/<your-org>/*' \
  <runner image built from docker/Dockerfile.runner-v2>
```

One runner per machine. Add machines to add capacity: the API spreads queued runs over every connected runner with free slots and memory. Each machine enrolls with its own token and keeps its own `/data` volume. Never copy a volume to another machine.

## Settings

| Variable                                         | Default              | Meaning                                                                                                                                                                       |
| ------------------------------------------------ | -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RUNNER_API_URL`                                 | required             | API origin, without `/v2`. https only (plain http only to localhost).                                                                                                         |
| `RUNNER_ENROLL_TOKEN`                            | none                 | One-time token. Needed only for the first start.                                                                                                                              |
| `RUNNER_ALLOWED_IMAGES`                          | required             | Comma-separated image patterns this machine may run. `*` matches anything. Registry paths (`ghcr.io/acme/*`) or local names (`crawlee-cloud/actor-*`). A bare `*` is refused. |
| `RUNNER_DATA_DIR`                                | `/data`              | Where `identity.json` (keys, mode 0600) is kept.                                                                                                                              |
| `RUNNER_NAME`                                    | host name            | Shown in the dashboard.                                                                                                                                                       |
| `RUNNER_MEMORY_MB`                               | the machine's memory | Memory reported to the API.                                                                                                                                                   |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | none                 | Only for an API behind Cloudflare Access. Set both or neither.                                                                                                                |

## Behaviour

- **First start:** makes an Ed25519 signing key and an X25519 encryption key, registers the public halves with the token, and saves the identity to `/data/identity.json`. Later starts reuse it, so no new token is needed.
- **Every connection:** signs the server's challenge (`CHALLENGE_CONTEXT` from `@crawlee-cloud/runner-protocol`, then workspace, runner and nonce), then pings every 15 s and reports metrics every 60 s.
- **Reconnects:** backs off exponentially with jitter, up to 60 s. Honours `Retry-After` on 429 and 503. A frozen account (403 or close code 4423) is retried every 5 minutes.
- **Stops for good, exit code 1:** if the runner is revoked (4403), its signature is refused (4401), the API no longer knows it (401/404), or Access redirects the connection.
  It records why in `/data/stopped.json`. When Docker restarts the container, the runner reads that file, logs the reason and waits without connecting. To use the machine again, remove the volume (or `stopped.json` and `identity.json`) and enroll with a new token.
- **Sign-in deadline:** if the API accepts the connection but doesn't finish the sign-in within 30 s, the runner drops it and reconnects.
- **Before enrolling:** checks that `/data` is writable, so the one-time token is never spent on keys that can't be saved.
