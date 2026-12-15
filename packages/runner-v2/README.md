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
- **Dead connections:** the API answers every ping with a pong. If nothing arrives for 45 s (three pings), the runner drops the connection and reconnects, so a connection silently cut by a NAT or load balancer doesn't leave it offline.
- **Reconnects:** backs off exponentially with jitter, up to 60 s. Honours `Retry-After` on 429 and 503, kept between 1 s and 5 minutes. A frozen account (403 or close code 4423) is retried every 5 minutes.
- **Unknown runner (HTTP 401/404 before the connection opens):** logged and retried every 5 minutes, without exiting. The answer could come from a proxy in front of the API, so the runner never stops for good on it. If the runner was removed, stop the container and enroll again with a new token.
- **Stops for good, exit code 1:** if the API's runner endpoint closes the connection because the runner is revoked (4403) or its signature is refused (4401).
  It records why in `/data/stopped.json`. When Docker restarts the container, the runner reads that file, logs the reason and waits without connecting. The record is honoured even if `identity.json` is later damaged. To use the machine again, remove the volume (or `stopped.json` and `identity.json`) and enroll with a new token.
- **Access redirect:** exits with code 1 and a hint to set `CF_ACCESS_CLIENT_ID` and `CF_ACCESS_CLIENT_SECRET`, without recording a stop.
- **Sign-in deadline:** if the API accepts the connection but doesn't finish the sign-in within 30 s, the runner drops it and reconnects.
- **Refused enrollment:** a rate limit (429, honouring `Retry-After` between 5 s and 5 minutes) or the workspace's runner limit (403 `plan-limit-reached`, every 5 minutes) leaves the token unspent, so the runner retries the same token until it expires. Any other refusal stops it with "Make a new token in the dashboard".
- **Before enrolling:** checks that `/data` is writable, so the one-time token is never spent on keys that can't be saved.
- **Lost answer at enrollment:** the new keys are saved in `/data/enroll-pending.json` (0600, tied to the API and the token's hash) before the token is sent. If the API's answer is lost, the retry sends the same keys and the API answers with the same runner, so the token isn't wasted. Needs an API that replays a spent token for the same keys.
