# @crawlee-cloud/runner-protocol

The server side of runner protocol v2, as a pure state machine. A control plane hosts it: Crawlee Cloud's API in Fastify, or any other server that speaks the same protocol (including on edge runtimes). One runner works with every host, because they all decide the same way.

```
step(state, message, now, observed?) → { state, effects, rejection?, duplicate? }
```

- **Pure.** No I/O, no clock, no randomness, no timers, no Node built-ins, no dependencies. `now` (server time in ms) is an input. It compiles without Node types and runs on Node and on edge runtimes.
- **Never throws.** A malformed message, an unknown ID, a stale epoch or an illegal transition comes back as a typed `rejection`. An internal bug comes back as `internal_error`, with the input state unchanged. Always commit the returned `state` and apply its `effects`, rejected or not (see decision 15). `createState` is the one function that throws: a `RangeError` for an invalid configuration (timers must be integers up to `MAX_TIMER_MS`, 2^31 − 1 ms, and positive except `lostGraceMs` and `keySwapWindowMs`, which may be 0), so a bad config fails at startup. `step` rejects a `now` that isn't an integer millisecond timestamp up to `MAX_NOW_MS` (the latest valid Date) as `invalid_message`. Together these keep every deadline strictly after `now`.
- **Never mutates.** Records are copied on write; if nothing changed, the same state object comes back.
- **Plain JSON state.** No `Map`, `Set`, `Date` or classes. The host persists it however it likes and replays messages against it.

## What the host owns

The machine decides; the host does everything with side effects:

