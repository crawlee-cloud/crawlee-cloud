# @crawlee-cloud/runner-v2

The runner for the runner protocol v2. It runs on your machine, enrolls once with a one-time token, and keeps one outbound, signed WebSocket to the API. It needs no inbound ports.

**Status:** private (not published). It enrolls, connects and stays online. It runs Actors only when you set `RUNNER_SLOTS` above 0. With the default (0) it reports no capacity, so the API never offers it work and nothing about an existing install changes.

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

| Variable                                         | Default                | Meaning                                                                                                                                                                                                                                                                                                                                                                                                                     |
| ------------------------------------------------ | ---------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `RUNNER_API_URL`                                 | required               | API origin, without `/v2`. https only (plain http only to localhost).                                                                                                                                                                                                                                                                                                                                                       |
| `RUNNER_ENROLL_TOKEN`                            | none                   | One-time token. Needed only for the first start.                                                                                                                                                                                                                                                                                                                                                                            |
| `RUNNER_ALLOWED_IMAGES`                          | required               | Comma-separated image patterns this machine may run. `*` matches anything. Registry paths (`ghcr.io/acme/*`) or local names (`crawlee-cloud/actor-*`). A bare `*` is refused. An image that is pulled must name its registry host (its first path component has a `.` or `:`, or is `localhost`); a host-less name such as `crawlee-cloud/actor-*` matches local images only, so it can never cause a pull from Docker Hub. |
| `RUNNER_SLOTS`                                   | `0`                    | Runs this machine executes at once. 0 turns execution off. Above 0, the runner needs the Docker socket and reports this many slots.                                                                                                                                                                                                                                                                                         |
| `RUNNER_CPUS`                                    | the machine's CPUs     | CPUs shared among runs. Each container gets this many times its share of the memory (`NanoCpus`). Must not exceed the Docker daemon's CPU count (checked against a real daemon: it rejects a larger value at create); on Docker Desktop that is the VM's, not the host's.                                                                                                                                                   |
| `RUNNER_LEASE_GRACE_SECS`                        | `900`                  | How long past a lease's TTL the runner waits to hear from the API before it kills a run (see Lease deadline).                                                                                                                                                                                                                                                                                                               |
| `RUNNER_PULL_TIMEOUT_SECS`                       | `1800`                 | The longest one image pull may take (10 to 86400 seconds). Every other Docker call is abandoned after 2 minutes; a wait for a container to exit has no limit. A call that times out fails the run (or, for a revoked run, is cleaned up when it returns).                                                                                                                                                                   |
| `RUNNER_DOCKER_SOCKET`                           | `/var/run/docker.sock` | Docker Engine socket to use.                                                                                                                                                                                                                                                                                                                                                                                                |
| `RUNNER_PIDS_LIMIT`                              | `1024`                 | Process limit for each Actor container.                                                                                                                                                                                                                                                                                                                                                                                     |
| `RUNNER_JOBSPEC_SIGNING_KEY`                     | from enrollment        | Override for the control plane's job-spec signing key (raw base64 of the 32-byte Ed25519 public key). Normally pinned at enrollment.                                                                                                                                                                                                                                                                                        |
| `RUNNER_DATA_DIR`                                | `/data`                | Where `identity.json` (keys, mode 0600) is kept.                                                                                                                                                                                                                                                                                                                                                                            |
| `RUNNER_NAME`                                    | host name              | Shown in the dashboard.                                                                                                                                                                                                                                                                                                                                                                                                     |
| `RUNNER_MEMORY_MB`                               | the machine's memory   | Memory reported to the API.                                                                                                                                                                                                                                                                                                                                                                                                 |
| `RUNNER_APIFY_PROXY_HOST`                        | unset                  | Tests and explicit setups only: `host` or `host:port` of the one upstream, besides proxy.apify.com:8000, that an `apify`-mode job spec may name (and that may then be a local address). Never set it on a production runner.                                                                                                                                                                                                |
| `RUNNER_SELF_CONTAINER`                          | detected               | The runner's own container (name or id), when it runs in one. Needed only for the proxy gateway, and only when it cannot be found by its host name (see Proxy gateway).                                                                                                                                                                                                                                                     |
| `CF_ACCESS_CLIENT_ID`, `CF_ACCESS_CLIENT_SECRET` | none                   | Only for an API behind Cloudflare Access. Set both or neither.                                                                                                                                                                                                                                                                                                                                                              |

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

