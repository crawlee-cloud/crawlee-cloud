/**
 * Runs the work the API offers. Everything is gated on the sealed job spec carried by the offer:
 *
 *   offer -> open + verify (pinned key) -> identity/expiry checks -> hard refusals (`checkJobSpec`, with this run's
 *   volume prefix) -> this machine's own image allowlist -> capacity -> (local image / volumes present?) -> accept
 *   -> `RUNNING` seq 1 -> wait for the API's ack of seq 1 -> pull -> volumes -> INPUT -> create -> start -> logs
 *   -> exit -> cleanup -> the final status.
 *
 * Any failure before the accept is a `decline` with a short reason, and nothing was touched on Docker beyond reads.
 * A failure after it (pull, create, start) is reported as `FAILED`. The container starts only once the API has
 * acknowledged seq 1: the run's API token works only after the lease is taken, and the API may refuse the accept.
 *
 * A running run can also be changed in place, without a new lease or epoch: a `reboot` stops its container and starts
 * the same one again; a `metamorph` opens a new sealed spec (AAD with the request's number, checked like an offer
 * against this machine's own rules) BEFORE touching anything, pulls its image, stops the old container, stores the new
 * input under `INPUT-METAMORPH-<n>` and runs a new container in the run's slot, on the run's volumes, with the run's
 * labels, timeout and memory. Each is answered (`runner.metamorphed` / `runner.rebooted`) with the request's `n`; a
 * request whose `n` is at or below the last one applied is only answered again. A request that cannot be carried out
 * ends the run `FAILED`, as any failure after the accept does.
 *
 * The Docker create request is built from the vetted container part of the spec and settings of this runner only
 * (memory, pids limit, labels). The spec cannot widen it.
 */
import { StringDecoder } from 'node:string_decoder';
import {
  checkJobSpec,
  checkJobSpecProxy,
  MAX_REPORT_REF_LENGTH,
  OFFER_TIMEOUT_MS,
  MAX_REPORT_REGISTRY_LENGTH,
  parseServerMessage,
  parseStorageMode,
  PLAIN_ID_RE,
  pinnedRepository,
  validatePullReport,
  type JobSpecContainer,
  type JobSpecProxy,
  type SealedJobSpec,
  type PullOutcome,
  type RunnerFeature,
} from '@crawlee-cloud/runner-protocol';
import { hasRegistryHost, isAllowed, registryHostOf } from './allowedImages.js';
import { classifyPullError } from './pullReport.js';
import type { RunnerConfig } from './config.js';
import type { ContainerInfo, ContainerRequest, DockerEngine } from './docker.js';
import type { Identity } from './identity.js';
import { JobSpecError, openJobSpec, validateJobSpec, type JobSpec } from './jobSpec.js';
import {
  LABEL_PROXY,
  NetworkPoolsError,
  ProxySetupError,
  RunProxies,
  type GatewayFactory,
  type ProxyHandle,
} from './proxy/runProxy.js';
import { LABEL_SHIM, RunShims, type ShimFactory, type ShimHandle } from './shim/runShim.js';
import { DatasetPushInterceptor, RunHeld } from './shim/datasetPush.js';
import { KvRecordsInterceptor, type RecordStore } from './shim/kvRecords.js';
import { BucketError } from './bucket/client.js';
import type { ShimInterceptor } from './shim/server.js';
import { SegmentUploader, defaultSleep, type UploadOutcome } from './segments/uploader.js';
import { putSegment } from './segments/put.js';
import { PreviewCollector, uploadPreview } from './segments/preview.js';
import { SeqStore } from './segments/seqStore.js';
import { ModeStore, StorageModeStore } from './segments/modeStore.js';

export type Send = (m: Record<string, unknown>) => void;
/** Sends a frame only the host's `welcome.features` allows; the connection drops it otherwise. */
/** Returns false when the frame was dropped (not connected, or the feature is not listed). */
export type SendOptional = (feature: RunnerFeature, m: Record<string, unknown>) => boolean | void;

export interface RunTiming {
  /** One "second" of a spec's timeout and of the stop grace, in ms. Tests shrink it. */
  secondMs: number;
  logFlushMs: number;
  /** How long to wait for the API to acknowledge seq 1 before giving up on the run. */
  ackTimeoutMs: number;
  /** Pause log frames this long after the API answered `backpressure`. */
  backpressureMs: number;
  /** How often the lease deadline of every run is checked. */
  watchdogMs: number;
  /** Time past a run's lease TTL before the runner stops hearing-less runs. Defaults to the config's setting. */
  leaseGraceMs: number;
  /** The runner-wide log budget: this many frames at once, then one per `logRefillMs`. */
  logBurst: number;
  logRefillMs: number;
  /** A finished run's container is kept at most this long for the final ack; then it is removed. */
  keepMs: number;
  /** After the container ends, how long the run's dataset pushes may take to reach the host before the run fails. */
  uploadDrainMs: number;
}

const DEFAULT_TIMING: Omit<RunTiming, 'leaseGraceMs'> = {
  secondMs: 1000,
  logFlushMs: 1000,
  ackTimeoutMs: 60_000,
  backpressureMs: 2_000,
  watchdogMs: 30_000,
  // the API allows 200 frames at once, then 50 a second, on a socket; stay well under it (hello, metrics, status)
  logBurst: 40,
  logRefillMs: 50,
  keepMs: 15 * 60_000,
  // under keepMs: the final status must still be sent while the container is kept
  uploadDrainMs: 10 * 60_000,
};

export const LABEL_RUNNER = 'crawlee-cloud.runner';
export const LABEL_RUN = 'crawlee-cloud.run';
/** Epoch ms at which the run's timeout fires; lets a restarted runner keep enforcing it. */
export const LABEL_DEADLINE = 'crawlee-cloud.deadline';
export const LABEL_EPOCH = 'crawlee-cloud.epoch';
/** On the container a metamorph started: its number, so a runner restart still knows the last one applied. */
export const LABEL_METAMORPH = 'crawlee-cloud.metamorph-n';
export const LABEL_MEMORY = 'crawlee-cloud.memory-mb';
/** On the container a metamorph started with its own input: the key of that record, for a runner restart. */
export const LABEL_INPUT_KEY = 'crawlee-cloud.input-key';
/** `1` on a container whose default-dataset pushes go to the host as segments (decided once per epoch). */
export const LABEL_SEGMENTS = 'crawlee-cloud.segments';
/** The run's default dataset id, when it is in segment mode. */
export const LABEL_DATASET = 'crawlee-cloud.dataset';
/** The run's storage mode (`host`, `linked` or `private`): decided at the offer, kept for the epoch and across a restart. */
export const LABEL_STORAGE = 'crawlee-cloud.storage';
const SEGMENT_ID = PLAIN_ID_RE;
/** The write path asks for the bucket to be tested again at most this often. */
const RETEST_MIN_INTERVAL_MS = 60_000;
/** How long a linked or private offer waits for the first bucket self-test before it is judged. */
const FIRST_SELF_TEST_WAIT_MS = 15_000;
/** An offer is answered this long before the host's offer timeout. */
const OFFER_ANSWER_MARGIN_MS = 2_000;

/** The API's frame limit is 80 KB: stay clear of it, and of the 64 KB batch limit. */
const MAX_FRAME_BYTES = 60_000;
/** Log text kept while the API pushes back; the oldest goes first. */
const MAX_LOG_BACKLOG = 1_000_000;
const STOP_GRACE_SECS = 10;
const MAX_INPUT_BYTES = 256 * 1024;
/** The longest delay a timer holds (2^31-1 ms); a longer run timeout re-arms for the rest. */
const MAX_TIMER_MS = 2 ** 31 - 1;
/** How long offers needing a run network are declined after Docker refused to create one. */
const NO_NETWORK_MS = 60_000;
const DROP_MARK = '[runner: log output dropped]\n';
/** The lease TTL assumed for a run found again after a restart (the API's default). */
const DEFAULT_LEASE_TTL_MS = 180_000;

/** What the runner knows of its socket: log output waits while it is down or backed up. */
export interface Link {
  connected: () => boolean;
  congested: () => boolean;
  /** Connected, and the host listed `feature` in its welcome. Absent: false. */
  canSend?: (feature: RunnerFeature) => boolean;
}

type Status = 'RUNNING' | 'SUCCEEDED' | 'FAILED' | 'ABORTED' | 'TIMED_OUT';
const REFUSED_DETAIL = "image not in the runner's allowlist";
const TERMINAL = new Set<Status>(['SUCCEEDED', 'FAILED', 'ABORTED', 'TIMED_OUT']);

interface Run {
  runId: string;
  epoch: number;
  memoryMb: number;
  seq: number;
  acked: number;
  last: { status: Status; message?: string } | null;
  terminal: boolean;
  /** Still holding a slot: false once the container is gone and only the final status awaits its ack. */
  active: boolean;
  containerId: string | null;
  volumes: string[];
  stopReason: 'abort' | 'timeout' | null;
  revoked: boolean;
  timeout: NodeJS.Timeout | null;
  logBuf: string;
  logTimer: NodeJS.Timeout | null;
  leaseTtlMs: number;
  /** When the API last heard from this runner (a hello or metrics frame that went out). */
  lastRenewal: number;
  cleaning: Promise<void> | null;
  /** `begin` has not yet handed the run to `supervise`: it still creates things, so a revoke is left to it. */
  starting: boolean;
  /** Epoch ms of the timeout, put on the container as a label. */
  deadline: number | null;
  keepTimer: NodeJS.Timeout | null;
  /** Output was dropped when the socket was down at the end: say so after the reconnect. */
  dropped: boolean;
  ackWaiters: Array<{ seq: number; resolve: (ok: boolean) => void }>;
  /** The run's proxy gateway and network, when the spec asked for one. */
  proxy: ProxyHandle | null;
  /** The last metamorph / reboot number carried out for this run and epoch (0: none). */
  applied: { metamorph: number; reboot: number };
  /** A metamorph or reboot in progress. At most one; `supervise` waits for it when its container exits. */
  transition: Promise<void> | null;
  /** Raised each time a transition left a container to follow; `supervise` compares it to know it must follow on. */
  supGen: number;
  /** A request that arrived before `begin` had started the container: carried out as soon as it has. */
  deferred: (() => void) | null;
  /** True once `supervise` follows the container: only then can a request be carried out at once. */
  watching: boolean;
  /** Set (synchronously) when `supervise` has seen the container end for good: no request may start after it. */
  finishing: boolean;
  /** A reboot restarted the container at this time (unix seconds): its logs are followed from then on. */
  followSince: number | null;
  /** The key-value record the current container was given as its input (`INPUT` unless a metamorph named another). */
  inputKey: string;
  /** True while the current container is joined to the run's proxy network (a container with no network is not). */
  onNetwork: boolean;
  /** The run's API shim, when the container reaches the API through one. */
  shim: ShimHandle | null;
  /** `finish` is waiting for the run's dataset pushes. */
  finalizing?: boolean;
  /** The run's dataset segments: set when the run is in segment mode (the whole epoch). */
  segments: SegmentMode | null;
  /** The run's container carries `LABEL_SEGMENTS=1`: its seq file and mode record are removed with the run. */
  segmentFiles: boolean;
  /** The dataset label of such a container (carried to its next one, also when this process cannot use it). */
  segmentDataset: string;
  /** The storage mode of the offer (a container with no label is `host`). */
  storage: StorageMode;
  /** The run's default key-value store id (fixed for the epoch; a recovered run reads it from its container). */
  kvStoreId: string;
}

type StorageMode = 'host' | 'linked' | 'private';

interface SegmentMode {
  datasetId: string;
  /** The run's own API token, which the interceptor recognises its pushes by. */
  token: string;
  uploader: SegmentUploader;
  push: DatasetPushInterceptor;
  /** A private run's first stored items, for its dataset preview; null for the other modes. */
  previews: PreviewCollector | null;
  /** The code of the last upload that failed with nothing stored after it; cleared by a later success. */
  failed: string | null;
  closed: boolean;
  /** Set once a push was refused `storage_limit`: the run ends FAILED whatever came after. */
  sticky: string | null;
}

export class RunManager {
  private readonly runs = new Map<string, Run>();
  private draining = false;
  /**
   * Until when offers that need a run network are declined `no_network`: Docker just refused to create one (usually
   * no address pool left). Cleared when a run network is removed.
   */
  private noNetworkUntil = 0;
  private pausedUntil = 0;
  private idleWaiters: Array<() => void> = [];
  private readonly timing: RunTiming;
  private sendOptional: SendOptional = () => {};
  /** `runId:epoch` of the runs that already sent a pull report (bounded: the oldest are forgotten). */
  private readonly reported = new Set<string>();
  private link: Link = { connected: () => true, congested: () => false };
  private tokens: number;
  private tokensAt = Date.now();
  private watchdog: NodeJS.Timeout | null = null;
  /** The process is ending or the API let go of everything: no status goes out and no timer starts any more. */
  private disposed = false;
  private retestAt = -Infinity;
  private retesting: Promise<void> | null = null;
  /** Offers waiting for the first self-test, as `runId:epoch`. */
  private readonly waitingOffers = new Map<string, symbol>();
  private readonly proxies: RunProxies;
  private readonly shims: RunShims;