- **Persistence** of `state` (and of anything it derives from effects, such as run rows and billing).
- **Sockets.** Auth (enrollment, Ed25519 nonce signing) happens before `runner.hello` reaches the machine. The host carries out `send` and `close_socket` effects, and reports `runner.disconnected`.
- **Timers.** The machine emits `schedule_timer` / `cancel_timer` effects with a `TimerRef` (`timerKey()` gives a stable string key). When one fires, the host sends `{ type: 'timer.fired', timer }`. Scheduling the same timer again replaces it. Late, duplicate and cancelled firings are harmless: deadlines live in the state, and every step applies whatever is due at `now` before the message (so the outcome doesn't depend on which came first, the timer or a message). The exception is a message that fails validation (`invalid_message`): it returns the state unchanged, without applying deadlines; the next valid step applies them.
- **Pings.** A host can route pings as `runner.ping`, or answer them outside the machine (an auto-response) and pass the last ping time per runner in `observed.lastPingAt` (server time of the last ping on the runner's current socket). The machine uses observations for health and for the `OFFLINE` check without writing them into the state, and ignores any that aren't finite or are later than `now`. A routed `runner.ping` is a runner message like any other: it writes `lastSeenAt`.
- **Pruning.** The machine never forgets a run by itself, so state grows with history. Send `host.prune_runs` regularly (say hourly, with a cutoff a day back) to drop finished runs; the host keeps run history elsewhere. Run IDs must never be reused: webhook event IDs are derived from them, and a pruned ID is no longer known to be taken. Never edit `runShards` (or the `queued` / `active` indexes) directly: a run missing from its index is never dispatched or settled.
- **Webhooks, retries and billing.** `emit_webhook`, `create_retry_run`, `lease_started` and `lease_ended` effects say what happened; the host delivers, creates and bills.

## API

```ts
import { createState, step, toApifyStatus } from '@crawlee-cloud/runner-protocol';

let state = createState({ lostGraceMs: 15 * 60_000 }); // per-workspace grace
const r = step(state, { type: 'api.create_run', runId: 'abc', memoryMb: 1024 }, Date.now());
state = r.state;
for (const effect of r.effects) host.apply(effect);
if (r.rejection) host.reply(r.rejection.code, r.rejection.message);
```

| Export                                                                                                                         | What it is                                                                         |
| ------------------------------------------------------------------------------------------------------------------------------ | ---------------------------------------------------------------------------------- |
| `step`, `createState`, `DEFAULT_CONFIG`                                                                                        | The reducer and an empty state                                                     |
| `getRun`, `listRuns`, `listQueued`, `requirementClass`, `runShardKey`                                                          | Reading runs from the state (runs are sharded; the queue is grouped by class)      |
| `Message`, `Effect`, `ServerMessage`, `Rejection`, `StepResult`, `ProtocolState`, `RunRecord`, `RunnerRecord`, `TimerRef`, ... | Types                                                                              |
| `RUN_TRANSITIONS`, `canTransition`, `isTerminal`, `TERMINAL_STATUSES`                                                          | The lifecycle table every transition is checked against                            |
| `APIFY_STATUS`, `toApifyStatus`, `apifyRunView`, `parseRequestedStatus`                                                        | Internal → Apify status mapping                                                    |
| `runnerHealth`, `lastSignOfLife`                                                                                               | Runner status computed on read (`ONLINE`, `UNHEALTHY`, `OFFLINE`, `DRAINING`, ...) |
| `validateMessage`, `isMessage`                                                                                                 | Structural check of untrusted input (`step` runs it too)                           |
| `timerKey`, `parseTimerKey`                                                                                                    | Timer ↔ string key                                                                 |
| `OFFER_TIMEOUT_MS`, `LEASE_TTL_MS`, `OFFLINE_AFTER_MS`, ...                                                                    | The protocol's timer values                                                        |
| `checkJobSpec`, `isImageAllowed`, `parseServerMessage`, `decideUpdate`                                                         | Runner-side guards (below)                                                         |

### Messages

| From   | Message                              | Meaning                                                                                            |
| ------ | ------------------------------------ | -------------------------------------------------------------------------------------------------- |
| API    | `api.create_run`                     | New run (`memoryMb`, `labels`, `timeoutMs`, `maxRetriesOnLost`; `retryOf` + `attempt` for a retry) |
| API    | `api.abort`, `api.set_status`        | Abort; `set_status` is server-checked: `ABORTING`/`ABORTED` abort, the current status is a no-op   |
| API    | `api.drain`, `api.resume`            | Drain a runner / undo it                                                                           |
| API    | `api.release_queue`                  | Free a named local queue's owner                                                                   |
| Host   | `host.runner_enrolled`               | A runner key was enrolled or re-enrolled (clears a revocation)                                     |
| Host   | `host.mark_unrecoverable`            | This run must not be recovered (e.g. a spending cap stopped its renewal)                           |
| Host   | `host.prune_runs`                    | Drop runs that finished before `finishedBefore` (not those waiting for a retry)                    |
| Runner | `runner.hello`                       | After auth: connection, process instance, capacity, labels, held leases                            |
| Runner | `runner.ping`, `runner.metrics`      | Liveness; metrics renew every listed lease                                                         |
| Runner | `runner.accept`, `runner.decline`    | Answer to an offer                                                                                 |
| Runner | `runner.run_status`                  | Proposed state change: `epoch`, per-run `seq`, status                                              |
| Runner | `runner.queue_open`                  | Open a named local queue                                                                           |
| Runner | `runner.drained`                     | Drain finished                                                                                     |
| Host   | `runner.disconnected`, `timer.fired` | Socket closed; a timer fired                                                                       |

### Effects

`send` (to a runner: `offer`, `lease_revoked`, `abort`, `ack`, `queue_opened`, `drain`, `resume`), `close_socket`, `schedule_timer`, `cancel_timer`, `run_status_changed` (with the Apify status), `emit_webhook` (stable event IDs `<runId>:created` and `<runId>:terminal`), `lease_started`, `lease_ended`, `create_retry_run`, `runner_status_changed`, `alert`, `revoke_key`.

### Lifecycle

`QUEUED → LEASED → STARTING → RUNNING → (ABORTING | TIMING_OUT) → SUCCEEDED | FAILED | ABORTED | TIMED_OUT`, plus `LOST` (provisional). `LEASED` means an offer is out; `STARTING` means it was accepted. Terminal states are absorbing.

| Internal                                | Apify `status`                                                                               |
| --------------------------------------- | -------------------------------------------------------------------------------------------- |
| QUEUED, LEASED, STARTING                | `READY`                                                                                      |
| RUNNING, LOST (inside the grace period) | `RUNNING`                                                                                    |
| ABORTING, TIMING_OUT                    | `ABORTING`, `TIMING-OUT`                                                                     |
| SUCCEEDED, FAILED, ABORTED, TIMED_OUT   | `SUCCEEDED`, `FAILED`, `ABORTED`, `TIMED-OUT`                                                |
| LOST after the grace period             | the run is `FAILED`, with a `statusMessage` naming the lost runner and the retry run, if any |

### Timers

| Timer        | Value                        | Effect                                          |
| ------------ | ---------------------------- | ----------------------------------------------- |
| Offer        | 10 s                         | Unaccepted offer goes to the next runner        |
| `UNHEALTHY`  | 45 s without a sign of life  | No new offers (computed, no timer)              |
| `OFFLINE`    | 120 s without a sign of life | Runner marked offline, alert; leases left alone |
| Lease TTL    | 180 s since the last renewal | Run becomes `LOST`                              |
| `LOST` grace | 15 min (configurable)        | Then `FAILED`, plus a retry if opted in         |

## Runner-side guards

Pure checks the runner applies to what any control plane sends it, so they can be shared and tested without Docker. They are not wired into `packages/runner` yet.

- `checkJobSpec(spec, allowlist, { volumePrefix })`: hard refusals after the signature check, whoever signed the spec. It is an allowlist: the spec may hold only `image` (digest-pinned and inside the runner's local allowlist), `networkMode` (`bridge` or `none`), `pidMode` (`''` only: Docker has no `private` PID mode), `ipcMode` (`''`, `private` or `none`), `mounts` (tmpfs, and named volumes named the runner-chosen per-run `volumePrefix` plus letters and digits) and `securityOpt` (only `no-new-privileges`). Anything else is refused: unknown fields (`UsernsMode`, `CgroupParent`, `Sysctls`, Docker-cased `Privileged`/`CapAdd`/`Devices`/`Binds`, ...), `host` or `container:<id>` namespace modes, bind mounts (host paths, the Docker socket), other security options. When it passes, it returns `vetted`, the spec rebuilt from those fields only; the runner builds its Docker request from `vetted`, never from the raw spec.
- `parseServerMessage(raw)`: the closed vocabulary of control-plane messages. Nothing in it can change the image allowlist; unknown messages are dropped and unknown fields stripped. Fields are checked against their bounds, not only their types (IDs non-empty and at most 256 characters, epochs, `seq` and `leaseTtlMs` positive integers; `lease_revoked` may echo epoch 0).
- `decideUpdate(...)`: keep a new runner image once healthy, roll back if it isn't healthy within 5 minutes or its health check fails. Only a health report from after the switch, no later than the deadline and not later than `now`, counts.

## Versioning and publishing

The package is versioned in lockstep with Crawlee Cloud (the same `vX.Y.Z` tag as the API, CLI and contract). A breaking change to messages, effects or state is called out in the [changelog](https://github.com/crawlee-cloud/crawlee-cloud/blob/main/CHANGELOG.md). The package is ESM only and ships its TypeScript source next to `dist/`.

The `v*` tag workflow ([`.github/workflows/publish-cli.yml`](../../.github/workflows/publish-cli.yml)) publishes it after the CLI and the contract, with provenance, through npm trusted publishing. `prepack` cleans and builds `dist/`. npm's trusted-publisher setting only exists once a package does, so the first version is published by hand, once:

```bash
cd packages/runner-protocol
npm login                      # an account with publish rights on the @crawlee-cloud scope
npm publish --access public    # `prepack` builds dist/
```

Then, on npmjs.com, open the package's settings and add a trusted publisher for GitHub Actions, with the `crawlee-cloud/crawlee-cloud` repository and the `publish-cli.yml` workflow. Set publishing access to require two-factor authentication and disallow tokens. Until the first version exists, the workflow skips this package with a warning instead of failing the release.

## Decisions

Where the protocol design is silent or ambiguous, this package decided as follows. Each entry gives the decision, the alternative, and why.

1. **The machine picks the runner.** Dispatch runs inside `step`: FIFO by creation, most free slots first, ties by runner ID. _Alternative:_ the host picks and sends an `offer` message. _Why not:_ that would give two sources of truth for capacity.
2. **A lease starts at accept, not at offer.** `LEASED` is an outstanding offer (10 s); accepting starts the lease (`lease_started`, 180 s TTL). _Alternative:_ start the TTL at offer. _Why not:_ billing would include offers that were never accepted.
3. **Epoch +1 per offer, unchanged by `LOST`.** Once accepted, a run's epoch never changes. Terminal runs reject every runner message whatever its epoch, and tell the runner to kill the container. _Alternative:_ bump the epoch on `LOST`. _Why not:_ recovery needs "the current epoch" to still match.
4. **Deadlines live in the state; timers only wake the host.** Every step whose message passes validation first applies due deadlines (a message rejected as `invalid_message` returns the state unchanged, deadlines included) (offer expiry, lease lapse, run timeout, grace end), earliest first, and dates each outcome at its deadline (`run_status_changed.at`, `finishedAt`), not at the step that noticed it, so a host that sleeps through its timers records the same history. _Alternative:_ act only on `timer.fired`. _Why not:_ a message arriving after a missed or delayed timer would be judged against stale state.
5. **`OFFLINE` after 120 s.** The design says "about 2 minutes". The deadline is 120 s after the last sign of life; if an observed ping is more recent when the timer fires, it moves to 120 s after that ping, and a later wake-up without that observation never moves it back. Any runner message re-arms a missing deadline, and so does an observed ping less than 120 s old: it brings an `OFFLINE` runner back (`online`, eligible for offers again) and records that ping as `lastSeenAt` (never moving it backwards), so the next step without the observation still sees it alive. `UNHEALTHY` (45 s) has no timer and is computed when needed. _Alternative:_ a separate timer for `UNHEALTHY`. _Why not:_ it only matters when dispatching or reading, both of which can compute it.
6. **Observed pings never enter the state.** A host that answers pings with an auto-response passes them as `observed.lastPingAt`, and they cause no write unless they change something (bringing an `OFFLINE` runner back, which also records the ping as `lastSeenAt`). A ping routed as `runner.ping` is a runner message and writes `lastSeenAt`, so a host that wants no per-ping writes should observe pings rather than route them. _Alternative:_ write every ping to the state. _Why not:_ a write every 15 s per runner, for nothing.
7. **A lease lapsing while stopping finalises the stop.** `ABORTING` → `ABORTED` and `TIMING_OUT` → `TIMED_OUT` at lease expiry, with no `LOST` and no retry. _Alternative:_ go `LOST` as usual. _Why not:_ the run was already ending, so retrying it would be wrong.
8. **The server interprets runner reports.** While `ABORTING`, any terminal report becomes `ABORTED`; while `TIMING_OUT`, `TIMED_OUT`. A runner can't propose `ABORTED` on its own. It may report `TIMED_OUT` from `RUNNING`, because it also enforces the timeout. `SUCCEEDED`/`TIMED_OUT` reported from `STARTING` go through `RUNNING`; `FAILED` from `STARTING` is direct. _Alternative:_ reject every report that doesn't match the table literally. _Why not:_ races between an abort and a natural exit are normal, and the user's intent should win. So a `SUCCEEDED` report that races an abort (the container exited normally just as the abort arrived) becomes `ABORTED`.
9. **Recovery returns to the status before `LOST`.** The design says `LOST → RUNNING`; a run lost while `STARTING` returns to `STARTING`. Any valid message from the lease holder with the current epoch recovers the run. A run timeout that passed while lost sends it straight to `TIMING_OUT`. _Alternative:_ always return to `RUNNING`. _Why not:_ that would claim the container started when nobody knows.
10. **The spending-cap exception is a generic `host.mark_unrecoverable`.** A run that has no container yet (`QUEUED`, or `LEASED` with the offer withdrawn) is `ABORTED` at once. Otherwise renewals stop counting; on reconnect the run is `ABORTED` and its lease ends at the lapse. If the runner never returns, grace expiry also ends `ABORTED` (not `FAILED`), with no retry. _Alternative:_ a billing-specific message, or `FAILED` at grace end. _Why not:_ billing policy stays out of core, and the run was stopped deliberately rather than failing.
11. **Retries are minted by the host.** On grace expiry with `attempt < maxRetriesOnLost`, the machine emits `create_retry_run`. The host creates the run and sends `api.create_run` with `retryOf`, which writes the retry run's ID into the original run's `statusMessage`. _Alternative:_ the machine generates IDs. _Why not:_ it would no longer be pure. A `create_run` with `retryOf` is accepted only for an original the machine asked a retry for (`retryPending`, set with the `create_retry_run` effect), only once, and only with `attempt` equal to the original's attempt + 1; anything else is `invalid_retry`. So a run that failed for an ordinary reason keeps its own `statusMessage`.
12. **Abort by state.** `QUEUED`/`LEASED` → `ABORTED` at once; `STARTING`/`RUNNING` → `ABORTING`; again while `ABORTING` or `TIMING_OUT` → no-op (the run is already stopping); `LOST` → `ABORTED` at once, with the lease ending at its lapse; a finished run → no-op (Apify: aborting a finished run "does nothing"). The runner gets `abort` again on its next `runner.hello` while the run is `ABORTING` or `TIMING_OUT`, because one sent while it had no socket was dropped. _Alternative:_ reject an abort while `TIMING_OUT`. _Why not:_ API clients retry aborts. A no-op keeps the single terminal outcome (`TIMED_OUT`) and spares them an error.
13. **`api.set_status` accepts only aborting.** `ABORTING` and `ABORTED` both mean abort (decision 12, so `ABORTED` on a `QUEUED` run ends it at once, and again is a no-op). Asking for the current status as the API shows it is a no-op (`READY` on `LEASED` or `STARTING`, `RUNNING` on `LOST`); anything else is `illegal_transition`. _Alternative:_ let owners set any status, as today. _Why not:_ that is exactly the unchecked write the protocol removes.
14. **Sequence numbers are per run and start at 1.** A `seq` ≤ the last applied one (same epoch, same holder) is a duplicate: acked, nothing else. `seq` 0 is an invalid message. Gaps are allowed, and a rejected report doesn't advance `seq`. _Alternative:_ require gapless numbers. _Why not:_ a spool lost on the runner side would then block the run forever.
15. **A rejection usually changes nothing by itself**, but due deadlines still apply in the same step (except for `invalid_message`, which returns the input state untouched), and rejections can carry effects (`lease_revoked`, `close_socket`). One rejection does commit a transition: a valid report for a `LOST` run marked unrecoverable aborts it (`ABORTED`, terminal effects) and returns `run_terminal`. So the host commits the returned state and applies the effects whether or not there is a rejection. _Alternative:_ skip the deadline pass for rejected messages. _Why not:_ time-driven changes would then depend on which message happened to arrive.
16. **Stolen keys.** `runner.hello` carries an `instanceId` that the runner picks at process start. A new connection always replaces the old one. If instance A replaces B within 10 minutes of B replacing A, the key is revoked, and only `host.runner_enrolled` clears it. _Alternative:_ revoke when two connections overlap at all. _Why not:_ a network flap overlaps too, and it is the common case. The runner must generate a fresh `instanceId` at every process start, including after an update rollback; reusing one across processes would hide a second machine.
17. **A disconnect withdraws pending offers**; leases are left to their TTL. So does a `runner.hello` that replaces a connection (the old socket's later disconnect is ignored as stale), and the withdrawn runs can be offered again in the same step. _Alternative:_ wait for the offer to time out. _Why not:_ without a socket the offer can't be accepted, so waiting wastes 10 s.
18. **Drain.** Pending offers are withdrawn, and `runner.drained` is accepted only when the runner holds no leases. Every `runner.hello` gets the runner's current mode (`drain` while draining or drained, `resume` while active), since a `drain` or `resume` sent while it had no socket was dropped. _Alternative:_ trust the runner's `DRAINED`. _Why not:_ transitions are server-checked.
19. **The server computes capacity.** Runners advertise total slots and memory; usage comes from the machine's own lease table. _Alternative:_ use the free values the runner reports. _Why not:_ they are up to 60 s old, so several offers in a row could overbook.
20. **Declines.** A runner that declined, or let an offer expire, is skipped for that run. When every runner that fits has declined, the list resets on the next dispatch pass rather than the same step, and a wake-up timer (the offer timeout) makes sure that pass happens even if nothing else arrives (for example after a late accept that expired the offer itself). _Alternative:_ re-offer at once. _Why not:_ a lone runner that keeps declining would loop at round-trip speed, bumping the epoch each time.
21. **Named local queues** belong to the first runner that opens them, from a run it has accepted (an outstanding offer can't open one), until `api.release_queue`. _Alternative:_ release the queue when the owner's runs end. _Why not:_ named queues outlive runs, and the design doesn't say.
22. **Lease bounds use server time only.** `reportedAt` from the runner is ignored. _Alternative:_ trust runner timestamps after an outage. _Why not:_ runner clocks are untrusted, and billing must use server-observed bounds.
23. **Resurrect is not in this slice.** Terminal states are absorbing. _Alternative:_ allow a new epoch on a terminal run. _Why not:_ that breaks the one-terminal-event guarantee; it needs its own design.
24. **No zod.** Validation is a small hand-written checker. _Alternative:_ zod, like the API. _Why not:_ this package should have zero dependencies.
25. **Job specs are allowlisted, and the Docker request is built from the vetted copy.** No user-defined networks: `networkMode` is `bridge` or `none`. _Alternative:_ a denylist of dangerous values. _Why not:_ denylists miss `container:<id>` namespace joins, new security options and Docker fields nobody listed. Any network a runner needs is the runner's own configuration, not something a spec asks for.
26. **Volumes are named by the runner.** `checkJobSpec` takes a runner-chosen per-run `volumePrefix` (e.g. `ccrun-<runId>-`, ending in a separator) and accepts only volumes named the prefix plus letters and digits. Run IDs may contain separators (nanoid), so a plain prefix match would let run `a` mount `ccrun-a-b-data` of run `a-b`; with no separator after the prefix, every name has exactly one possible prefix. Without a prefix, all volume mounts are refused. _Alternative:_ the spec asks for logical mounts and the runner picks the names. _Why not (for now):_ a prefix check is one argument and keeps the spec shape unchanged. Either way a signed spec can't name the runner's state, spool or key volumes, or another run's volumes. The guard sees names only, not what exists on the host: a pre-existing volume that happens to match (say a local-driver volume bound to a host path) would pass. So the runner must create each run's volumes itself, fresh, before mounting them, and refuse to mount a matching volume it didn't create (or verify its driver and options first).
27. **The run timeout counts from accept**, not from `RUNNING`, so `STARTING → TIMING_OUT` is legal. _Alternative:_ count from `RUNNING` (Apify's view) and add a separate start deadline. _Why not:_ a container stuck pulling or creating, with a renewing lease, would otherwise never time out, and one deadline is simpler than two. The time spent starting counts against the run's timeout.
28. **Message size caps.** IDs (run, runner, connection, instance, queue) are at most 256 characters, status messages and host reasons at most 4096, and label and lease-claim lists at most 1024 entries. Anything larger is `invalid_message`. _Alternative:_ leave size limits to the transport. _Why not:_ these values land in the persisted state, so the machine enforces them itself.
29. **Finished runs are pruned by the host** (`host.prune_runs`), not by the machine. Runs waiting for a retry are kept until the retry links, unless the host passes `includePendingRetries` (for a retry it will never mint). A runner message about a pruned run is `unknown_run` (the container is killed, as for a finished run). _Alternative:_ drop runs automatically after a configured age. _Why not:_ retention is the host's policy.
30. **Steps cost what they touch, not the number of runs.** Runs live in `runShards` (256 shards by a pinned FNV-1a hash of the run ID; the count is stored in the state), so a write copies one shard instead of every run; read them with `getRun` and `listRuns`. Two indexes are kept wherever a status changes: `active` (unfinished runs other than `QUEUED`) and `queued`, the `QUEUED` runs grouped by requirement class (memory and labels, `requirementClass`), each list FIFO. Deadlines are settled from `active` only. Dispatch repeatedly offers the oldest queued run that fits a runner with a free slot, looking only at the head of each class: runs of one class fit the same runners and usage only grows during a pass, so a class that fits nothing is skipped for the rest of the pass. That is the same choice as walking the whole queue in order, checked against the previous dispatch on 120,000 random steps (7,346 offers, identical effects). Measured with plain node: building a 20,000-run queue takes 0.5 s (45 s with a flat runs map; more than 5 minutes before the indexes), a step with nothing to place stays at about 0.01 ms whatever the queue length, and a create at 100,000 queued runs costs about 0.4 ms (copying the class's ID list). _Alternative:_ a flat `runs` map, and walking every queued run. _Why not:_ every write copied every run and every step scanned the queue, so cost grew with history and backlog. `listQueued` gives the merged queue order (queue position) when a host needs it. Known limit: each offer looks at the head of every class, so a pass costs O(classes × offers). That's fine for a handful of memory tiers and label sets. Thousands of distinct classes would need a heap of class heads.