## Running Actors

Set `RUNNER_SLOTS` above 0 and mount the Docker socket. The control plane then offers runs with a sealed job spec.

1. **Open the spec.** The spec travels sealed to this runner's X25519 key (HKDF-SHA256 with salt = ephemeral key + runner key and info `crawlee-cloud-jobspec-v1`, AES-256-GCM, AAD = `<runId>\n<epoch>`). The plaintext is `{spec, sig}`; `sig` is an Ed25519 signature over `crawlee-cloud-jobspec-v1\n` + the spec text. The verifying key is the one the API returned at enrollment (`jobSpecSigningKey`, stored in `identity.json`), so a spec nobody signed is refused.
2. **Check it.** The shared checks from `@crawlee-cloud/runner-protocol` (`checkJobSpec`) reject anything outside the runner's rules, then this runner's own `RUNNER_ALLOWED_IMAGES` decides which images may run. The protocol check is given only the pinned repository of the image, so it validates shape and digest pinning; the allowlist patterns stay the runner owner's decision. A refusal sends `decline` with a reason (`bad_offer`, `no_spec`, `no_signing_key`, `spec_*` (including `spec_proxy`), `no_network`, `refused`, `image_not_pinned`, `image_not_allowed`, `no_slot`, `no_memory`, `draining`, `busy`, `image_not_present`, `volume_exists`).
3. **Take the lease.** `accept`, then `run_status RUNNING` with `seq` 1. Nothing touches Docker until the API acks that status.
4. **Prepare.** Pulls the image by digest and confirms the digest through `RepoDigests`. A local image is never pulled; its image ID must equal the pinned digest, and the machine must hold it under a tag whose repository is the one the spec names and `RUNNER_ALLOWED_IMAGES` allows (otherwise `image_not_allowed`), so a spec cannot run some other image that happens to be present. Volumes are created fresh as `ccrun-<runId>-...` (a name that already exists is declined, never reused). The input is uploaded to the run's default key-value store as `INPUT` through the Apify-compatible API at the API address this runner enrolled with (never an address the spec names), with the run's own token (256 KB max). The access headers go only there; a failed upload fails the run before it starts.
5. **Run.** The container gets the labels `crawlee-cloud.runner`, `.run` and `.epoch`, starts, and its output goes to the API in `log` frames (a batch each second, or at 60 KB; frames of up to 58,000 characters; one runner-wide budget of 40 frames at once, then 20 a second, well under the API's per-socket limit of 200 then 50 a second, so a chatty Actor cannot get the socket closed with 4429; output waits while the socket is down or has 256 KB queued, and while the API answers `backpressure`; the wait is capped at 1 MB per run, and what is dropped is replaced by one `[runner: log output dropped]` line). Output that is still waiting when the socket is down at the end of a run is lost; the runner sends the `[runner: log output dropped]` line when the socket is back.
6. **Finish.** `SUCCEEDED` (exit 0), `FAILED` (non-zero exit, out of memory, or any failure after accept), `TIMED_OUT` (the spec's timeout, then a stop with a 10 s grace), `ABORTED` (an `abort` for the current epoch). The container and volumes are removed **after the API has acknowledged the final status**, not before, so a restart in between finds the exited container and reports its outcome again from its exit code (a container that was created but never started is `FAILED`, never `SUCCEEDED`). A revoked lease, or a lease that expired (below), removes the container with force and reports nothing. A finished run stays in the lease list until its final status is acked, but frees its slot at once. If the ack never comes, what was kept is removed after 15 minutes and the outcome is lost. A lease revoked while the runner is still creating the run's volumes or container keeps the slot (and the volume names) until that has been cleaned up. The timeout counts from the accept; an abort or timeout that arrives before the container exists ends the run without starting it. A timeout longer than a timer can hold (24.8 days) is re-armed for the rest.

Limits on every container: `json-file` logs capped at 10 MB x 2 files, and a CPU share of `RUNNER_CPUS` in proportion to the run's memory.

### Capacity

`hello` and `metrics` report the runner's **total** capacity (`RUNNER_SLOTS`, `RUNNER_MEMORY_MB`; 0 slots while draining), not what is free: the API counts the runs it has leased itself and would otherwise subtract them twice. Each offer is still checked against what is free here (`no_slot`, `no_memory`). A run with the same id and a different epoch is declined `busy` until the earlier one is acknowledged and gone.

### Lease deadline

The API takes a lease away from a runner it has not heard from. The runner does the same on its side: it remembers when a `hello` was accepted or a `metrics` frame went out on an open socket, and a run with no such moment for its lease TTL plus `RUNNER_LEASE_GRACE_SECS` (default 15 minutes) is killed and removed without a report, so a machine that lost the API for a long time stops running work the API has already given to someone else. Set the grace above the longest outage you want to ride out.

### Security model

Every container is created by the runner from a fixed set of fields. A job spec cannot add a Docker option the runner does not set itself.

- `no-new-privileges` is always set, whatever the spec lists. All capabilities are dropped (`CapDrop: ALL`). `Privileged` is false. The memory and process limits are set by the runner (`RUNNER_PIDS_LIMIT`).
- The root file system stays **writable**. A read-only root would break Actors built on the Apify SDK, which write to `/tmp` and their storage folders.
- Registry credentials: the runner reads inline `auths` from its own Docker config only. Credential helpers are not supported.
- Network: a run with a `proxy` gets its own proxy gateway (see Proxy gateway); the gateway refuses private and metadata destinations, but it is not a firewall: the container itself is still on the default bridge. The default bridge network can reach the cloud metadata address (169.254.169.254) and your LAN. Block that on the host (a firewall rule on the bridge, rootless Docker or `userns-remap`, or a dedicated machine with no sensitive neighbours); the runner does not.
- Mounting `/var/run/docker.sock` gives the runner full control of that machine's Docker. Run it on a machine you dedicate to this.

### Restart and shutdown

SIGTERM only closes the connection. Containers keep running. On the next start the runner lists containers labelled with its own id, takes them back as leases, reports them `RUNNING` and supervises them; leases the API has since revoked are killed. Each container carries its memory limit as a label, so recovered runs count against `RUNNER_MEMORY_MB` again. Output is followed from the restart on (`since`); log lines written while the runner was down are not sent. Volumes of recovered runs are found by their labels and removed with the run. A second container of the same run with another epoch is removed. A run that has a timeout carries its deadline as a container label, so a recovered run that is still running gets its timeout back.

A runner that is revoked or refused for good (close code 4403 or 4401) first stops and removes every container it started, then records the stop. Volumes of runs this process did not itself start are left for you to remove (`docker volume ls --filter name=ccrun-`).

If Docker cannot be reached at start with `RUNNER_SLOTS` above 0, the runner exits with a message naming the socket.

### Open points

- `expiresAt` of the job spec is checked when the offer arrives, not again after the ack or the pull.
- `STARTING` cannot be reported while the image is pulled (the protocol has no such status): the run shows `RUNNING` from the accept.
- A fixed test vector produced by the sender's own code (rather than this repository's sealing helper) is not in the tests yet.

- The `log` frame (`{type: "log", runId, epoch, data}`) is not yet in `@crawlee-cloud/runner-protocol`; its wire format was matched to the control plane in use. It should move into the protocol package.
- The `ack` of a run's first `RUNNING` status is waited for up to 60 s; after that the run is dropped without a report and the control plane's lease timeout takes over.

### Tests

`npm test` runs against an in-memory Docker. `RUNNER_DOCKER_IT=1 npm test` also runs `test/docker.integration.test.ts` against a real daemon and `test/proxy.integration.test.ts` (needs a local `node:22-alpine`; everything they create is named `rv2it-...` and removed). The proxy test runs the gateway in a helper container with the Docker socket mounted, once with `--network host` (host mode) and once as an ordinary container (container mode); an Actor container then uses only its `APIFY_PROXY_*` env to reach the status host (plain and CONNECT) and a target, and is refused the metadata address and a wrong password. A second container on the run network and one off it are not served.

## Proxy gateway

A job spec may carry `proxy: { mode: "direct" | "upstream" | "apify", upstreams?: string[], apifyPassword?: string }` (checked by `checkJobSpecProxy` in `@crawlee-cloud/runner-protocol`; anything wrong declines the offer with `spec_proxy`, and an upstream that fails the check is never replaced by direct traffic). Without it nothing changes: no gateway, no network, and `spec.env` is passed as it is. A spec with `networkMode: "none"` gets no gateway either (its container has no network to reach one); the runner logs that.

With it, the runner starts an HTTP proxy for that run alone and sets, over anything `spec.env` says:

```
APIFY_PROXY_HOSTNAME=<the gateway address>  APIFY_PROXY_PORT=<port>
APIFY_PROXY_PASSWORD=<32 random bytes, hex>  APIFY_PROXY_STATUS_URL=http://proxy-status.invalid
```

so an Actor built on the Apify SDK uses it with no change. `direct` sends traffic out from the runner's machine; `upstream` sends it through the listed upstream proxies (http, https or socks5 with user/password); `apify` sends it through the customer's own Apify Proxy account (below).

The gateway is not an egress firewall. In `direct` mode the traffic leaves the runner owner's own machine whether the Actor uses the gateway or not (the container keeps its own network, as without a proxy); the gateway gives the Actor the proxy settings it expects and keeps it away from private addresses and the control plane on that path, nothing more.

**Reachable by the run's own container only.** Each run gets an internal bridge network `ccrun-<runId>-<epoch>-px` (no route out, labelled like the container). The gateway listens on an address on that network and nowhere else:

- _host mode_ (the runner is a plain process): it binds the network's gateway address, which exists on the Docker host;
- _container mode_ (the runner is a container with the Docker socket, and the Actor containers are its siblings): the runner container joins the run's network and binds its own address there. The runner finds its container through `RUNNER_SELF_CONTAINER`, or, when `/.dockerenv` exists, by its host name (Docker's default is the short container id). If it is in a container and cannot find it, it logs that and falls back to host mode, which will not be reachable: set `RUNNER_SELF_CONTAINER`.