  constructor(
    private readonly cfg: RunnerConfig,
    private readonly id: Identity,
    private readonly docker: DockerEngine,
    private send: Send,
    private readonly deps: {
      log?: (m: string) => void;
      fetch?: typeof fetch;
      now?: () => number;
      timing?: Partial<RunTiming>;
      /** Makes the proxy gateway (tests bind it elsewhere). */
      proxyGateway?: GatewayFactory;
      /** Makes the API shim (tests bind it elsewhere). */
      apiShim?: ShimFactory;
      /** Whether the last bucket self-test passed. Absent: no test has passed, so bucket offers are declined. */
      bucket?: {
        ok: () => boolean;
        /** True until the first self-test has finished (and there is a bucket to test). */
        pending?: () => boolean;
        /** Resolves when the first result is in or after `ms`. */
        settled?: (ms: number) => Promise<void>;
        /** Tests again now: for a permanent bucket error met on a run's write path. */
        retest?: () => Promise<unknown>;
      };
      /** The runner's own bucket: where the segments of a linked or private run are written. Never the grant URL. */
      bucketClient?: {
        put: (
          key: string,
          body: Buffer,
          contentType?: string,
          opts?: { signal?: AbortSignal; timeoutMs?: number }
        ) => Promise<void>;
        /** What a private run's records need beyond segments (without them the run's record routes answer 503). */
        getObject?: RecordStore['getObject'];
        head?: RecordStore['head'];
        delete?: RecordStore['delete'];
        listPage?: RecordStore['listPage'];
      };
      /** Whether this process runs in a container. Default: `/.dockerenv` exists. */
      inContainer?: () => boolean;
      /** @internal Tests only: the uploader's own knobs (never from config or a frame). */
      segmentTesting?: {
        allowLoopbackHttp?: boolean;
        answerTimeoutMs?: number;
        putTimeoutMs?: number;
      };
    } = {}
  ) {
    this.proxies = new RunProxies(docker, {
      runnerId: id.runnerId,
      selfContainer: cfg.selfContainer,
      controlPlaneHost: new URL(cfg.apiUrl).hostname,
      apifyUpstream: cfg.apifyProxyUpstream ?? null,
      networkPool: cfg.networkPool,
      ...(deps.proxyGateway ? { factory: deps.proxyGateway } : {}),
      ...(deps.inContainer ? { inContainer: deps.inContainer } : {}),
      log: (m) => this.log(m),
    });
    this.shims = new RunShims(this.proxies, {
      upstream: cfg.apiUrl,
      extraHeaders: cfg.accessHeaders,
      ...(deps.apiShim ? { factory: deps.apiShim } : {}),
      log: (m) => this.log(m),
    });
    this.timing = {
      ...DEFAULT_TIMING,
      leaseGraceMs: cfg.leaseGraceSecs * 1000,
      ...deps.timing,
    };
    this.tokens = this.timing.logBurst;
  }

  private log(m: string) {
    (this.deps.log ?? ((x) => console.log(`${new Date().toISOString()} ${x}`)))(m);
  }

  /** Where optional frames go (see {@link SendOptional}); without one they are never sent. */
  setOptionalSender(send: SendOptional): void {
    this.sendOptional = send;
  }

  /** Replace the way frames leave (a new socket after a reconnect). */
  setSender(send: Send): void {
    this.send = send;
  }

  /** The connection tells the manager when the socket is up and how backed up it is. */
  setLink(link: Link): void {
    this.link = link;
  }

  /** The API has just heard from this runner (a hello or metrics frame went out): every lease is renewed. */
  renewed(): void {
    const now = Date.now();
    for (const r of this.runs.values()) r.lastRenewal = now;
  }

  // ── what the connection reports ──

  /**
   * The runner's whole capacity, not what is free: the API counts the runs it has leased itself, and a number that
   * also dropped for every run would be subtracted twice. 0 slots while draining.
   */
  capacity(): { slots: number; memoryMb: number } {
    return { slots: this.draining ? 0 : this.cfg.slots, memoryMb: this.cfg.memoryMb };
  }

  /** What is still free, checked locally against each offer. */
  private free(): { slots: number; memoryMb: number } {
    let n = 0;
    let mem = 0;
    for (const r of this.runs.values())
      if (r.active) {
        n += 1;
        mem += r.memoryMb;
      }
    return {
      slots: Math.max(0, this.cfg.slots - n),
      memoryMb: Math.max(0, this.cfg.memoryMb - mem),
    };
  }

  /** Every run this machine still answers for, including one whose final status is not acknowledged yet. */
  leases(): Array<{ runId: string; epoch: number }> {
    // a revoked run kept only so `begin` can clean up after itself is no lease any more: never listed, never renewed
    return [...this.runs.values()]
      .filter((r) => !r.revoked)
      .map((r) => ({ runId: r.runId, epoch: r.epoch }));
  }

  get activeCount(): number {
    let n = 0;
    for (const r of this.runs.values()) if (r.active) n += 1;
    return n;
  }

  /** Resolves when no run is active (for `drain`). */
  idle(): Promise<void> {
    if (this.activeCount === 0) return Promise.resolve();
    return new Promise((r) => this.idleWaiters.push(r));
  }

  setDraining(on: boolean): void {
    this.draining = on;
  }

  /**
   * Why a `linked` or `private` offer cannot be served, or null. The host moves a declined run to another runner and
   * fails it only when every eligible runner declined; an accepted run without a working bucket path would fail on
   * every write. A host-storage offer never depends on the bucket.
   */
  private storageDecline(spec: JobSpec): string | null {
    const mode = parseStorageMode(spec.storageMode);
    if (mode === null || mode === 'host') return null;
    // the run id goes into file names and bucket keys: refused before any file is touched
    if (!SEGMENT_ID.test(spec.runId)) return 'storage_unsupported';
    const listed = this.link.canSend?.('segment_upload') ?? false;
    if (mode === 'private') {
      const dataset = spec.env.APIFY_DEFAULT_DATASET_ID;
      const other = spec.env.ACTOR_DEFAULT_DATASET_ID;
      const store = spec.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID;
      const otherStore = spec.env.ACTOR_DEFAULT_KEY_VALUE_STORE_ID;
      // a private run's dataset pushes may only ever go to the bucket, so segment mode must be certain
      const segments =
        this.cfg.apiShim &&
        Boolean(spec.env.APIFY_TOKEN) &&
        spec.container.networkMode !== 'none' &&
        listed &&
        dataset !== undefined &&
        SEGMENT_ID.test(dataset) &&
        SEGMENT_ID.test(spec.runId) &&
        (other === undefined || other === dataset) &&
        // the records of a private run go to the bucket under one store id, which must be certain too
        store !== undefined &&
        SEGMENT_ID.test(store) &&
        (otherStore === undefined || otherStore === store);
      if (!segments) return 'storage_unsupported';
    }
    // linked without the feature: pushes take the API path, no bucket needed
    if (!listed) return null;
    if (this.cfg.bucket === null) return 'no_bucket';
    if (!this.deps.bucket?.ok()) return 'bucket_unhealthy';
    return null;
  }

  // ── messages from the API ──

  /** `m` is a raw frame; anything but a well-formed offer is declined or dropped. */
  onOffer(m: Record<string, unknown>, waited = false, arrivedAt = Date.now()): void {
    const parsed = parseServerMessage(m);
    if (!parsed.ok || parsed.message.type !== 'offer') {
      if (typeof m.runId === 'string' && typeof m.epoch === 'number')
        this.decline(m.runId, m.epoch, 'bad_offer');
      return;
    }
    const { runId, epoch, jobSpec, leaseTtlMs } = parsed.message;
    const have = this.runs.get(runId);
    if (have) {
      if (have.epoch === epoch)
        this.resend(have); // the same offer again
      else this.decline(runId, epoch, 'busy');
      return;
    }
    const decline = (reason: string, detail?: string) => {
      this.log(`declined run ${runId}: ${reason}${detail ? ` (${detail})` : ''}`);
      this.decline(runId, epoch, reason);
    };
    if (this.draining) return decline('draining');
    if (!jobSpec) return decline('no_spec');
    const key = this.cfg.jobSpecSigningKey ?? this.id.jobSpecSigningKey;
    if (!key)
      return decline(
        'no_signing_key',
        "this runner was enrolled without the API's job-spec signing key; enroll it again with a new token, or set RUNNER_JOBSPEC_SIGNING_KEY"
      );
    let spec: JobSpec;
    try {
      spec = openJobSpec(jobSpec, {
        encryptionKey: this.id.encryptionKey,
        signingPublicKey: key,
        runId,
        epoch,
      });
    } catch (e) {
      return decline(e instanceof JobSpecError ? e.reason : 'cannot_open');
    }
    const bad = validateJobSpec(
      spec,
      { workspaceId: this.id.workspaceId, runnerId: this.id.runnerId, runId, epoch },
      (this.deps.now ?? Date.now)()
    );
    if (bad) return decline(bad);
    // shape and hard refusals. The runner's own pattern list (below) is what limits the image; `checkJobSpec` is
    // given the spec's own repository, so it only checks that the image is pinned
    const repo = pinnedRepository(spec.container.image);
    if (!repo) return decline('image_not_pinned');
    const check = checkJobSpec(spec.container, [repo], {
      volumePrefix: volumePrefix(runId, epoch),
    });
    if (!check.ok || !check.vetted) return decline('refused', check.refusals.join(','));
    let proxy: JobSpecProxy | null = null;
    if (spec.proxy !== undefined) {
      // codes only: an upstream URL holds credentials
      const pc = checkJobSpecProxy(spec.proxy, {
        apifyUpstream: this.cfg.apifyProxyUpstream ?? null,
      });
      if (!pc.ok || !pc.vetted) return decline('spec_proxy', pc.refusals.join(','));
      proxy = pc.vetted;
    }
    // a run that gets a proxy gateway or an API shim needs a run network of its own
    if (
      (proxy !== null || (this.cfg.apiShim && Boolean(spec.env.APIFY_TOKEN))) &&
      check.vetted.networkMode !== 'none' &&
      Date.now() < this.noNetworkUntil
    )
      return decline('no_network', 'Docker could not create a run network just now');
    if (
      !isAllowed(spec.image.ref, this.cfg.allowedImages) ||
      !isAllowed(repo, this.cfg.allowedImages)
    ) {
      this.reportPull(runId, epoch, spec.image.ref, null, 'refused', REFUSED_DETAIL);
      return decline('image_not_allowed');
    }
    // an image that is pulled must name its registry: a host-less name would come from Docker Hub, whatever the
    // owner's pattern for local images says
    if (
      spec.image.source === 'registry' &&
      (!hasRegistryHost(spec.image.ref) || !hasRegistryHost(repo))
    ) {
      this.reportPull(runId, epoch, spec.image.ref, null, 'refused', REFUSED_DETAIL);
      return decline('image_not_allowed', 'a pulled image must name its registry host');
    }

    // after the image checks, so a refused image keeps its own reason
    const storage = this.storageDecline(spec);
    if (storage === 'bucket_unhealthy' && !waited && this.deps.bucket?.pending?.()) {
      // no self-test has finished yet (just started): give it a bounded time before judging, and answer before the
      // host gives the offer up (an accept after that would be for a withdrawn offer)
      const key = `${runId}:${epoch}`;
      if (this.waitingOffers.has(key)) return; // the same offer again
      const token = Symbol(key);
      this.waitingOffers.set(key, token);
      const ms = Math.max(
        0,
        Math.min(
          FIRST_SELF_TEST_WAIT_MS,
          OFFER_TIMEOUT_MS - OFFER_ANSWER_MARGIN_MS - (Date.now() - arrivedAt)
        )
      );
      void (this.deps.bucket.settled?.(ms) ?? Promise.resolve()).then(() => {
        if (this.waitingOffers.get(key) !== token || this.disposed) return; // withdrawn meanwhile
        this.waitingOffers.delete(key);
        this.onOffer(m, true, arrivedAt);
      });
      return;
    }
    if (storage) return decline(storage);

    const cap = this.free();
    if (cap.slots < 1) return decline('no_slot');
    if (spec.memoryMb > cap.memoryMb) return decline('no_memory');

    // reserve now: everything above is synchronous, so two offers cannot both take the last slot
    const run: Run = {
      runId,
      epoch,
      memoryMb: spec.memoryMb,
      seq: 0,
      acked: 0,
      last: null,
      terminal: false,
      active: true,
      containerId: null,
      volumes: [],
      stopReason: null,
      revoked: false,
      timeout: null,
      logBuf: '',
      logTimer: null,
      leaseTtlMs: leaseTtlMs ?? DEFAULT_LEASE_TTL_MS,
      lastRenewal: Date.now(),
      cleaning: null,
      starting: true,
      deadline: null,
      keepTimer: null,
      dropped: false,
      ackWaiters: [],
      proxy: null,
      applied: { metamorph: 0, reboot: 0 },
      transition: null,
      supGen: 0,
      deferred: null,
      watching: false,
      finishing: false,
      followSince: null,
      inputKey: 'INPUT',
      onNetwork: false,
      shim: null,
      segments: null,
      segmentFiles: false,
      segmentDataset: '',
      storage: parseStorageMode(spec.storageMode) ?? 'host',
      kvStoreId: spec.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID ?? '',
    };
    this.runs.set(runId, run);
    this.ensureWatchdog();
    void this.begin(run, spec, check.vetted, proxy).catch((e: unknown) => {
      this.log(`run ${runId}: ${e instanceof Error ? e.message : String(e)}`);
      // a revoked run reports nothing, but must still let go of what it made and of its name
      if (run.revoked) return void this.cleanup(run).then(() => this.forget(run));
      void this.finishFailed(run, 'the runner hit an unexpected error');
    });
  }