The Actor container is joined to the network before it starts. Between start and inspect, the gateway accepts any address of the run's subnet except the network gateway and its own; once the container's address is known, only that address. Any other client is dropped before a byte is read, and a client that is allowed still needs the password (Basic auth, any username; a wrong one gets 407). Another run's container is on another network. In container mode it has no route to the gateway's address. In host mode it can still connect: the address belongs to the host, and Linux accepts packets for any of its own addresses on any interface (Docker's isolation between networks applies to forwarded traffic only). Such a client is dropped by the address check above, never served. The default bridge is not used for this, because every container on it could reach the gateway.

**Destinations it refuses.** The gateway resolves the destination itself and refuses it (403) when _any_ of its addresses is loopback, private, CGNAT, link-local (including 169.254.169.254), ULA, multicast or reserved. It also refuses the control plane: the `RUNNER_API_URL` host, by name only. Its addresses are not refused, because a control plane behind a CDN shares anycast addresses with a large part of the public web; another name on the same address goes through. A `RUNNER_API_URL` that is an IP address has no CDN in front: that address is refused however it is written, and behind any name. It then connects to the address it checked, never to the name again, so a name that resolves to a private address, or that changes its answer in between (DNS rebinding), cannot get through. IPv6 is deny-by-default: only global unicast (`2000::/3`) is allowed, and the forms that carry an IPv4 address (NAT64 `64:ff9b::/96`, 6to4 `2002::/16`, Teredo, IPv4-mapped and -translated) are refused outright. It also refuses the machine's own addresses: every interface address the runner sees (re-read every 30 s, so a public address of the host counts in host mode) and the run network's gateway; the Docker bridges are among the interfaces in host mode, and in private ranges anyway. In container mode the runner sees only its container's interfaces, so a public address of the Docker host is not known to it (connections to it go out and come back like any other public address). Every checked address is tried in order until one answers, within the 15 s connect time. Names are asked of DNS (A and AAAA, through c-ares), not of the system resolver: `/etc/hosts` is not read, a numeric spelling such as `3405803781` is not taken for an address, and a lookup that never answers holds no thread of the runner. A name that does not resolve within 5 s gets 502. In upstream mode the upstream's own address is checked the same way. There is no switch to turn this off.

**The status host.** `proxy-status.invalid` is answered by the gateway itself, for a plain request and for CONNECT (a 200, then plain HTTP inside the tunnel), with `{"connected":true,"connectionError":null,"isManInTheMiddle":false}`. It is never forwarded.

**Upstreams.** The username the SDK sends (`groups-...`, `session-<id>`, `country-<CC>`, comma-joined, or `auto`) is read for its session and country only; a malformed session or country gets 400. `{session}` and `{country}` in an upstream's username or password are replaced by them (an absent one becomes empty). A request with a session always goes to the same upstream (a hash of the session picks it); one without takes the next upstream in turn. HTTP(S) upstreams get CONNECT for every request, plain requests included, with the credentials as `Proxy-Authorization`; socks5 upstreams use RFC 1928 with the RFC 1929 user/password method, written here (no dependency). Upstream credentials must decode to printable ASCII; the spec check refuses anything else.

**Apify mode.** `proxy: { mode: "apify", apifyPassword }` (optionally `hostname`/`port`, which must be `proxy.apify.com` and `8000` unless `RUNNER_APIFY_PROXY_HOST` is set) makes the customer's own Apify Proxy account the upstream. The container still talks only to this run's gateway with the run's random password; `APIFY_PROXY_PASSWORD` in the container is the gateway's, never the customer's, which stays in the runner's memory (not in the container env, its labels, the logs or on disk).

- _Forwarding._ Plain HTTP goes to `proxy.apify.com:8000` as an ordinary forward-proxy request (absolute URI), and CONNECT (HTTPS, WebSockets) as a tunnel, both with `Proxy-Authorization: Basic <username>:<apifyPassword>` (built from the raw text, so a password with `/ # ? %` is sent as it is). A 407 from Apify itself is answered as a 502, never as a failed login to this gateway. The username is the Actor's own, passed through after a strict check, so proxy groups, sessions and countries are honoured by Apify itself. It must be `auto`, or comma-joined, each at most once: `groups-<A>[+<B>...]` (letters, digits, `_`, `.`, `~`), `session-<id>` (the same characters, at most 50), `country-<CC>` (two letters). Anything else, and a username over 200 characters, gets 407 (the same as a wrong password), before anything is forwarded. The customer's password is sent as it is: `{session}` and `{country}` in it are not replaced.
- _Destinations._ Resolved and refused exactly as in the other modes (403) before anything is forwarded. The Apify Proxy itself is the upstream, so its address is checked too (502 when it resolves to a refused address). Only the explicit test override lifts that check, and only when the runner was started with `RUNNER_APIFY_PROXY_HOST` and the spec names exactly that host and port; a spec alone never does.
- _Status host._ `proxy-status.invalid` is answered by fetching `http://proxy.apify.com/?format=json` through the upstream with the Actor's username, and returning only `{connected, connectionError, isManInTheMiddle}` from Apify's answer (as a 200), so a wrong password or a missing group shows Apify's own message while account fields (user id, username, reject URL and so on) never reach the Actor. The answer is read up to 64 KB and within the connect time limit overall. When the upstream cannot be reached, answers something that is not the expected JSON, is over the limit, or does not answer in time, the Actor gets a 200 with `{"connected":false,"connectionError":"Apify Proxy is not reachable from the runner"}`. The fetch counts against the run's connection cap and is cut when the run ends. Apify's own status host is held to the same filter: a plain request to `proxy.apify.com` gets this same filtered answer, and a CONNECT to it, or to any destination that resolves to one of its addresses (another name, a bare IP), is refused (403), so the unfiltered page can never be fetched with the customer's password.
- _Capability._ The runner's `hello` carries `capabilities: { proxyGateway: true, apifyProxy: true }`; the control plane maps the second to its own label (the runner sends no label) and should send `apify` mode only to runners that have it.
- _After a restart._ The run is failed ("cannot restore the run's Apify proxy"), like `upstream`: the password is kept only in memory.

**Limits.** 256 concurrent client connections per run (more are refused by the socket), and separately 256 concurrent destination connections (more get 503); 15 s to connect, 300 s without traffic closes a connection or tunnel, on both sides and for every request of a kept-alive connection. A destination connection is closed as soon as its client goes away, and a client whose destination closes mid-body is closed too. A plain-HTTP request with `Upgrade` gets 501 (a WebSocket goes through CONNECT), and a destination answering with a 1xx or a malformed status gets 502. No error inside the gateway can stop the runner: every socket and server has an error listener, and both request handlers catch what they throw. Logs carry counts only, once at close (`requests`, `tunnels`, `status`, `refused`, ...); never a URL, a host or a credential.

**Credentials on disk.** The gateway password is in the Actor container's env, so it is in Docker's own record of the container (`Config.Env`, readable by root and the `docker` group, the same people who can already do anything with the container). It is random per run and only good for this run's gateway, from this container's address. Upstream credentials never reach the container: they stay in the runner's memory.

**Capability.** The runner signs in with `capabilities: { proxyGateway: true }` in its `hello`; a control plane should send `upstream` mode only to runners that say so (and `apify` mode only to those that also send `apifyProxy`) (older runners do not send it, and older control planes ignore it).

**Exit before an address.** A container that exits during its start has no address on the run's network (Docker clears it); the gateway then serves no one and the run ends with the container's own exit code, not as a start failure.

**Closing.** The gateway is closed and the network removed when the run finishes (after the final status is acked, with the container), and when its lease is revoked or expires, when it is aborted, and when the runner stops all its runs (4401/4403). A failure to set it up fails the run with a message that names no address or password.

**After a restart (decision).** A recovered container whose run has a gateway:

- _direct_: the gateway comes back on the same address, port and password, read from the container's own env, and serves that container's address only. If the address changed (the network or the runner container was replaced), the network is gone, or the settings are missing, the run is failed with "could not restore the run's proxy gateway"; the container is not left running without its proxy.
- _apify_: the run is failed, for the same reason as `upstream` (the customer's Apify Proxy password is kept in memory only).
- _upstream_: the run is failed. The upstream URLs (with their credentials) are kept only in memory, never on disk or in a label, so there is nothing to restore them from; failing is safer than guessing or sending the traffic direct.
- _any other label_ (a mode added by a later image): the run is failed ("cannot restore the run's proxy"). Only a container labelled `direct` gets a gateway back, and the restore itself refuses any other label, so a run is never sent direct because the runner does not know its mode.

**Rolling back.** Runner images before this one know only `upstream` as a mode that cannot come back, so they would restore a running `apify` container's gateway as `direct`, sending its traffic from this machine instead of the Apify Proxy. Before rolling back to such an image, let the runner finish its runs (or stop its `apify` containers).

Networks of this runner that no recovered run uses are removed at start.

**Address pools.** Each proxied run uses one Docker network. A default daemon has room for about 31 bridge networks (`172.17.0.0/12` cut into `/16`s and `192.168.0.0/16` cut into `/20`s), so with many slots set `default-address-pools` in `/etc/docker/daemon.json` to smaller subnets and restart dockerd (existing networks keep their subnets):

```json
{ "default-address-pools": [{ "base": "10.200.0.0/16", "size": 28 }] }
```

That gives 4096 networks of 16 addresses each; pick a base that does not overlap your LAN or VPN.

When Docker refuses to create a run's network, the runner logs the Docker error, fails the run it already accepted with "could not create the run's network", and does not crash. A network of the same name left behind (a crash between create and record) with no container on it is removed and the create tried once more. Only when Docker says it is out of address pools (its "could not find an available, non-overlapping IPv4 address pool" or "all predefined address pools have been fully subnetted") does the log point to this setting, and for the next 60 s, or until one of its run networks is removed (whichever comes first), it declines offers that need a run network with `no_network`, so the control plane can place them elsewhere; offers without a proxy, or with `networkMode: "none"`, are still taken.

**Design notes.**

- The address checks live in `@crawlee-cloud/runner-protocol` (`isRefusedAddress`), and outbound webhooks in the API and `packages/runner` keep their own copy (`isBlockedIp`). They are not shared code: the packages have no runtime dependency on each other. A parity test (`packages/runner/test/address-policy-parity.test.ts`) fails on any address on which the two disagree. Merging them into one module is left for later.
- The control plane must apply the same rules (`checkJobSpecProxy`) before it signs a spec; the runner checks again and declines.
- On Docker Desktop the "host" is the VM, so host mode works only for a runner inside the VM; the integration test runs the runner side in a helper container for that reason. Host mode on native Linux is not covered by an automated test.

## A revoke while a run is still being prepared

A lease revoked while the runner is pulling or creating things stops being listed in `hello` and `metrics` (so it is no
longer renewed) and gives its slot and memory back at once, even if a Docker call is hanging. The run stays known only
so that what it creates afterwards is removed and its names are not reused too early; an offer for the same run at a
later epoch is declined `busy` until then.

On restart, if the machine holds containers of several epochs of the same run, the highest epoch is the lease taken
back and the others are removed with their volumes.