  onAck(runId: string, seq: number): void {
    const run = this.runs.get(runId);
    if (!run) return;
    run.acked = Math.max(run.acked, seq);
    run.ackWaiters = run.ackWaiters.filter((w) => {
      if (w.seq > run.acked) return true;
      w.resolve(true);
      return false;
    });
    // the final status is in: now the container and volumes can go (they were kept so a restart could report it)
    if (run.terminal && run.acked >= run.seq) void this.cleanup(run).then(() => this.forget(run));
  }

  onAbort(runId: string, epoch: number): void {
    const run = this.runs.get(runId);
    if (!run || run.epoch !== epoch || !run.active) return;
    void this.stopRun(run, 'abort');
  }

  /** The API no longer holds this lease: stop the container at once and report nothing. */
  onRevoked(runId: string, epoch: number): void {
    for (const k of [...this.waitingOffers.keys()]) {
      const [r, e] = [k.slice(0, k.lastIndexOf(':')), Number(k.slice(k.lastIndexOf(':') + 1))];
      if (r === runId && (epoch === 0 || epoch === e)) this.waitingOffers.delete(k);
    }
    const run = this.runs.get(runId);
    if (!run || (epoch !== 0 && epoch !== run.epoch)) return;
    run.revoked = true;
    this.closeSegments(run);
    // the container's API calls stop now, before Docker is asked anything
    if (run.shim) void run.shim.shim.close().catch(() => {});
    for (const w of run.ackWaiters.splice(0)) w.resolve(false);
    // `begin` is still creating things: it sees the flag after its next await, removes what it made, and forgets the
    // run. Forgetting it here would free its volume names while a create is in flight. But a docker call that hangs
    // must not hold the slot and the memory meanwhile: free them now, and keep only the names (and a `busy` answer).
    if (run.starting) {
      run.active = false;
      this.notifyIdle();
      return;
    }
    // a forced removal stops a running container, and also takes one that was created but not started yet
    void this.cleanup(run).then(() => this.forget(run));
  }

  /** A host frame about a dataset segment (a grant, a receipt, an error): to the run it names. */
  onUploadFrame(m: Record<string, unknown>): void {
    if (typeof m.runId !== 'string') return;
    const run = this.runs.get(m.runId);
    if (!run?.segments || run.revoked) return;
    // a frame of another epoch is the uploader's to ignore (error frames carry none)
    run.segments.uploader.onFrame(m);
  }

  /** The socket is gone: an answer a segment upload waits for is lost. */
  onLinkDown(): void {
    for (const run of this.runs.values()) run.segments?.uploader.onDisconnect();
  }

  onBackpressure(): void {
    this.pausedUntil = Date.now() + this.timing.backpressureMs;
  }

  /** After a reconnect: say again where every run stands (the API ignores a seq it has already seen). */
  resync(): void {
    for (const run of this.runs.values()) {
      this.resend(run);
      if (run.dropped) {
        run.dropped = false;
        this.send({ type: 'log', runId: run.runId, epoch: run.epoch, data: DROP_MARK });
      }
    }
  }

  /** The API refused everything about this socket's runs, or the process is ending: nothing to do but let go. */
  dispose(): void {
    this.disposed = true;
    if (this.watchdog) clearInterval(this.watchdog);
    this.watchdog = null;
    for (const run of this.runs.values()) {
      if (run.timeout) clearTimeout(run.timeout);
      if (run.logTimer) clearTimeout(run.logTimer);
      // the process is ending: a container left running gets its shim back from the next process (`recover`)
      if (run.shim) void run.shim.shim.close().catch(() => {});
      // its seq file stays: the next process continues from it
      this.closeSegments(run);
    }
  }

  /**
   * The runner is revoked or refused for good: stop and remove every container this runner started, whether this
   * process knows it or not, and the volumes of the runs it knows. Reports nothing (the API has let go of them).
   */
  async killAll(): Promise<number> {
    this.dispose();
    const found = await this.docker.listContainers({ [LABEL_RUNNER]: this.id.runnerId });
    for (const c of found) {
      await this.docker.killContainer(c.id).catch(() => {});
      await this.docker.removeContainer(c.id).catch((e: unknown) => {
        this.log(`could not remove container ${c.name}: ${String(e)}`);
      });
    }
    for (const run of [...this.runs.values()]) {
      run.revoked = true;
      for (const w of run.ackWaiters.splice(0)) w.resolve(false);
      await this.cleanup(run);
      this.forget(run);
    }
    const left = await this.docker
      .listVolumes({ [LABEL_RUNNER]: this.id.runnerId })
      .catch(() => []);
    for (const v of left) await this.docker.removeVolume(v).catch(() => {});
    await this.proxies.release(null, { [LABEL_RUNNER]: this.id.runnerId });
    return found.length;
  }

  // ── restart recovery ──

  /**
   * Containers this runner started before a restart are still running (or finished) on Docker. Take them back so
   * they are listed as leases in `hello`: the API keeps those it knows and revokes the rest (which then get killed).
   * Not covered: output written while the runner was down is read again from the restart on, not from the gap.
   * The memory they hold comes from the container's label (a container without one counts as 0).
   */
  async recover(): Promise<number> {
    // the highest epoch of a run is the one the API can still hold; the others are strays, removed below
    const found = (await this.docker.listContainers({ [LABEL_RUNNER]: this.id.runnerId })).sort(
      (a, b) => (Number(b.labels[LABEL_EPOCH]) || 0) - (Number(a.labels[LABEL_EPOCH]) || 0)
    );
    let n = 0;
    for (const c of found) {
      const runId = c.labels[LABEL_RUN];
      const epoch = Number(c.labels[LABEL_EPOCH]);
      if (!runId) continue;
      if (!Number.isSafeInteger(epoch) || epoch < 0) {
        // not an epoch this runner wrote: left alone, and no other run's recovery depends on it
        this.log(`recover: container ${c.id} has an unusable epoch label; left alone`);
        continue;
      }
      const have = this.runs.get(runId);
      if (have) {
        // another epoch of a run already taken back: only one can be the lease, the other must not keep running
        if (have.epoch !== epoch) void this.removeStray(c.id, runId, epoch);
        continue;
      }
      n += 1;
      // the run's volumes, so a metamorph that names one of them after the restart reuses it (and not "exists")
      const volumes = await this.docker
        .listVolumes({
          [LABEL_RUNNER]: this.id.runnerId,
          [LABEL_RUN]: runId,
          [LABEL_EPOCH]: String(epoch),
        })
        .catch(() => [] as string[]);
      // an earlier seq may already be acknowledged: continue above any the earlier process can have used
      const run: Run = {
        runId,
        epoch,
        memoryMb: Math.max(0, Math.floor(Number(c.labels[LABEL_MEMORY]) || 0)),
        seq: Math.floor((this.deps.now ?? Date.now)() / 1000),
        acked: 0,
        last: null,
        terminal: false,
        active: true,
        containerId: c.id,
        volumes,
        stopReason: null,
        revoked: false,
        timeout: null,
        logBuf: '',
        logTimer: null,
        leaseTtlMs: DEFAULT_LEASE_TTL_MS,
        lastRenewal: Date.now(),
        cleaning: null,
        starting: false,
        deadline: null,
        keepTimer: null,
        dropped: false,
        ackWaiters: [],
        proxy: null,
        applied: {
          metamorph: Math.max(0, Math.floor(Number(c.labels[LABEL_METAMORPH]) || 0)),
          reboot: 0,
        },
        transition: null,
        supGen: 0,
        deferred: null,
        watching: false,
        finishing: false,
        followSince: null,
        inputKey: c.labels[LABEL_INPUT_KEY] || 'INPUT',
        onNetwork: false,
        shim: null,
        segments: null,
        segmentFiles: c.labels[LABEL_SEGMENTS] === '1',
        segmentDataset: c.labels[LABEL_DATASET] ?? '',
        storage: await this.restoredStorage(runId, epoch, c.labels[LABEL_STORAGE]),
        kvStoreId: c.env?.APIFY_DEFAULT_KEY_VALUE_STORE_ID ?? '',
      };
      this.runs.set(runId, run);
      this.ensureWatchdog();
      this.log(
        `recovered run ${runId} (container ${!c.started ? 'never started' : c.running ? 'running' : 'finished'})`
      );
      this.report(run, 'RUNNING');
      const deadline = Number(c.labels[LABEL_DEADLINE]);
      if (c.running && Number.isFinite(deadline) && deadline > 0) {
        run.deadline = deadline;
        this.armTimeout(run, deadline);
      }
      // created and never started: Docker reports exit code 0 for it, which is not an outcome
      if (!c.started) {
        void this.finishFailed(run, 'the container never started (the runner stopped first)');
        continue;
      }
      const proxyMode = c.labels[LABEL_PROXY];
      // a finished container needs no gateway: it only reports how it ended. Only a direct gateway can come back:
      // the upstream URLs and the Apify Proxy password were never written anywhere, and a mode this runner does not
      // know (labelled by a later image) must never be served as direct
      if (c.running && proxyMode && proxyMode !== 'direct') {
        const what =
          proxyMode === 'apify'
            ? 'Apify proxy'
            : proxyMode === 'upstream'
              ? 'upstream proxy'
              : 'proxy';
        void this.finishFailed(run, `the runner restarted and cannot restore the run's ${what}`);
        continue;
      }
      void (async () => {
        if (c.running && c.labels[LABEL_SHIM] === '1') {
          try {
            run.shim = await this.shims.restore(this.runLabels(run), c, [
              ...(await this.restoredSegments(run, c)),
              ...this.recordsFor(
                run,
                c.env?.APIFY_TOKEN ?? '',
                c.env?.APIFY_DEFAULT_KEY_VALUE_STORE_ID
              ),
            ]);
          } catch (e) {
            const why = e instanceof ProxySetupError ? e.message : 'unexpected error';
            // never a reason to fail the run: its API calls fail until it ends, the Actor itself keeps running
            this.log(
              `run ${runId}: could not restore the API shim: ${why}; the run keeps running without it`
            );
          }
          if (run.shim) {
            if (run.revoked || !run.active) {
              await run.shim.shim.close().catch(() => {});
              this.closeSegments(run);
              return;
            }
            this.log(`run ${runId}: API shim restored`);
          } else this.closeSegments(run);
        }
        if (c.running && proxyMode) {
          try {
            run.proxy = await this.proxies.restore(this.runLabels(run), c);
          } catch (e) {
            const why = e instanceof ProxySetupError ? e.message : 'unexpected error';
            this.log(`run ${runId}: could not restore the proxy gateway: ${why}`);
            return this.finishFailed(
              run,
              `the runner restarted and could not restore the run's proxy gateway (${why})`
            );
          }
          // revoked or ended while it was restored: whatever let go of the run found no gateway to close yet
          if (run.revoked || !run.active) {
            await run.proxy.gateway.close().catch(() => {});
            return;
          }
          run.onNetwork = true;
          this.log(`run ${runId}: proxy gateway restored`);
        }
        await this.supervise(run, c, true);
      })().catch((e: unknown) =>
        this.log(`run ${runId}: ${e instanceof Error ? e.message : String(e)}`)
      );
    }
    await this.removeOrphanVolumes();
    await this.removeOrphanNetworks();
    return n;
  }

  /** Like the volumes: a run network of a run not taken back (or of another epoch) is removed. */
  private async removeOrphanNetworks(): Promise<void> {
    const keep = new Set<string>();
    for (const run of this.runs.values())
      for (const id of await this.proxies.list(this.runLabels(run))) keep.add(id);
    await this.proxies.release(null, { [LABEL_RUNNER]: this.id.runnerId }, keep);
  }

  /**
   * Volumes are made before the container: a runner that stopped in between left volumes no container points to.
   * Their run is not taken back (no lease in `hello`), so nothing else would ever remove them, and a later offer of
   * the same run naming them again would be declined `volume_exists`. Keep only those of a run taken back, at its epoch.
   */
  private async removeOrphanVolumes(): Promise<void> {
    try {
      const keep = new Set<string>();
      for (const run of this.runs.values())
        for (const v of await this.docker.listVolumes({
          [LABEL_RUNNER]: this.id.runnerId,
          [LABEL_RUN]: run.runId,
          [LABEL_EPOCH]: String(run.epoch),
        }))
          keep.add(v);
      for (const v of await this.docker.listVolumes({ [LABEL_RUNNER]: this.id.runnerId })) {
        if (keep.has(v)) continue;
        this.log(`removing volume ${v}: no run of this runner uses it`);
        await this.docker.removeVolume(v).catch((e: unknown) => {
          this.log(`could not remove volume ${v}: ${String(e)}`);
        });
      }
    } catch (e) {
      // not fatal: the volumes stay until the next start, and an offer naming one is declined `volume_exists`
      this.log(`could not look for leftover volumes: ${String(e)}`);
    }
  }

  // ── the run itself ──

  private async begin(
    run: Run,
    spec: JobSpec,
    vetted: JobSpecContainer,
    proxySpec: JobSpecProxy | null
  ): Promise<void> {
    const { runId, epoch } = run;
    const local = spec.image.source === 'local';
    const imageId = spec.image.digest;
    const mounts = vetted.mounts ?? [];
    const names = mounts.flatMap((m) => (m.type === 'volume' && m.source ? [m.source] : []));

    // checks that can still turn the offer down: nothing has been created yet. A Docker call that fails or times out
    // here is a decline too: the offer was never accepted, so a status for it would be one the API cannot take.
    let refusal: string | null = null;
    try {
      if (local) {
        const have = await this.docker.inspectImage(imageId);
        if (!have || have.id !== imageId) refusal = 'image_not_present';
        // the ID alone says nothing about which image it is: the machine must carry it under the repository the
        // spec names, and that repository must be one the owner allowed
        else if (
          !have.repoTags.some((t) => {
            const r = tagRepository(t);
            return (
              r === pinnedRepository(spec.container.image) && isAllowed(r, this.cfg.allowedImages)
            );
          })
        )
          refusal = 'image_not_allowed';
      }
      for (const v of names) {
        if (refusal) break;
        if (await this.docker.volumeExists(v)) refusal = 'volume_exists';
      }
    } catch (e) {
      this.log(`run ${runId}: ${e instanceof Error ? e.message : String(e)}`);
      refusal = 'docker_error';
    }
    // revoked meanwhile: the API has let go of the offer, so there is no one to decline to
    if (run.revoked) return this.forget(run);
    if (refusal) {
      if (refusal === 'image_not_allowed')
        this.reportPull(runId, epoch, spec.image.ref, null, 'refused', REFUSED_DETAIL);
      return this.refuse(run, refusal);
    }

    this.send({ type: 'accept', runId, epoch });
    if (local) this.reportPull(runId, epoch, spec.image.ref, imageId, 'cached');
    this.report(run, 'RUNNING');
    // the timeout runs from the accept: time spent waiting for the ack or pulling counts against it
    if (spec.timeoutSecs) {
      run.deadline = Date.now() + spec.timeoutSecs * this.timing.secondMs;
      this.armTimeout(run, run.deadline);
    }
    const acked = await this.waitAck(run, 1);

    const fail = (m: string) => this.finishFailed(run, m);
    // checked after every wait below: a lease revoked, or an abort or timeout, that came in meanwhile. Whatever
    // exists by now is removed; a revoked run is forgotten without a word, a stopped one reports how it ended.
    const gone = async (): Promise<boolean> => {
      if (run.revoked) {
        await this.cleanup(run);
        this.forget(run);
        return true;
      }
      if (run.stopReason) {
        await this.cleanup(run);
        if (run.stopReason === 'timeout') this.finish(run, 'TIMED_OUT', 'the run timed out');
        else this.finish(run, 'ABORTED');
        return true;
      }
      return false;
    };
    if (!acked && !run.revoked && !run.stopReason) {
      this.log(`run ${runId}: no acknowledgement of the lease; giving it up`);
      return this.forget(run);
    }
    if (await gone()) return;
    try {
      let image = imageId;
      if (!local) {
        try {
          await this.docker.pullImage(vetted.image);
        } catch (e) {
          const c = classifyPullError(e);
          this.reportPull(runId, epoch, vetted.image, null, c.outcome, c.detail);
          // the daemon's text stays in the runner's log; the host gets the fixed classification
          this.log(
            `run ${runId}: image pull failed: ${e instanceof Error ? e.message : String(e)}`
          );
          if (await gone()) return;
          return await fail(`could not pull the image: ${c.detail}`);
        }
        if (await gone()) return;
        const digest = spec.image.digest;
        const got = await this.docker.inspectImage(vetted.image);
        if (!got || !got.repoDigests.some((d) => d.endsWith(`@${digest}`))) {
          this.reportPull(
            runId,
            epoch,
            vetted.image,
            null,
            'failed',
            'the pulled image does not match the digest in the spec'
          );
          return await fail('the pulled image does not match the digest in the spec');
        }
        this.reportPull(runId, epoch, vetted.image, digest, 'pulled');
        if (await gone()) return;
        image = vetted.image;
      }
      for (const v of names) {
        run.volumes.push(v);
        await this.docker.createVolume(v, this.labels(run));
        if (await gone()) return;
      }
      // the storage mode is recorded before the container exists, whatever the shim does: a restarted runner takes a
      // bucket mode back only with this record, and a run whose mode cannot be recorded must not start
      if (run.storage !== 'host') {
        try {
          await new StorageModeStore(this.cfg.dataDir, runId, epoch).write(run.storage);
        } catch {
          throw new Error('storage mode could not be recorded');
        }
        if (await gone()) return;
      }
      await this.putInput(run, spec);
      if (await gone()) return;
      // a container with no network cannot reach a gateway: run it as asked, without one
      if (proxySpec && vetted.networkMode === 'none')
        this.log(
          `run ${runId}: the spec asks for a proxy but the container has no network; no gateway`
        );
      else if (proxySpec) {
        await this.proxies
          .open(
            `ccrun-${runId}-${epoch}-px`,
            this.runLabels(run),
            proxySpec,
            (h) => (run.proxy = h)
          )
          .catch((e: unknown) => {
            if (e instanceof NetworkPoolsError) this.noNetworkUntil = Date.now() + NO_NETWORK_MS;
            throw e;
          });
        if (await gone()) return;
      }
      // the container's API calls go through the run's shim, on the proxy's network when it has one
      const token = spec.env.APIFY_TOKEN;
      const wantShim = this.cfg.apiShim && vetted.networkMode !== 'none';
      if (wantShim && !token)
        this.log(
          `run ${runId}: the spec has no APIFY_TOKEN; the container reaches the API directly`
        );
      else if (wantShim) {
        await this.shims
          .open(
            `ccrun-${runId}-${epoch}-api`,
            this.runLabels(run),
            run.proxy?.networkId ?? null,
            (h) => (run.shim = h),
            [
              ...(await this.segmentsFor(run, spec, token)),
              ...this.recordsFor(run, token, spec.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID),
            ]
          )
          .catch((e: unknown) => {
            if (e instanceof NetworkPoolsError) this.noNetworkUntil = Date.now() + NO_NETWORK_MS;
            throw e;
          });
        if (await gone()) return;
      }
      const px = run.proxy;
      const sh = run.shim;
      const req: ContainerRequest = {
        name: `ccrun-${runId}-${epoch}`,
        image,
        // the runner's own APIFY_PROXY_* win over the spec's
        env: { ...spec.env, ...(px?.env ?? {}), ...(sh?.env ?? {}) },
        labels: {
          ...this.labels(run),
          ...(run.deadline ? { [LABEL_DEADLINE]: String(run.deadline) } : {}),
          ...(px ? { [LABEL_PROXY]: px.mode } : {}),
          ...(sh ? { [LABEL_SHIM]: '1' } : {}),
          ...this.segmentLabels(run),
        },
        memoryMb: spec.memoryMb,
        cpus: Math.max(0.05, (this.cfg.cpus * spec.memoryMb) / this.cfg.memoryMb),
        pidsLimit: this.cfg.pidsLimit,
        networkMode: vetted.networkMode,
        pidMode: vetted.pidMode,
        ipcMode: vetted.ipcMode,
        mounts,
        securityOpt: vetted.securityOpt ?? ['no-new-privileges'],
      };
      run.containerId = await this.docker.createContainer(req);
      if (await gone()) return;
      if (px) {
        await this.proxies.attach(px, run.containerId);
        run.onNetwork = true;
        if (await gone()) return;
      }
      if (sh) {
        await this.shims.attach(sh, run.containerId, px?.networkId === sh.networkId);
        if (await gone()) return;
      }
      await this.docker.startContainer(run.containerId);
      // Docker gives the container its address at the start: from now on serve that address only
      if (px && !run.revoked) await this.proxies.pin(px, run.containerId);
      if (sh && !run.revoked) await this.shims.pin(sh, run.containerId);
      // revoked while it started: remove it. Stopped while it started: the stop found a container that was not
      // running yet and did nothing, so stop it now.
      if (run.revoked && (await gone())) return;
      if (run.stopReason) await this.docker.killContainer(run.containerId).catch(() => {});
      run.starting = false;
      if (run.revoked && (await gone())) return;
    } catch (e) {
      if (await gone()) return;
      return await fail(
        e instanceof ProxySetupError
          ? `could not start: ${e.message}`
          : `could not start: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)
      );
    }
    const info = await this.docker.inspectContainer(run.containerId).catch(() => null);
    await this.supervise(run, info);
  }

  /** Stop the run when `deadline` (epoch ms) comes; a timer holds at most 24.8 days, so a longer wait re-arms. */
  private armTimeout(run: Run, deadline: number): void {
    const left = deadline - Date.now();
    if (left <= 0) return void this.stopRun(run, 'timeout');
    run.timeout = setTimeout(() => this.armTimeout(run, deadline), Math.min(left, MAX_TIMER_MS));
    run.timeout.unref?.();
  }

  /**
   * Follow the logs, wait for the exit, report the outcome. The container and volumes stay until the API has
   * acknowledged that final status (`onAck`): a restart before then finds the container and reports it again.
   * `recovered`: logs are followed from now on only, and a container that already exited is not replayed.
   */
  private async supervise(
    run: Run,
    info: ContainerInfo | null,
    recovered = false,
    followFrom?: number
  ): Promise<void> {
    const id = run.containerId;
    if (!id) return;
    const gen = run.supGen;
    run.watching = true;
    // a request that came in before there was a container to watch: carried out now, once
    const deferred = run.deferred;
    run.deferred = null;
    if (deferred && !run.stopReason && !run.revoked && run.active) deferred();
    const decoders = { stdout: new StringDecoder('utf8'), stderr: new StringDecoder('utf8') };
    const since =
      followFrom ?? (recovered ? Math.floor((this.deps.now ?? Date.now)() / 1000) : undefined);
    const logs =
      recovered && info && !info.running
        ? Promise.resolve()
        : this.docker
            .followLogs(id, (stream, data) => this.addLog(run, decoders[stream].write(data)), since)
            .catch((e: unknown) => this.log(`run ${run.runId}: log stream ended: ${String(e)}`));
    let code: number;
    for (;;) {
      try {
        code = await this.docker.waitContainer(id);
        break;
      } catch {
        // a failed wait says nothing about the run: look again, and wait again while it still runs
        let now: ContainerInfo | null;
        try {
          now = await this.docker.inspectContainer(id);
        } catch {
          // the daemon does not answer: the container may well be running, so the outcome is not known. Keep trying
          // (a revoke, or the lease deadline, ends this).
          if (run.revoked) {
            code = -1;
            break;
          }
          await sleep(this.timing.logFlushMs);
          continue;
        }
        if (now?.running && !run.revoked) {
          await sleep(this.timing.logFlushMs);
          continue;
        }
        code = now?.exitCode ?? info?.exitCode ?? -1;
        break;
      }
    }
    // nobody changed the container: this exit is the run's end, and from here no metamorph or reboot may start
    if (!run.transition && run.supGen === gen) run.finishing = true;
    await logs;
    this.addLog(run, decoders.stdout.end() + decoders.stderr.end());
    await this.flushLogs(run, true);
    // the container ended because a metamorph or reboot stopped it: follow the one that took its place, or stand
    // aside if the transition ended the run itself
    if (run.transition) await run.transition;
    if (run.supGen !== gen && run.active && !run.revoked && !run.terminal && run.containerId) {
      const from = run.followSince ?? undefined;
      run.followSince = null;
      run.finishing = false;
      const info2 = await this.docker.inspectContainer(run.containerId).catch(() => null);
      return this.supervise(run, info2, false, from);
    }
    run.finishing = true;
    if (run.terminal) return;
    const after = await this.docker.inspectContainer(id).catch(() => null);
    if (run.revoked) {
      await this.cleanup(run);
      return this.forget(run);
    }
    if (run.timeout) clearTimeout(run.timeout);
    if (run.stopReason === 'timeout') return this.finish(run, 'TIMED_OUT', 'the run timed out');
    if (run.stopReason === 'abort') return this.finish(run, 'ABORTED');
    if (code === 0) return this.finish(run, 'SUCCEEDED');
    this.finish(
      run,
      'FAILED',
      after?.oomKilled
        ? 'the container ran out of memory'
        : `the container exited with code ${code}`
    );
  }

  private async stopRun(run: Run, reason: 'abort' | 'timeout'): Promise<void> {
    if (run.stopReason || !run.active) return;
    run.stopReason = reason;
    if (run.timeout) clearTimeout(run.timeout);
    if (!run.containerId) {
      // not created yet: let `begin` stop waiting for the ack and see the flag at once
      for (const w of run.ackWaiters.splice(0)) w.resolve(true);
      return;
    }
    try {
      await this.docker.stopContainer(run.containerId, STOP_GRACE_SECS);
    } catch {
      await this.docker.killContainer(run.containerId).catch(() => {});
    }
  }

  /** One held-bytes counter per run, shared by its dataset push and record interceptors. */
  private readonly runHeld = new WeakMap<Run, RunHeld>();
  private heldFor(run: Run): RunHeld {
    let h = this.runHeld.get(run);
    if (!h) this.runHeld.set(run, (h = new RunHeld()));
    return h;
  }

  /** The record routes of a private run's default store, served from the bucket; none for another mode. */
  private recordsFor(
    run: Run,
    token: string | undefined,
    storeId: string | undefined
  ): ShimInterceptor[] {
    if (run.storage !== 'private') return [];
    const client = this.deps.bucketClient;
    const usable =
      !!client?.getObject &&
      !!client.head &&
      !!client.delete &&
      !!client.listPage &&
      !!storeId &&
      SEGMENT_ID.test(storeId) &&
      SEGMENT_ID.test(run.runId);
    if (!usable)
      this.log(`run ${run.runId}: its records cannot be served from a bucket; they are refused`);
    const c = client;
    const store: RecordStore | undefined =
      usable && c?.getObject && c.head && c.delete && c.listPage
        ? {
            put: (k, b, t, o) => c.put(k, b, t, o),
            getObject: (k, o) => c.getObject!(k, o),
            head: (k, o) => c.head!(k, o),
            delete: (k, o) => c.delete!(k, o),
            listPage: (p, o) => c.listPage!(p, o),
          }
        : undefined;
    return [
      new KvRecordsInterceptor({
        storeId: storeId ?? '',
        runId: run.runId,
        workspaceId: this.id.workspaceId,
        token: token ?? '',
        store,
        runHeld: this.heldFor(run),
        blockAll: !store,
        onPermanent: () => this.retestBucket(),
      }),
    ];
  }

  private async putInput(run: Run, spec: JobSpec, key = 'INPUT'): Promise<void> {
    if (!spec.input) return;
    const store = spec.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID;
    if (run.storage === 'private') return this.putPrivateInput(spec, key, store);
    const token = spec.env.APIFY_TOKEN;
    // the runner's own call goes to the API it enrolled with, never to an address the spec names: the token and the
    // access headers must not leave for a host the spec chose
    const base = this.cfg.apiUrl.replace(/\/+$/, '');
    if (!store || !token) throw new Error('the spec has an input but no key-value store or token');
    const body =
      spec.input.encoding === 'base64'
        ? Buffer.from(spec.input.value, 'base64')
        : Buffer.from(spec.input.value, 'utf8');
    if (body.length > MAX_INPUT_BYTES) throw new Error('the input is too large');
    const res = await (this.deps.fetch ?? fetch)(
      `${base}/v2/key-value-stores/${encodeURIComponent(store)}/records/${encodeURIComponent(key)}`,
      {
        method: 'PUT',
        headers: {
          ...this.cfg.accessHeaders,
          authorization: `Bearer ${token}`,
          'content-type': spec.input.contentType,
        },
        body,
        redirect: 'error',
        signal: AbortSignal.timeout(30_000),
      }
    );
    if (!res.ok) throw new Error(`storing the input failed (HTTP ${res.status})`);
  }

  /** A private run's INPUT goes to the runner's bucket, never to the API. Failures say nothing of the bucket. */
  private async putPrivateInput(
    spec: JobSpec,
    key: string,
    store: string | undefined
  ): Promise<void> {
    const input = spec.input;
    if (!input) return;
    const client = this.deps.bucketClient;
    const failed = new Error('the input could not be stored');
    if (!client || !store || !SEGMENT_ID.test(store)) throw failed;
    const body =
      input.encoding === 'base64'
        ? Buffer.from(input.value, 'base64')
        : Buffer.from(input.value, 'utf8');
    if (body.length > MAX_INPUT_BYTES) throw new Error('the input is too large');
    try {
      await client.put(
        `${this.id.workspaceId}/key-value-stores/${store}/records/${key}`,
        body,
        input.contentType
      );
    } catch (e) {
      if (
        e instanceof BucketError &&
        (e.code === 'access_denied' || e.code === 'no_such_bucket' || e.code === 'redirect')
      )
        void this.retestBucket();
      throw failed;
    }
  }

  // ── metamorph and reboot ──

  /** `m` is a raw `metamorph` frame: another Actor in the same slot, on the same volumes and lease. */
  onMetamorph(m: Record<string, unknown>): void {
    const run = this.transformTarget(m, 'metamorph');
    if (!run) return;
    const n = m.n as number;
    const parsed = parseServerMessage(m);
    const sealed =
      parsed.ok && parsed.message.type === 'metamorph' ? (parsed.message.jobSpec ?? null) : null;
    this.transform(run, 'metamorph', n, () => this.doMetamorph(run, n, sealed));
  }

  /** `m` is a raw `reboot` frame: stop the run's container and start it again. */
  onReboot(m: Record<string, unknown>): void {
    const run = this.transformTarget(m, 'reboot');
    if (!run) return;
    this.transform(run, 'reboot', m.n as number, () => this.doReboot(run));
  }

  /** The run a metamorph or reboot frame is about, if it is one this runner still carries. */
  private transformTarget(m: Record<string, unknown>, kind: string): Run | null {
    const { runId, epoch, n } = m;
    if (typeof runId !== 'string' || typeof epoch !== 'number') return null;
    const run = this.runs.get(runId);
    if (!run || run.epoch !== epoch || !Number.isSafeInteger(n) || (n as number) < 1) {
      this.log(
        `ignored a ${kind} request for run ${runId}: not a run of this runner at that epoch`
      );
      return null;
    }
    if (!run.active || run.revoked || run.terminal || run.finishing) {
      this.log(`ignored a ${kind} request for run ${runId}: the run is over`);
      return null;
    }
    return run;
  }

  private answer(run: Run, kind: 'metamorph' | 'reboot', n: number): void {
    this.send({
      type: kind === 'metamorph' ? 'runner.metamorphed' : 'runner.rebooted',
      runId: run.runId,
      epoch: run.epoch,
      n,
    });
  }

  /**
   * Runs one request. A number at or below the last applied is only answered again (the control plane sends a request
   * again after a reconnect, and an answer may have been lost). `work` says how it ended: `done` (answer it), `stopped`
   * (an abort or timeout began while it ran: a container is left for `supervise` to end, nothing to answer) or `ended`
   * (the work finished the run itself) or `skipped` (the container had already ended by itself: nothing was done and
   * `supervise` reports how it really ended).
   */
  private transform(
    run: Run,
    kind: 'metamorph' | 'reboot',
    n: number,
    work: () => Promise<'done' | 'stopped' | 'ended' | 'skipped'>
  ): void {
    if (n <= run.applied[kind]) return this.answer(run, kind, n);
    if (run.transition || run.deferred || run.stopReason || run.finishing) {
      this.log(`run ${run.runId}: ignored a ${kind} request (${n}): the run is busy or stopping`);
      return;
    }
    const go = () => {
      const p = (async () => {
        try {
          const how = await work();
          if (how === 'ended' || how === 'skipped') return;
          run.supGen += 1;
          if (how === 'done') {
            run.applied[kind] = n;
            this.answer(run, kind, n);
          }
        } catch (e) {
          this.log(
            `run ${run.runId}: ${kind} failed: ${e instanceof Error ? e.message : String(e)}`
          );
          await this.finishFailed(run, `the ${kind} could not be carried out`);
        }
      })();
      run.transition = p;
      void p.then(() => {
        if (run.transition === p) run.transition = null;
      });
    };
    // the container does not exist yet (`begin` is still preparing it): carry the request out once it runs
    if (run.starting || !run.containerId || !run.watching) run.deferred = go;
    else go();
  }

  /**
   * Checked after every wait of a transition: a revoked lease, or an abort or timeout, that came in meanwhile. Whatever
   * exists is removed; a revoked run is forgotten without a word, a stopped one reports how it ended.
   */
  private async transformGone(run: Run): Promise<boolean> {
    // the run ended, or was let go of, while this ran: whatever it made since goes, and nothing more is reported
    if (run.terminal || !run.active || this.runs.get(run.runId) !== run) {
      await this.cleanup(run);
      return true;
    }
    if (run.revoked) {
      await this.cleanup(run);
      this.forget(run);
      return true;
    }
    if (run.stopReason) {
      await this.cleanup(run);
      if (run.stopReason === 'timeout') this.finish(run, 'TIMED_OUT', 'the run timed out');
      else this.finish(run, 'ABORTED');
      return true;
    }
    return false;
  }

  private async stopOrKill(containerId: string): Promise<void> {
    try {
      await this.docker.stopContainer(containerId, STOP_GRACE_SECS);
    } catch {
      await this.docker.killContainer(containerId).catch(() => {});
    }
  }

  /**
   * `ended` when the container has already ended by itself (not stopped by us): a transform must not revive it.
   * `unknown` when Docker could not say, even on a second try: the transform is then refused, never treated as running.
   */
  private async endedByItself(run: Run, cid: string): Promise<ContainerInfo | 'ended' | 'unknown'> {
    let info = await this.docker.inspectContainer(cid).catch(() => null);
    if (!info) info = await this.docker.inspectContainer(cid).catch(() => null);
    if (!info) return 'unknown';
    if (info.started && !info.running && !run.stopReason) return 'ended';
    return info;
  }

  private async doReboot(run: Run): Promise<'done' | 'stopped' | 'ended' | 'skipped'> {
    const cid = run.containerId as string;
    const before = await this.endedByItself(run, cid);
    if (before === 'ended') return 'skipped';
    if (before === 'unknown') {
      this.log(`run ${run.runId}: reboot not carried out: the container's state is unknown`);
      return 'skipped';
    }
    if (await this.transformGone(run)) return 'ended';
    await this.stopOrKill(cid);
    if (await this.transformGone(run)) return 'ended';
    try {
      // the same container: its volumes, env, labels and name are kept
      run.followSince = Math.floor((this.deps.now ?? Date.now)() / 1000);
      await this.docker.startContainer(cid);
      if (run.proxy && run.onNetwork && !run.revoked) await this.proxies.pin(run.proxy, cid);
      // Docker may give the restarted container another address: serve that one
      if (run.shim && !run.revoked) await this.shims.pin(run.shim, cid);
    } catch (e) {
      if (await this.transformGone(run)) return 'ended';
      await this.finishFailed(
        run,
        `could not restart the container: ${e instanceof Error ? e.message : String(e)}`.slice(
          0,
          500
        )
      );
      return 'ended';
    }
    if (this.dead(run) || run.revoked) {
      await this.transformGone(run);
      return 'ended';
    }
    if (run.stopReason) {
      await this.docker.killContainer(cid).catch(() => {});
      return 'stopped';
    }
    return 'done';
  }

  private dead(run: Run): boolean {
    return run.terminal || !run.active || this.runs.get(run.runId) !== run;
  }

  private async doMetamorph(
    run: Run,
    n: number,
    sealed: SealedJobSpec | null
  ): Promise<'done' | 'stopped' | 'ended' | 'skipped'> {
    const { runId, epoch } = run;
    const refuse = async (reason: string): Promise<'ended'> => {
      this.log(`run ${runId}: metamorph ${n} refused: ${reason}`);
      // the old container goes now, with the rest of the run: a bad request never stopped it before it was judged
      await this.finishFailed(run, `the metamorph was refused: ${reason}`.slice(0, 200));
      return 'ended';
    };
    // 1. open and check, before anything is touched. The same checks as an offer.
    if (!sealed) return refuse('bad_request');
    // a run found again without its memory label cannot say what the new container may use
    if (!(run.memoryMb > 0)) return refuse('spec_memory_unknown');
    const key = this.cfg.jobSpecSigningKey ?? this.id.jobSpecSigningKey;
    if (!key) return refuse('no_signing_key');
    let spec: JobSpec;
    try {
      spec = openJobSpec(sealed, {
        encryptionKey: this.id.encryptionKey,
        signingPublicKey: key,
        runId,
        epoch,
        metamorph: n,
      });
    } catch (e) {
      return refuse(e instanceof JobSpecError ? e.reason : 'cannot_open');
    }
    const bad = validateJobSpec(
      spec,
      { workspaceId: this.id.workspaceId, runnerId: this.id.runnerId, runId, epoch },
      (this.deps.now ?? Date.now)()
    );
    if (bad) return refuse(bad);
    // the storage mode is fixed for the epoch (the bucket gating was decided at the offer), and a private run is only
    // safe while its shim holds the interceptor that keeps its pushes off the API
    if ((parseStorageMode(spec.storageMode) ?? 'host') !== run.storage)
      return refuse('spec_storage_changed');
    if (run.storage === 'private' && !run.shim) return refuse('spec_storage_changed');
    // a private run's records live under its store id: another one would read and write somewhere else
    if (
      run.storage === 'private' &&
      (spec.env.APIFY_DEFAULT_KEY_VALUE_STORE_ID !== run.kvStoreId ||
        (spec.env.ACTOR_DEFAULT_KEY_VALUE_STORE_ID !== undefined &&
          spec.env.ACTOR_DEFAULT_KEY_VALUE_STORE_ID !== run.kvStoreId))
    )
      return refuse('spec_storage_changed');
    // and so is its dataset: the same rule as for the store id (the id the run was given at its start)
    if (run.storage === 'private') {
      const ownDataset =
        run.segments?.datasetId || run.segmentDataset || spec.env.APIFY_DEFAULT_DATASET_ID;
      const otherDataset = spec.env.ACTOR_DEFAULT_DATASET_ID;
      if (otherDataset !== undefined && otherDataset !== ownDataset)
        return refuse('spec_storage_changed');
    }
    const repo = pinnedRepository(spec.container.image);
    if (!repo) return refuse('image_not_pinned');
    const check = checkJobSpec(spec.container, [repo], {
      volumePrefix: volumePrefix(runId, epoch),
    });
    if (!check.ok || !check.vetted) return refuse(`refused ${check.refusals.join(',')}`);
    const vetted = check.vetted;
    if (spec.proxy !== undefined) {
      const pc = checkJobSpecProxy(spec.proxy, {
        apifyUpstream: this.cfg.apifyProxyUpstream ?? null,
      });
      if (!pc.ok || !pc.vetted) return refuse(`spec_proxy ${pc.refusals.join(',')}`);
    }
    // the run's gateway stays as it is: a spec that wants another one (or none, or one where there was none) is refused
    // before anything is stopped. A container with no network cannot use a gateway, so it is left out of the match.
    const noNet = vetted.networkMode === 'none';
    if (!noNet && (spec.proxy?.mode ?? null) !== (run.proxy?.mode ?? null))
      return refuse('spec_proxy_changed');
    // the run's shim stays as it is too: a run that has none cannot get one now (its network and listener are made
    // before the container). Going to a container with no network is allowed: it gets no shim, as with the proxy.
    if (!noNet && !run.shim && this.cfg.apiShim && spec.env.APIFY_TOKEN)
      return refuse('spec_shim_changed');
    // the run's dataset mode is fixed for the epoch: another token or default dataset would put its pushes elsewhere
    if (
      !noNet &&
      // a run blocked at restore (the label without a matching record) has no mode to compare with: it stays as it is
      ((run.segmentFiles && !run.segments) ||
        (run.segments &&
          (spec.env.APIFY_TOKEN !== run.segments.token ||
            spec.env.APIFY_DEFAULT_DATASET_ID !== run.segments.datasetId)))
    )
      return refuse('spec_segments_changed');
    if (
      !isAllowed(spec.image.ref, this.cfg.allowedImages) ||
      !isAllowed(repo, this.cfg.allowedImages)
    )
      return refuse('image_not_allowed');
    if (
      spec.image.source === 'registry' &&
      (!hasRegistryHost(spec.image.ref) || !hasRegistryHost(repo))
    )
      return refuse('image_not_allowed');
    const mounts = vetted.mounts ?? [];
    const names = mounts.flatMap((m) => (m.type === 'volume' && m.source ? [m.source] : []));
    const fresh = [...new Set(names)].filter((v) => !run.volumes.includes(v));
    // 2. the image, still with the old container running
    let image = spec.image.digest;
    try {
      if (spec.image.source === 'local') {
        const have = await this.docker.inspectImage(image);
        if (!have || have.id !== image) return refuse('image_not_present');
        if (
          !have.repoTags.some((t) => {
            const r = tagRepository(t);
            return r === repo && isAllowed(r, this.cfg.allowedImages);
          })
        )
          return refuse('image_not_allowed');
      } else {
        await this.docker.pullImage(vetted.image);
        if (await this.transformGone(run)) return 'ended';
        const got = await this.docker.inspectImage(vetted.image);
        if (!got || !got.repoDigests.some((d) => d.endsWith(`@${spec.image.digest}`)))
          return refuse('the pulled image does not match the digest in the spec');
        image = vetted.image;
      }
    } catch (e) {
      if (await this.transformGone(run)) return 'ended';
      await this.finishFailed(
        run,
        `could not prepare the metamorph: ${e instanceof Error ? e.message : String(e)}`.slice(
          0,
          500
        )
      );
      return 'ended';
    }
    if (await this.transformGone(run)) return 'ended';
    // 3. from here the old container goes. A volume the run does not have yet must not exist: judged before the stop.
    const old = run.containerId as string;
    for (const v of fresh)
      if (await this.docker.volumeExists(v).catch(() => true)) return refuse('volume_exists');
    if (await this.transformGone(run)) return 'ended';
    const state = await this.endedByItself(run, old);
    if (state === 'ended') return 'skipped';
    if (state === 'unknown') {
      this.log(`run ${runId}: metamorph ${n} not carried out: the container's state is unknown`);
      return 'skipped';
    }
    try {
      await this.stopOrKill(old);
      // the old container goes at once: a crash after this can no longer leave a stopped one for `recover` to report
      // as finished while the metamorph was half done
      await this.docker.removeContainer(old).catch((e: unknown) => {
        this.log(`run ${runId}: could not remove the container: ${String(e)}`);
      });
      run.containerId = null;
      if (await this.transformGone(run)) return 'ended';
      for (const v of fresh) {
        run.volumes.push(v);
        await this.docker.createVolume(v, this.labels(run));
      }
      const inputKey = `INPUT-METAMORPH-${n}`;
      if (spec.input) await this.putInput(run, spec, inputKey);
      if (await this.transformGone(run)) return 'ended';
      if (spec.input) run.inputKey = inputKey;
      const px = noNet ? null : run.proxy;
      const sh = noNet ? null : run.shim;
      run.onNetwork = false;
      const env: Record<string, string> = {
        ...spec.env,
        // the run's own memory and deadline, whatever the spec says
        ACTOR_MEMORY_MBYTES: String(run.memoryMb),
        APIFY_MEMORY_MBYTES: String(run.memoryMb),
        // a spec with no input keeps the record the container was given before
        ...(run.inputKey !== 'INPUT'
          ? { APIFY_INPUT_KEY: run.inputKey, ACTOR_INPUT_KEY: run.inputKey }
          : {}),
        // the runner's own APIFY_PROXY_* win over the spec's
        ...(px ? px.env : {}),
        // and the shim's: the same address as before, whatever the spec's APIFY_API_BASE_URL says
        ...(sh ? sh.env : {}),
      };
      if (run.deadline) {
        env.ACTOR_TIMEOUT_AT = new Date(run.deadline).toISOString();
        env.APIFY_TIMEOUT_AT = env.ACTOR_TIMEOUT_AT;
      } else {
        delete env.ACTOR_TIMEOUT_AT;
        delete env.APIFY_TIMEOUT_AT;
      }
      const req: ContainerRequest = {
        name: `ccrun-${runId}-${epoch}`,
        image,
        env,
        labels: {
          ...this.labels(run),
          [LABEL_METAMORPH]: String(n),
          ...(run.deadline ? { [LABEL_DEADLINE]: String(run.deadline) } : {}),
          ...(px ? { [LABEL_PROXY]: px.mode } : {}),
          ...(sh ? { [LABEL_SHIM]: '1' } : {}),
          ...this.segmentLabels(run),
          ...(run.inputKey !== 'INPUT' ? { [LABEL_INPUT_KEY]: run.inputKey } : {}),
        },
        // the run's memory is kept (it is what the slot was reserved for), and so is its timeout
        memoryMb: run.memoryMb,
        cpus: Math.max(0.05, (this.cfg.cpus * run.memoryMb) / this.cfg.memoryMb),
        pidsLimit: this.cfg.pidsLimit,
        networkMode: vetted.networkMode,
        pidMode: vetted.pidMode,
        ipcMode: vetted.ipcMode,
        mounts,
        securityOpt: vetted.securityOpt ?? ['no-new-privileges'],
      };
      run.containerId = await this.docker.createContainer(req);
      if (await this.transformGone(run)) return 'ended';
      if (px) {
        await this.proxies.attach(px, run.containerId);
        run.onNetwork = true;
        if (await this.transformGone(run)) return 'ended';
      }
      if (sh) {
        await this.shims.attach(sh, run.containerId, px?.networkId === sh.networkId);
        if (await this.transformGone(run)) return 'ended';
      }
      await this.docker.startContainer(run.containerId);
      if (px && !run.revoked) await this.proxies.pin(px, run.containerId);
      if (sh && !run.revoked) await this.shims.pin(sh, run.containerId);
    } catch (e) {
      if (await this.transformGone(run)) return 'ended';
      await this.finishFailed(
        run,
        `could not start the metamorph: ${e instanceof Error ? e.message : String(e)}`.slice(0, 500)
      );
      return 'ended';
    }
    if (this.dead(run) || run.revoked) {
      await this.transformGone(run);
      return 'ended';
    }
    if (run.stopReason && run.containerId) {
      await this.docker.killContainer(run.containerId).catch(() => {});
      return 'stopped';
    }
    return 'done';
  }

  private labels(run: Run): Record<string, string> {
    return {
      [LABEL_RUNNER]: this.id.runnerId,
      [LABEL_RUN]: run.runId,
      [LABEL_EPOCH]: String(run.epoch),
      [LABEL_MEMORY]: String(run.memoryMb),
    };
  }

  /** What finds a run's volumes and network again: runner, run and epoch. */
  private runLabels(run: { runId: string; epoch: number }): Record<string, string> {
    return {
      [LABEL_RUNNER]: this.id.runnerId,
      [LABEL_RUN]: run.runId,
      [LABEL_EPOCH]: String(run.epoch),
    };
  }

  /** Remove the container and every volume of the run (once, however many callers ask). */
  private cleanup(run: Run): Promise<void> {
    // not memoised: `begin` may create something after an earlier cleanup ran; a repeat is cheap and idempotent
    // the link never rejects: one failed cleanup must neither poison the next nor leave a run that is never forgotten
    const next = (run.cleaning ?? Promise.resolve()).then(() =>
      this.doCleanup(run).catch((e: unknown) => {
        this.log(`run ${run.runId}: cleanup failed: ${String(e)}`);
      })
    );
    run.cleaning = next;
    return next;
  }

  /** A container of another epoch of a run that is already taken back: remove it, with its volumes. */
  private async removeStray(id: string, runId: string, epoch: number): Promise<void> {
    this.log(`run ${runId}: removing a container of epoch ${epoch}`);
    await this.docker.removeContainer(id).catch(() => {});
    const found = await this.docker
      .listVolumes({
        [LABEL_RUNNER]: this.id.runnerId,
        [LABEL_RUN]: runId,
        [LABEL_EPOCH]: String(epoch),
      })
      .catch(() => [] as string[]);
    for (const v of found) await this.docker.removeVolume(v).catch(() => {});
    if (await this.proxies.release(null, this.runLabels({ runId, epoch }))) this.noNetworkUntil = 0;
  }

  private async doCleanup(run: Run): Promise<void> {
    if (run.timeout) clearTimeout(run.timeout);
    if (run.keepTimer) clearTimeout(run.keepTimer);
    if (run.containerId)
      await this.docker.removeContainer(run.containerId).catch((e: unknown) => {
        this.log(`run ${run.runId}: could not remove the container: ${String(e)}`);
      });
    // a create that timed out here may still have succeeded on the daemon: remove any container carrying this lease's labels
    const strays = await this.docker
      .listContainers({
        [LABEL_RUNNER]: this.id.runnerId,
        [LABEL_RUN]: run.runId,
        [LABEL_EPOCH]: String(run.epoch),
      })
      .catch(() => []);
    for (const c of strays)
      if (c.id !== run.containerId) await this.docker.removeContainer(c.id).catch(() => {});
    // the volumes this process made, and any a run before a restart made (found by their labels)
    const found = await this.docker
      .listVolumes({
        [LABEL_RUNNER]: this.id.runnerId,
        [LABEL_RUN]: run.runId,
        [LABEL_EPOCH]: String(run.epoch),
      })
      .catch(() => [] as string[]);
    for (const v of new Set([...run.volumes.splice(0), ...found]))
      await this.docker.removeVolume(v).catch((e: unknown) => {
        this.log(`run ${run.runId}: could not remove volume ${v}: ${String(e)}`);
      });
    // the gateway goes with the container, then the network (found by its labels too: a create may have timed out)
    const px = run.proxy;
    run.proxy = null;
    const sh = run.shim;
    run.shim = null;
    if (sh) await sh.shim.close().catch(() => {});
    if (await this.proxies.release(px, this.runLabels(run))) this.noNetworkUntil = 0;
  }

  // ── reporting ──

  private decline(runId: string, epoch: number, reason: string): void {
    this.send({ type: 'decline', runId, epoch, reason });
  }

  /** Tells the host how the image was obtained, if it listed `pull_report`. Never throws, never blocks the run. */
  private reportPull(
    runId: string,
    epoch: number,
    ref: string,
    digest: string | null,
    outcome: PullOutcome,
    detail?: string
  ): void {
    // best effort: a congested link drops the report (never queued), and a run reports once
    if (this.link.congested()) return;
    const key = `${runId}:${epoch}`;
    if (this.reported.has(key)) return;
    try {
      // a ref or registry over the protocol's caps is skipped, never cut (a cut ref is a different image)
      const registry = registryHostOf(ref);
      if (ref.length > MAX_REPORT_REF_LENGTH || registry.length > MAX_REPORT_REGISTRY_LENGTH)
        return;
      const frame = {
        type: 'pull_report',
        runId,
        epoch,
        ref,
        digest: digest !== null && /^sha256:[0-9a-f]{64}$/.test(digest) ? digest : null,
        registry,
        outcome,
        ...(detail ? { detail } : {}),
        at: (this.deps.now ?? Date.now)(),
      };
      // what the host would refuse is not sent
      if (!validatePullReport(frame).ok) return;
      const sent = this.sendOptional('pull_report', frame);
      // a dropped report (before welcome, while disconnected) leaves the run its one report
      if (sent === false) return;
      this.reported.add(key);
      for (const old of this.reported) {
        if (this.reported.size <= 1000) break;
        this.reported.delete(old);
      }
    } catch (e) {
      this.log(`run ${runId}: could not send a pull report: ${String(e)}`);
    }
  }

  /**
   * Labels that carry the run's segment mode over to its next container (metamorph, reboot) and a restarted runner.
   * Always both, so a label an image bakes in is overridden: a forward-mode run says `0`.
   */
  private segmentLabels(run: Run): Record<string, string> {
    return {
      [LABEL_SEGMENTS]: run.segmentFiles ? '1' : '0',
      [LABEL_DATASET]: run.segments?.datasetId ?? run.segmentDataset,
      [LABEL_STORAGE]: run.storage,
    };
  }

  /** A bucket that refuses writes may have changed: test it again, so offers follow the truth. At most once a minute. */
  private retestBucket(): void {
    const now = (this.deps.now ?? Date.now)();
    if (this.retesting || now - this.retestAt < RETEST_MIN_INTERVAL_MS) return;
    try {
      const p = this.deps.bucket?.retest?.();
      if (!p) return;
      this.retestAt = now;
      const done = (): void => {
        this.retesting = null;
      };
      this.retesting = p.then(done, done);
    } catch {
      // the test of the bucket is not the write path's business
    }
  }

  private makeSegments(run: Run, datasetId: string, token: string): ShimInterceptor {
    const t = this.deps.segmentTesting;
    // the write target is fixed here, from the run's recorded storage mode, and never changes for the run: a linked
    // or private run writes to the runner's own bucket (never the grant URL), a host run to the grant URL
    const client = this.deps.bucketClient;
    if (run.storage !== 'host' && !client) {
      this.log(`run ${run.runId}: no bucket to write to; its dataset pushes are refused`);
      return this.blocker(run, datasetId, token);
    }
    const bucket =
      run.storage !== 'host' && client
        ? {
            put: (
              key: string,
              body: Buffer,
              contentType: string,
              opts?: { signal?: AbortSignal; timeoutMs?: number }
            ) => client.put(key, body, contentType, opts),
            onPermanent: () => this.retestBucket(),
          }
        : undefined;
    const previews =
      run.storage === 'private' && this.cfg.privatePreview ? new PreviewCollector() : null;
    const uploader = new SegmentUploader({
      runId: run.runId,
      epoch: run.epoch,
      datasetId,
      workspaceId: this.id.workspaceId,
      store: new SeqStore(this.cfg.dataDir, run.runId, run.epoch),
      send: (f) => {
        if (!this.link.connected()) return false;
        this.send(f);
        return true;
      },
      canSend: () => this.link.connected() && (this.link.canSend?.('segment_upload') ?? false),
      put: (req) =>
        putSegment(req, { ...(t?.allowLoopbackHttp ? { allowLoopbackHttp: true } : {}) }),
      now: () => (this.deps.now ?? Date.now)(),
      sleep: defaultSleep,
      ...(bucket ? { bucket } : {}),
      ...(t?.allowLoopbackHttp ? { allowLoopbackHttp: true } : {}),
      ...(t?.answerTimeoutMs ? { answerTimeoutMs: t.answerTimeoutMs } : {}),
      ...(t?.putTimeoutMs ? { putTimeoutMs: t.putTimeoutMs } : {}),
    });
    // the interceptor sees the uploader through this wrapper, which remembers whether the last push was stored
    const tracked = {
      upload: async (segment: Parameters<SegmentUploader['upload']>[0]): Promise<UploadOutcome> => {
        const out = await uploader.upload(segment);
        if (out.ok) seg.failed = null;
        else if (!('leaseLost' in out) && out.code !== 'closed') {
          seg.failed = out.code;
          if (out.code === 'storage_limit') seg.sticky = out.code;
        }
        return out;
      },
    };
    const push = new DatasetPushInterceptor({
      datasetId,
      runId: run.runId,
      token,
      runHeld: this.heldFor(run),
      ...(run.storage === 'private' ? { blockOthers: true } : {}),
      uploader: tracked,
      canSend: () => this.link.connected() && (this.link.canSend?.('segment_upload') ?? false),
      onLeaseLost: () => {
        this.log(`run ${run.runId}: the host no longer holds this lease; stopping the run`);
        this.onRevoked(run.runId, run.epoch);
      },
      onFault: (code) => this.log(`run ${run.runId}: dataset upload failed (${code})`),
      ...(previews ? { onStored: (items: object[]) => previews.add(items) } : {}),
    });
    const seg: SegmentMode = {
      datasetId,
      token,
      uploader,
      push,
      previews,
      failed: null,
      closed: false,
      sticky: null,
    };
    run.segments = seg;
    run.segmentFiles = true;
    run.segmentDataset = datasetId;
    return push;
  }

  /**
   * The storage mode of a recovered run, from the runner's own record of the epoch and the container's label (an
   * image can bake a label in). Everything uncertain fails closed: a private record, a private label or a record that
   * cannot be read is private (blocked where the bucket or the run's ids cannot serve it); linked needs both the
   * record and the label; a baked label alone never yields linked, and no record with no private label is host.
   */
  private async restoredStorage(
    runId: string,
    epoch: number,
    label: string | undefined
  ): Promise<StorageMode> {
    const lab = parseStorageMode(label);
    // an id that is no file name has no record to read
    const rec = SEGMENT_ID.test(runId)
      ? await new StorageModeStore(this.cfg.dataDir, runId, epoch).read().catch(() => 'unreadable')
      : 'missing';
    const mode = rec === 'missing' || rec === 'unreadable' ? rec : parseStorageMode(rec);
    if (mode === 'private' || lab === 'private' || mode === 'unreadable' || mode === null)
      return 'private';
    if (mode === 'linked' && lab === 'linked') return 'linked';
    return 'host';
  }

  /** The decision for a new epoch: see the README, "Dataset segments". It is recorded beside the seq file. */
  private async segmentsFor(
    run: Run,
    spec: JobSpec,
    token: string | undefined
  ): Promise<ShimInterceptor[]> {
    const dataset = spec.env.APIFY_DEFAULT_DATASET_ID;
    // a private run never falls back to the API: every dataset push of it answers 503 instead
    const priv = run.storage === 'private';
    const fallback = (why: string): ShimInterceptor[] => {
      if (!priv) return [];
      this.log(`run ${run.runId}: ${why}; its dataset pushes are refused (private storage)`);
      return [this.blocker(run, dataset ?? '', token ?? '')];
    };
    if (
      !token ||
      !this.cfg.apiShim ||
      !this.link.canSend?.('segment_upload') ||
      !dataset ||
      !SEGMENT_ID.test(dataset) ||
      !SEGMENT_ID.test(run.runId)
    )
      return fallback('the dataset cannot be stored as segments now');
    if (run.storage !== 'host' && !this.deps.bucketClient)
      return fallback('there is no bucket to write the dataset to');
    try {
      await new ModeStore(this.cfg.dataDir, run.runId, run.epoch).write(dataset);
    } catch {
      if (priv) return fallback('could not record the dataset mode');
      this.log(`run ${run.runId}: could not record the dataset mode; its pushes go to the API`);
      return [];
    }
    return [this.makeSegments(run, dataset, token)];
  }

  /** An interceptor that answers every dataset push of the run 503 (and, for a private run, every other one too). */
  private blocker(run: Run, dataset: string, token: string): ShimInterceptor {
    return new DatasetPushInterceptor({
      datasetId: run.storage !== 'private' || SEGMENT_ID.test(dataset) ? dataset : 'none',
      runId: run.runId,
      token,
      blockAll: true,
      ...(run.storage === 'private' ? { blockOthers: true } : {}),
      uploader: { upload: () => Promise.resolve({ ok: false, code: 'closed' }) },
      canSend: () => false,
    });
  }

  /**
   * A restarted runner brings back what the container's labels say, not what the host lists now, and only when the
   * mode record it wrote agrees. A label with no matching record is never forwarded for a private run: its pushes answer 503. A linked run takes the best-effort API path.
   */
  private async restoredSegments(run: Run, c: ContainerInfo): Promise<ShimInterceptor[]> {
    const dataset = c.labels[LABEL_DATASET];
    if (run.storage === 'linked' && !this.deps.bucketClient) {
      // the same best effort as a new linked run: with no bucket its pushes take the API path
      this.log(`run ${run.runId}: no bucket to write to; its dataset pushes go to the API`);
      return [];
    }
    if (c.labels[LABEL_SEGMENTS] !== '1') {
      // a private run was never forwarded: without segment mode its pushes were blocked, and still are
      return run.storage === 'private'
        ? [
            this.blocker(
              run,
              c.env?.APIFY_DEFAULT_DATASET_ID || dataset || '',
              c.env?.APIFY_TOKEN ?? ''
            ),
          ]
        : [];
    }
    const token = c.env?.APIFY_TOKEN;
    if (token && SEGMENT_ID.test(run.runId)) {
      const mode = await new ModeStore(this.cfg.dataDir, run.runId, run.epoch).read();
      if (
        mode.kind === 'found' &&
        dataset &&
        SEGMENT_ID.test(dataset) &&
        mode.datasetId === dataset
      )
        return [this.makeSegments(run, dataset, token)];
    }
    this.log(
      `run ${run.runId}: the container says its dataset goes to the host, but the runner has no matching record; its dataset pushes are refused`
    );
    // a host-storage run keeps the dataset its label names; a private one is blocked on the id the Actor was given
    const own =
      run.storage === 'private'
        ? c.env?.APIFY_DEFAULT_DATASET_ID || dataset
        : dataset || c.env?.APIFY_DEFAULT_DATASET_ID;
    if (!own && run.storage !== 'private') return [];
    return [this.blocker(run, own ?? '', token ?? '')];
  }

  /** Declines a run that already reserved a slot, before the accept. */
  private refuse(run: Run, reason: string): void {
    this.log(`declined run ${run.runId}: ${reason}`);
    this.decline(run.runId, run.epoch, reason);
    this.forget(run);
  }

  private report(run: Run, status: Status, message?: string): void {
    run.seq += 1;
    run.last = { status, ...(message ? { message } : {}) };
    this.resend(run);
  }

  private resend(run: Run): void {
    if (!run.last) return;
    this.send({
      type: 'run_status',
      runId: run.runId,
      epoch: run.epoch,
      seq: run.seq,
      status: run.last.status,
      ...(run.last.message ? { statusMessage: run.last.message.slice(0, 1000) } : {}),
    });
  }

  /**
   * Ends the run with `status`. A run in segment mode first waits for its dataset pushes to be on the host (the host
   * takes a report only before the terminal status), and a push that could not be stored fails a `SUCCEEDED`.
   */
  private finish(run: Run, status: Status, message?: string): void {
    if (this.disposed) return;
    if (run.revoked) return this.forget(run);
    const seg = run.segments;
    if (run.finalizing) return;
    if (!seg || seg.closed) return this.finishNow(run, status, message);
    run.finalizing = true;
    void this.drainSegments(run, seg).then((drained) => {
      run.finalizing = false;
      if (this.disposed) return;
      if (run.revoked) return this.forget(run);
      // private runs only: the preview of what was stored goes before the terminal status, whether or not the drain was
      // clean, and never changes the outcome
      if (!this.previewDue(run, seg)) return this.settleDrain(run, status, message, drained);
      run.finalizing = true;
      return void this.sendPreview(run, seg).then(() => {
        run.finalizing = false;
        if (this.disposed) return;
        if (run.revoked) return this.forget(run);
        this.settleDrain(run, status, message, drained);
      });
    });
  }

  private settleDrain(
    run: Run,
    status: Status,
    message: string | undefined,
    drained: string | null
  ): void {
    if (drained === null) return this.finishNow(run, status, message);
    const why = `dataset items could not be stored (${drained.replace(/[^a-z0-9_]/g, '').slice(0, 40) || 'refused'})`;
    if (status === 'SUCCEEDED') return this.finishNow(run, 'FAILED', why);
    this.finishNow(
      run,
      status,
      status === 'FAILED' ? message : message ? `${message}; ${why}` : why
    );
  }

  /**
   * A private run's dataset preview: one PUT to the enrolled API (never an address from a spec), after the last
   * segment is reported and before the terminal status. Best effort: nothing here fails the run.
   */
  private previewDue(run: Run, seg: SegmentMode): boolean {
    return (
      run.storage === 'private' &&
      this.cfg.privatePreview &&
      (seg.previews?.items().length ?? 0) > 0 &&
      this.link.connected() &&
      (this.link.canSend?.('dataset_preview') ?? false)
    );
  }

  private async sendPreview(run: Run, seg: SegmentMode): Promise<void> {
    if (!this.previewDue(run, seg)) return;
    const items = seg.previews?.items() ?? [];
    await uploadPreview({
      apiUrl: this.cfg.apiUrl,
      datasetId: seg.datasetId,
      token: seg.token,
      accessHeaders: this.cfg.accessHeaders,
      items,
      fetch: this.deps.fetch ?? fetch,
      log: (m) => this.log(`run ${run.runId}: ${m}`),
    }).catch(() => false);
  }

  private async drainSegments(run: Run, seg: SegmentMode): Promise<string | null> {
    let timer: NodeJS.Timeout | undefined;
    const timedOut = new Promise<'timeout'>((r) => {
      timer = setTimeout(() => r('timeout'), this.timing.uploadDrainMs);
      timer.unref?.();
    });
    const r = await Promise.race([seg.push.idle().then(() => 'idle' as const), timedOut]);
    clearTimeout(timer);
    // idle: nothing in flight or queued; the container has exited, so nothing new arrives. Either way no more uploads.
    this.closeSegments(run);
    if (r === 'timeout') return 'upload_timeout';
    return seg.sticky ?? seg.failed;
  }

  /** Stops the run's pushes and uploads (idempotent); a request that comes later gets a 503. */
  private closeSegments(run: Run): void {
    const seg = run.segments;
    if (!seg || seg.closed) return;
    seg.closed = true;
    seg.push.close();
    seg.uploader.close();
  }

  private finishNow(run: Run, status: Status, message?: string): void {
    if (this.disposed) return;
    if (run.revoked) return this.forget(run);
    run.starting = false;
    run.active = false;
    run.terminal = TERMINAL.has(status);
    // the container is kept for the final ack, its gateway and shim are not: nothing may use them any more
    if (run.proxy) void run.proxy.gateway.close().catch(() => {});
    if (run.shim) void run.shim.shim.close().catch(() => {});
    this.report(run, status, message);
    if (run.terminal && !run.keepTimer) {
      // the container waits for the final ack, but not for ever: a status the API never answers must not pin disk
      run.keepTimer = setTimeout(() => {
        this.log(
          `run ${run.runId}: no acknowledgement of the final status; removing what was kept`
        );
        void this.cleanup(run).then(() => this.forget(run));
      }, this.timing.keepMs);
      run.keepTimer.unref?.();
    }
    this.notifyIdle();
  }

  private async finishFailed(run: Run, message: string): Promise<void> {
    if (!run.active || run.terminal) return;
    await this.flushLogs(run, true);
    await this.cleanup(run);
    this.finish(run, 'FAILED', message);
  }

  private async removeSegmentFiles(run: Run): Promise<void> {
    // a run id that is no file name never had files
    if (!SEGMENT_ID.test(run.runId)) return;
    // a live uploader removes the seq file through its own store, which waits for a write-ahead still in flight; a
    // fresh store knows nothing of that write and could not
    if (run.segments) await run.segments.uploader.forget().catch(() => {});
    else await new SeqStore(this.cfg.dataDir, run.runId, run.epoch).remove().catch(() => {});
    await new ModeStore(this.cfg.dataDir, run.runId, run.epoch).remove().catch(() => {});
    await new StorageModeStore(this.cfg.dataDir, run.runId, run.epoch).remove().catch(() => {});
  }

  private forget(run: Run): void {
    // a safety net: every path that ends a run has closed it by now (cleanup, finish)
    if (run.proxy) void run.proxy.gateway.close().catch(() => {});
    if (run.shim) void run.shim.shim.close().catch(() => {});
    this.closeSegments(run);
    // the seq file and the mode record go by name: also for a recovered container that was never given an uploader
    if (run.segmentFiles || run.storage !== 'host') void this.removeSegmentFiles(run);
    if (run.timeout) clearTimeout(run.timeout);
    if (run.logTimer) clearTimeout(run.logTimer);
    if (run.keepTimer) clearTimeout(run.keepTimer);
    run.active = false;
    if (this.runs.get(run.runId) === run) this.runs.delete(run.runId);
    if (!this.runs.size && this.watchdog) {
      clearInterval(this.watchdog);
      this.watchdog = null;
    }
    this.notifyIdle();
  }

  // ── the lease deadline ──

  private ensureWatchdog(): void {
    if (this.watchdog) return;
    this.watchdog = setInterval(() => this.checkLeases(), this.timing.watchdogMs);
    this.watchdog.unref?.();
  }

  /**
   * A run the API has not heard about for its lease time plus a grace is one the API has by now given up on and
   * may have handed to someone else (it revokes after a short grace). Stop it here too, and say nothing.
   */
  private checkLeases(): void {
    const now = Date.now();
    for (const run of [...this.runs.values()]) {
      if (run.revoked || now - run.lastRenewal <= run.leaseTtlMs + this.timing.leaseGraceMs)
        continue;
      this.log(`run ${run.runId}: the API has not renewed the lease; stopping it`);
      this.onRevoked(run.runId, 0);
    }
  }

  private notifyIdle(): void {
    if (this.activeCount > 0) return;
    for (const r of this.idleWaiters.splice(0)) r();
  }

  private waitAck(run: Run, seq: number): Promise<boolean> {
    if (run.acked >= seq) return Promise.resolve(true);
    return new Promise((resolve) => {
      const t = setTimeout(() => {
        run.ackWaiters = run.ackWaiters.filter((w) => w.resolve !== done);
        resolve(false);
      }, this.timing.ackTimeoutMs);
      const done = (ok: boolean) => {
        clearTimeout(t);
        resolve(ok);
      };
      run.ackWaiters.push({ seq, resolve: done });
    });
  }

  // ── logs ──

  private addLog(run: Run, text: string): void {
    if (!text) return;
    run.logBuf += text;
    if (run.logBuf.length > MAX_LOG_BACKLOG) {
      // keep the newest half, behind one marker (never two in a row)
      const body = run.logBuf.startsWith(DROP_MARK)
        ? run.logBuf.slice(DROP_MARK.length)
        : run.logBuf;
      run.logBuf = DROP_MARK + body.slice(-MAX_LOG_BACKLOG / 2);
    }
    if (run.logBuf.length >= MAX_FRAME_BYTES) return void this.flushLogs(run);
    this.armLog(run, this.timing.logFlushMs);
  }

  private armLog(run: Run, ms: number): void {
    if (run.logTimer) return;
    run.logTimer = setTimeout(
      () => {
        run.logTimer = null;
        void this.flushLogs(run);
      },
      Math.max(1, ms)
    );
  }

  /** One token of the runner-wide log budget (the API closes a socket that sends too many frames). */
  private takeToken(): boolean {
    const now = Date.now();
    const { logBurst, logRefillMs } = this.timing;
    this.tokens = Math.min(logBurst, this.tokens + (now - this.tokensAt) / logRefillMs);
    this.tokensAt = now;
    if (this.tokens < 1) return false;
    this.tokens -= 1;
    return true;
  }

  /**
   * Send what is buffered, a frame at a time, while the budget, the socket and the API allow. Otherwise the output
   * waits (it is bounded: see `addLog`). `final`: the run has ended, so wait for the budget rather than leave, but
   * give up the rest if the socket is down (its output cannot be sent; the API shows what arrived).
   */
  private async flushLogs(run: Run, final = false): Promise<void> {
    if (run.logTimer) {
      clearTimeout(run.logTimer);
      run.logTimer = null;
    }
    while (run.logBuf) {
      if (final) {
        if (!this.link.connected()) {
          run.logBuf = '';
          run.dropped = true;
          return;
        }
      } else if (Date.now() < this.pausedUntil) {
        return this.armLog(run, this.pausedUntil - Date.now());
      } else if (!this.link.connected() || this.link.congested()) {
        return this.armLog(run, this.timing.logFlushMs);
      }
      if (!this.takeToken()) {
        const wait = Math.ceil((1 - this.tokens) * this.timing.logRefillMs);
        if (!final) return this.armLog(run, wait);
        await sleep(wait);
        continue;
      }
      const data = takeFrame(run.logBuf);
      run.logBuf = run.logBuf.slice(data.length);
      this.send({ type: 'log', runId: run.runId, epoch: run.epoch, data });
    }
  }
}

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

/**
 * This life's volume names must start with this (see `checkJobSpec`). The epoch is in it, so a run brought back as a
 * new life never meets a volume the earlier one left, and the one-prefix-per-name rule still holds: what follows the
 * prefix has no separator.
 */
export function volumePrefix(runId: string, epoch: number): string {
  return `ccrun-${runId}-${epoch}-`;
}

/** The longest prefix of `s` whose frame stays under the size limit (JSON escapes can grow the text). */
function takeFrame(s: string): string {
  let n = Math.min(s.length, 58_000);
  for (;;) {
    let cut = s.slice(0, n);
    // never cut a surrogate pair in two
    const last = cut.charCodeAt(cut.length - 1);
    if (cut.length > 1 && last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    if (Buffer.byteLength(JSON.stringify(cut)) <= MAX_FRAME_BYTES || n <= 1) return cut;
    n = Math.floor(n * 0.7);
  }
}

/** `ghcr.io:443/acme/app:1.2` -> `ghcr.io:443/acme/app` (a colon after the last slash is a tag). */
function tagRepository(tag: string): string {
  const slash = tag.lastIndexOf('/');
  const colon = tag.indexOf(':', slash + 1);
  return colon === -1 ? tag : tag.slice(0, colon);
}
