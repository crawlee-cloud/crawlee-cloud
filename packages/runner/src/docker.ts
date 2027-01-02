/**
 * Docker container executor.
 *
 * This module handles:
 * - Pulling Actor images
 * - Creating containers with proper environment variables
 * - Starting and monitoring containers
 * - Collecting logs and exit codes
 */

import os from 'node:os';
import Docker from 'dockerode';
import { Redis } from 'ioredis';
import { config } from './config.js';
import { getDiskUsageRatio } from './heartbeat.js';
import { waitWithTimeout } from './wait.js';
import { logClientErrors } from './client-errors.js';
import { resolveRegistryAuth } from './registry-auth.js';
import { ensureImage, planImageFetch, ImageMismatchError } from './image-guard.js';
import { parseImageRef, parseImagePrefixList, isPublicImage } from './image-policy.js';

let warnedAboutDarwinTranslate = false;

/**
 * Rewrite `localhost` / `127.0.0.1` hosts to `host.docker.internal` when the
 * runner is on macOS. Reason: when the runner runs on the host (typical local
 * dev) and spawns an actor container, `localhost` inside the actor resolves
 * to the actor container itself, not the API on the host. Docker Desktop on
 * macOS provides `host.docker.internal` for this exact case.
 *
 * Linux runners are *not* translated — `host.docker.internal` doesn't resolve
 * by default there, and production Linux deploys typically use a reachable
 * service hostname (compose service name, k8s service, etc.) rather than
 * localhost. Touching the URL on Linux would break those setups.
 *
 * Exported for unit testing — `platform` is parameterised so tests don't have
 * to monkey-patch `os.platform()`.
 */
export function translateLocalhostForContainer(
  url: string,
  platform: string = os.platform()
): string {
  if (platform !== 'darwin') return url;
  try {
    const u = new URL(url);
    if (u.hostname === 'localhost' || u.hostname === '127.0.0.1') {
      u.hostname = 'host.docker.internal';
      if (!warnedAboutDarwinTranslate) {
        // process.stderr.write flushes synchronously when stderr is a file
        // (the long-running runner case under `npm run start > log 2>&1`),
        // unlike console.warn which line-buffers and only drains at exit.
        // Operators triaging a stuck dev setup need to see this warning live.
        process.stderr.write(
          `[Runner] Rewriting actor APIFY_API_BASE_URL host -> host.docker.internal ` +
            `(macOS dev convenience). Set API_BASE_URL explicitly to silence this.\n`
        );
        warnedAboutDarwinTranslate = true;
      }
      return u.toString().replace(/\/$/, '');
    }
  } catch {
    // If apiBaseUrl isn't a valid URL, leave it alone — caller will error.
  }
  return url;
}

export interface RunOptions {
  runId: string;
  actorId: string;
  /** Image reference, already ownership-checked for the run owner. */
  image: string;
  /** Registry digest recorded by `crc push`: run `repository@imageDigest`. */
  imageDigest?: string;
  /** Local image ID recorded by `crc push` (unpushed builds). */
  imageId?: string;

  // Environment variables to inject (Apify-compatible)
  env: Record<string, string>;

  // Resource limits
  memoryMb?: number;
  timeoutSecs?: number;

  /**
   * Polled after the image pull, before the container is created. Covers
   * the abort-during-pull window: run:abort → stopRun finds no container
   * (it doesn't exist yet) → without this check the container would start
   * anyway and run to natural exit or timeout, pinning the runner busy.
   */
  isAborted?: () => boolean;

  /**
   * True while a metamorph or reboot has asked for this container to be
   * replaced (queue.ts). Its stop is then logged as a replacement, not as
   * the run's end. Also checked with isAborted before the container starts.
   */
  isBeingReplaced?: () => boolean;
}

export interface RunResult {
  exitCode: number;
  startedAt: Date;
  finishedAt: Date;
  /**
   * True when Docker reports `State.OOMKilled` for the finished container.
   * The exit code alone can't distinguish OOM: the kernel's OOM killer
   * produces 137, but so does `docker stop`; and when it SIGKILLs a child
   * process instead of PID 1, the container exits 1 like any crash.
   */
  oomKilled: boolean;
  /**
   * Peak observed working-set memory in MB, sampled every 15s from the
   * Docker stats API while the container ran. Null = unmeasured (run
   * shorter than one tick, aborted before start, or stats failures).
   * Persisted to runs.peak_memory_mb — the basis for per-actor memory
   * right-sizing.
   */
  peakMemoryMb: number | null;
  /**
   * When the container was started, or null when none was (abort, or a
   * metamorph/reboot request, before start). The run's timeout deadline
   * counts from the first container's start.
   */
  containerStartedAt: Date | null;
  /** True when the runner stopped the container at its timeout (exit 143). */
  timedOut: boolean;
}

const docker = new Docker({
  socketPath: config.dockerSocketPath,
});

// Redis for log streaming
const redis = logClientErrors(new Redis(config.redisUrl), 'redis-logs');

/**
 * Minimal Redis surface the log writer needs — lets tests inject a mock
 * without a live server. Pipeline-shaped (PR #57 review): the writer
 * issues one round-trip per BATCH instead of four per line, which is
 * what caps flush throughput (and thus the boundedFlush backlog) under
 * chatty actors. Matches ioredis' ChainableCommander structurally.
 */
export interface LogRedisPipeline {
  rpush(key: string, value: string): unknown;
  ltrim(key: string, start: number, stop: number): unknown;
  expire(key: string, seconds: number): unknown;
  publish(channel: string, message: string): unknown;
  exec(): Promise<Array<[error: Error | null, result: unknown]> | null>;
}
export interface LogRedis {
  pipeline(): LogRedisPipeline;
}

/**
 * Serialized, error-tolerant writer for a run's streamed log lines.
 *
 * Replaces the previous fire-and-forget async closures (one per Docker
 * 'data' event), which had two prod-observed failure modes: overlapping
 * closures interleaved their rpushes so lines landed out of order, and a
 * rejected Redis command (ioredis flushes pending commands with
 * MaxRetriesPerRequestError after 20 reconnect attempts) became an
 * unhandled rejection — fatal on Node 20 — killing the runner and
 * orphaning every container it supervised. Dropping the batch with a
 * warning is the correct degraded mode: a log line is never worth the
 * process.
 *
 * Exported for unit tests.
 */
export function createLogLineWriter(
  client: LogRedis,
  runId: string
): { enqueue: (entries: string[]) => void; drain: () => Promise<void> } {
  const key = `logs:${runId}`;
  let chain: Promise<void> = Promise.resolve();

  const enqueue = (entries: string[]): void => {
    if (entries.length === 0) return;
    chain = chain
      .then(async () => {
        // One pipelined round-trip per batch (PR #57 review) instead of
        // four awaited commands per LINE: per-entry rpush+publish keep
        // list order and subscriber order intact, while ltrim/expire are
        // cap/TTL maintenance that only need to run once per batch (the
        // list transiently exceeds the cap by at most the batch size,
        // trimmed in the same round-trip; the first batch still sets the
        // TTL, preserving the no-immortal-key invariant).
        const pipe = client.pipeline();
        for (const entry of entries) {
          pipe.rpush(key, entry);
          pipe.publish(key, entry);
        }
        pipe.ltrim(key, -1000, -1);
        pipe.expire(key, 86400);
        const results = await pipe.exec();
        // ioredis exec() only rejects on connection-level failures;
        // per-command errors come back in the result tuples and a null
        // result means the pipeline was discarded. Surface both so the
        // batch takes the drop-warning path instead of vanishing quietly.
        if (results === null) throw new Error('pipeline discarded (connection lost)');
        const firstErr = results.find(([err]) => err !== null)?.[0];
        if (firstErr) throw firstErr;
      })
      .catch((err: unknown) => {
        console.warn(
          `[${runId}] Dropped ${String(entries.length)} log line(s) — Redis write failed: ${(err as Error).message}`
        );
      });
  };

  // Resolves once everything enqueued SO FAR has been written or dropped.
  const drain = (): Promise<void> => chain;

  return { enqueue, drain };
}

/**
 * Best-effort single write for lifecycle markers (start / pull / abort /
 * timeout / finish / failure-cause). Logging must never decide a run's
 * fate: these sit on the executeRun/processRun spine, where an unguarded
 * Redis rejection would flip a healthy run FAILED with a Redis error as
 * its status message. Sets the same 24h TTL as the streamed lines so a
 * terminal marker also refreshes the autopsy window; deliberately no
 * ltrim — the finish marker must survive the 1000-line cap.
 */
export async function writeLifecycleLog(
  runId: string,
  level: 'INFO' | 'WARN' | 'ERROR',
  message: string
): Promise<void> {
  const entry = JSON.stringify({ timestamp: new Date().toISOString(), level, message });
  try {
    await redis.rpush(`logs:${runId}`, entry);
    await redis.expire(`logs:${runId}`, 86400);
  } catch (err) {
    console.warn(`[${runId}] Lifecycle log write failed: ${(err as Error).message}`);
  }
}

/**
 * Stream container logs to Redis in real-time.
 *
 * Returns a bounded flush handle: it resolves once the attach stream has
 * ended AND all enqueued writes have landed, or after `timeoutMs` —
 * whichever comes first. executeRun awaits it before writing the finish
 * marker so "Container finished ..." actually lands after the container's
 * final output; the bound guarantees a wedged attach stream can never
 * stall run terminalization.
 */
async function streamLogs(
  container: Docker.Container,
  runId: string
): Promise<(timeoutMs: number) => Promise<void>> {
  const logStream = await container.attach({
    stream: true,
    stdout: true,
    stderr: true,
  });

  const writer = createLogLineWriter(redis, runId);
  let buffer = '';
  let markEnded: () => void = () => undefined;
  const ended = new Promise<void>((resolve) => {
    markEnded = resolve;
  });

  const toEntry = (cleanLine: string): string =>
    JSON.stringify({
      timestamp: new Date().toISOString(),
      level: cleanLine.toLowerCase().includes('error')
        ? 'ERROR'
        : cleanLine.toLowerCase().includes('warn')
          ? 'WARN'
          : 'INFO',
      message: cleanLine,
    });

  logStream.on('data', (chunk: Buffer) => {
    // Parsing stays synchronous so `buffer` is never mutated concurrently;
    // only the Redis writes go through the serialized chain.
    // Docker multiplexes stdout/stderr, first 8 bytes are header
    // For simplicity, we'll just process the raw output
    const text = chunk.toString('utf-8');
    buffer += text;

    // Process complete lines
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? ''; // Keep incomplete line in buffer

    const entries: string[] = [];
    for (const line of lines) {
      if (line.trim()) {
        // Clean Docker multiplex header if present (first 8 bytes per frame)
        // eslint-disable-next-line no-control-regex
        const cleanLine = line.replace(/^[\x00-\x08]/g, '').trim();
        if (cleanLine) entries.push(toEntry(cleanLine));
      }
    }
    writer.enqueue(entries);
  });

  // Flush remaining buffer on end
  logStream.on('end', () => {
    if (buffer.trim()) {
      writer.enqueue([toEntry(buffer.trim())]);
      buffer = '';
    }
    markEnded();
  });
  // The attach socket can error (daemon restart, connection reset); treat
  // it as end-of-stream, flushing the buffered partial line first — a
  // crashing actor's final diagnostic is often written without a trailing
  // newline, and after 'error' no 'end' fires to flush it. Idempotent with
  // 'end' via the trim guard + buffer reset.
  logStream.on('error', (err: Error) => {
    console.warn(`[${runId}] Log stream error: ${err.message}`);
    if (buffer.trim()) {
      writer.enqueue([toEntry(buffer.trim())]);
      buffer = '';
    }
    markEnded();
  });

  return (timeoutMs: number) => boundedFlush(ended, () => writer.drain(), timeoutMs);
}

/**
 * Resolve on (ended AND drained) or after timeoutMs — whichever comes
 * first. The bound must cover BOTH waits: a wedged attach stream ('end'
 * never fires) and a Redis-outage backlog (drain never settles — ioredis
 * has no command timeout, and a black-holed connection can hold the write
 * chain open indefinitely) must be equally unable to stall run
 * terminalization. Abandoning the drain at the deadline is safe: every
 * chain link ends in .catch, so late writes land or drop quietly in the
 * background. Exported for unit tests.
 */
export function boundedFlush(
  ended: Promise<void>,
  drain: () => Promise<void>,
  timeoutMs: number
): Promise<void> {
  const timeout = new Promise<void>((resolve) => {
    const t = setTimeout(resolve, timeoutMs);
    t.unref();
  });
  return Promise.race([ended.then(drain), timeout]);
}

/** How often executeRun samples container memory for peak tracking. */
const STATS_SAMPLE_INTERVAL_MS = 15_000;

/**
 * Working-set memory in MB from a Docker stats snapshot, or null when the
 * frame is malformed. Mirrors what `docker stats` displays: usage minus
 * reclaimable page cache — `inactive_file` on cgroup v2 hosts,
 * `total_inactive_file` on v1 — because raw `usage` includes file cache
 * the kernel would reclaim under pressure and wildly overstates a
 * scraper's real footprint. Exported for unit tests.
 */
export function memoryUsageMbFromStats(stats: unknown): number | null {
  const mem = (stats as { memory_stats?: { usage?: unknown; stats?: Record<string, unknown> } })
    ?.memory_stats;
  if (!mem || typeof mem.usage !== 'number' || !Number.isFinite(mem.usage)) return null;
  // v1-first (total_inactive_file), matching Docker's own
  // calculateMemUsageUnixNoCache: on cgroup v1 BOTH keys exist and the
  // leaf-only inactive_file misses child cgroups' cache; v2 hosts only
  // have inactive_file, so the fallthrough is safe.
  const inactiveRaw = mem.stats?.['total_inactive_file'] ?? mem.stats?.['inactive_file'];
  const inactive =
    typeof inactiveRaw === 'number' && Number.isFinite(inactiveRaw) ? inactiveRaw : 0;
  return Math.max(0, Math.round((mem.usage - inactive) / (1024 * 1024)));
}

/**
 * Cap a run's container memory limit at what the host can actually honor.
 *
 * A cgroup limit >= physical RAM is unenforceable: the kernel OOM killer
 * fires at HOST exhaustion instead of the container's limit, and picks its
 * own victim — sometimes the actor container (clean FAILED), sometimes
 * dockerd or the runner itself (wedged droplet, dead heartbeat, zombie
 * runs — both observed in prod 2026-07-16, retailmenot at 4096MB on
 * 3912MB hosts). Clamping converts "host OOM roulette" into a normal
 * container OOM at a limit the kernel can enforce. The 256MB floor keeps
 * a misconfigured reserve (>= total RAM) from producing an unusable cap.
 *
 * Exported for unit tests and for queue.ts (the claim gate and
 * APIFY_MEMORY_MBYTES must use the same effective value).
 */
export function clampMemoryToHost(
  requestedMb: number,
  hostTotalMb: number,
  reserveMb: number
): number {
  const usable = Math.max(256, hostTotalMb - reserveMb);
  return Math.min(requestedMb, usable);
}

/**
 * Execute an Actor in a Docker container.
 */
export async function executeRun(options: RunOptions): Promise<RunResult> {
  const { runId, actorId, env, timeoutSecs = config.defaultTimeoutSecs } = options;

  // Which reference actually runs (digest-pinned when crc push recorded a
  // digest) and how the local cache may be used — see image-guard.ts.
  const parsedImage = parseImageRef(options.image);
  const fetchPlan = planImageFetch({
    ref: options.image,
    imageDigest: options.imageDigest,
    imageId: options.imageId,
    imageRegistry: config.imageRegistry,
    registryAuthPrefixes: parseImagePrefixList(config.registryAuthPrefixes),
    isPublic:
      !!parsedImage &&
      isPublicImage(parsedImage, parseImagePrefixList(config.allowedImagePrefixes)),
  });
  const image = fetchPlan.runRef;

  // Defensive re-clamp: queue.ts already clamps before building the actor
  // env, but this is the single point where the limit reaches Docker, so
  // enforce the invariant here too (idempotent when already clamped).
  const requestedMb = options.memoryMb ?? config.defaultMemoryMb;
  const memoryMb = clampMemoryToHost(requestedMb, config.hostTotalMemoryMb, config.memoryReserveMb);

  console.log(`[${runId}] Starting container for Actor ${actorId}`);
  console.log(`[${runId}] Image: ${image}`);

  // Log start message to Redis
  await writeLifecycleLog(runId, 'INFO', `Starting Actor ${actorId} with image ${image}`);
  if (memoryMb < requestedMb) {
    await writeLifecycleLog(
      runId,
      'WARN',
      `Requested memory ${String(requestedMb)}MB exceeds host capacity; limit clamped to ${String(memoryMb)}MB`
    );
  }

  const startedAt = new Date();

  // Build environment variables array
  const envArray = Object.entries(env).map(([key, value]) => `${key}=${value}`);

  // Pull image if not exists
  try {
    await ensureImage(
      {
        inspect: (ref) => docker.getImage(ref).inspect(),
        pull: (ref, useRegistryAuth) => pullImage(ref, runId, useRegistryAuth, options.isAborted),
        log: (level, message) => writeLifecycleLog(runId, level, message),
        tagPinned: tagPinnedImage,
      },
      fetchPlan
    );
  } catch (err) {
    // Not an infrastructure failure: no "Image pull failed" prefix, so the
    // infra retry floor doesn't re-run it on another host.
    if (err instanceof ImageMismatchError) {
      await writeLifecycleLog(runId, 'ERROR', err.message);
      throw err;
    }
    console.error(`[${runId}] Failed to pull image:`, err);
    await writeLifecycleLog(runId, 'ERROR', `Failed to pull image: ${String(err)}`);
    // Re-prefix by failure SITE, not message shape: followPull only tags
    // in-band daemon frames, so transport-level failures (registry
    // outage, DNS, socket reset) reject with raw messages that
    // isInfraFailure (queue.ts) would misclassify as actor failures —
    // terminal for max_retries=0 actors, which is exactly the population
    // the infra retry floor exists for.
    // Always throw an Error: processRun's catch reads `.message`, and a
    // rethrown non-Error rejection (e.g. a raw string) would make that
    // undefined — sanitizeStatusMessage then throws INSIDE the failure
    // handler and the run never reaches a terminal state.
    const message = err instanceof Error ? err.message : String(err);
    if (err instanceof Error && message.startsWith('Image pull failed')) throw err;
    throw new Error(
      message.startsWith('Image pull failed') ? message : `Image pull failed: ${message}`
    );
  }

  // Abort may have landed during the pull, when there was no container
  // for stopRun to stop. Bail before creating one — the run's status is
  // already terminal (ABORTED) in the DB; processRun's guarded UPDATE
  // no-ops and fires the ACTOR.RUN.ABORTED webhook from the re-read.
  if (options.isAborted?.() || options.isBeingReplaced?.()) {
    const replaced = !options.isAborted?.();
    console.log(
      `[${runId}] Run ${replaced ? 'replaced' : 'aborted'} during image pull — not starting container`
    );
    await writeLifecycleLog(
      runId,
      replaced ? 'INFO' : 'WARN',
      replaced
        ? 'Container not started: a metamorph or reboot replaced it'
        : 'Run aborted before container start'
    );
    return {
      exitCode: 137,
      startedAt,
      finishedAt: new Date(),
      oomKilled: false,
      peakMemoryMb: null,
      containerStartedAt: null,
      timedOut: false,
    };
  }

  // Create container
  const container = await docker.createContainer({
    Image: image,
    Env: envArray,
    HostConfig: {
      Memory: memoryMb * 1024 * 1024,
      MemorySwap: memoryMb * 1024 * 1024 * 2,
      NetworkMode: config.dockerNetwork,
      AutoRemove: false, // We'll remove after collecting logs
    },
    Labels: {
      'crawlee-cloud.run-id': runId,
      'crawlee-cloud.actor-id': actorId,
    },
  });

  console.log(`[${runId}] Container created: ${container.id}`);

  // Recheck after creation: an abort landing between the pre-create check
  // and start() would otherwise slip through — at that moment the abort
  // handler's stopRun can only act on the container if it exists, and the
  // container must never start. Remove the created-but-unstarted container
  // and bail. (stopRun also lists with all:true for the same reason — the
  // two sides close the window from both ends.)
  if (options.isAborted?.() || options.isBeingReplaced?.()) {
    const replaced = !options.isAborted?.();
    console.log(
      `[${runId}] Run ${replaced ? 'replaced' : 'aborted'} after container create — removing without start`
    );
    await container.remove({ force: true }).catch(() => {});
    await writeLifecycleLog(
      runId,
      replaced ? 'INFO' : 'WARN',
      replaced
        ? 'Container not started: a metamorph or reboot replaced it'
        : 'Run aborted before container start'
    );
    return {
      exitCode: 137,
      startedAt,
      finishedAt: new Date(),
      oomKilled: false,
      peakMemoryMb: null,
      containerStartedAt: null,
      timedOut: false,
    };
  }

  // Start streaming logs BEFORE starting container
  const flushLogs = await streamLogs(container, runId);

  // Start container
  await container.start();
  const containerStartedAt = new Date();
  console.log(`[${runId}] Container started`);

  // Peak working-set sampling for per-actor right-sizing: memory_mbytes
  // limits are operator guesses (2026-07-16: poulpeo OOMed at 1024 AND
  // 2048 while radins reserved 2048 and co-ran fine), and recorded
  // actuals turn sizing — and any future reservation/overcommit packing —
  // into a data question. Best-effort by design: a missed sample only
  // means a slightly-low peak. The void-async + inner catch shape keeps
  // a stats rejection from ever becoming an unhandled rejection (the
  // crash-bomb class), and unref keeps the timer from pinning shutdown.
  let peakMemoryMb: number | null = null;
  const statsTimer = setInterval(() => {
    void (async () => {
      try {
        const stats: unknown = await container.stats({ stream: false });
        const usedMb = memoryUsageMbFromStats(stats);
        if (usedMb !== null && usedMb > (peakMemoryMb ?? -1)) peakMemoryMb = usedMb;
      } catch {
        // Container exited between ticks, or a stats-API hiccup — fine.
      }
    })();
  }, STATS_SAMPLE_INTERVAL_MS);
  statsTimer.unref();

  // Wait for completion with timeout
  let exitCode = 0;

  const waited = await waitWithTimeout(
    container.wait() as Promise<{ StatusCode: number }>,
    timeoutSecs * 1000
  ).finally(() => clearInterval(statsTimer));

  if (waited.timedOut) {
    console.log(`[${runId}] Container timed out, stopping...`);
    await writeLifecycleLog(runId, 'WARN', 'Container execution timed out');
    try {
      await container.stop({ t: 10 });
    } catch (err) {
      // Container may have exited or been removed in the race window
      // (e.g. periodic cleanup). A throw here used to escape and flip
      // the run FAILED — the run DID time out, keep 143.
      console.warn(`[${runId}] Stop after timeout failed: ${(err as Error).message}`);
    }
    exitCode = 143; // SIGTERM
  } else {
    exitCode = waited.value.StatusCode;
  }

  const finishedAt = new Date();

  // Read OOM state BEFORE remove() — inspect on a removed container 404s.
  // Best-effort: a failed inspect must not break run terminalization.
  let oomKilled = false;
  try {
    const info = await container.inspect();
    oomKilled = info.State?.OOMKilled === true;
  } catch (err) {
    console.warn(`[${runId}] Inspect after exit failed: ${(err as Error).message}`);
  }

  // Let the attach stream deliver the container's final lines before the
  // finish marker, so "Container finished ..." lands last. Bounded: the
  // container has already exited, so 'end' normally arrives within ms; a
  // wedged stream must not delay terminalization.
  await flushLogs(2000);

  // Log finish message. A container stopped for a metamorph or reboot is
  // not the run's end: INFO, and worded so getLastErrorLogLine (queue.ts)
  // never reports it as the cause of a later failure.
  if (options.isBeingReplaced?.() && !waited.timedOut) {
    await writeLifecycleLog(
      runId,
      'INFO',
      `Container stopped for a metamorph or reboot (exit code ${String(exitCode)})`
    );
  } else {
    await writeLifecycleLog(
      runId,
      exitCode === 0 ? 'INFO' : 'ERROR',
      `Container finished with exit code ${String(exitCode)}${oomKilled ? ' (OOM-killed)' : ''}`
    );
  }

  // Remove container. Best-effort: between wait() and here the container
  // sits in 'exited' state, where the 30-minute cleanup sweep can remove
  // it first. A 404/409 from that race must not escape — it would land in
  // processRun's catch, flip this finished (possibly exit-0) run to
  // FAILED, and even re-execute it via maybeRetryRun.
  try {
    await container.remove();
    console.log(`[${runId}] Container removed`);
  } catch (err) {
    console.warn(
      `[${runId}] Container remove failed (already removed?): ${(err as Error).message}`
    );
  }

  console.log(`[${runId}] Finished with exit code ${String(exitCode)}`);

  return {
    exitCode,
    startedAt,
    peakMemoryMb,
    finishedAt,
    oomKilled,
    containerStartedAt,
    timedOut: waited.timedOut,
  };
}

/** Registry auth for docker pull, resolved per image (see registry-auth.ts). */
async function getRegistryAuth(image: string) {
  const authconfig = await resolveRegistryAuth(image, { env: config });
  return authconfig ? { authconfig } : undefined;
}

/** A single JSON frame from docker's pull progress stream. */
export interface PullProgressEvent {
  status?: string;
  error?: string;
  errorDetail?: { message?: string };
}

/** The slice of docker-modem that followPull consumes — injectable for tests. */
export interface PullModem {
  followProgress: (
    stream: NodeJS.ReadableStream,
    onFinished: (err: Error | null) => void,
    onProgress?: (event: PullProgressEvent) => void
  ) => void;
}

/**
 * Follow a docker pull stream to completion, surfacing IN-BODY errors.
 *
 * docker-modem's followProgress treats a clean stream end as success: it
 * never inspects individual frames, but the daemon reports pull failures
 * (disk full, auth, registry rate-limit) as `{"error": ...}` frames on an
 * HTTP 200 stream — the transport 'error' event never fires for those.
 * Verified against docker-modem 5.0.6 (lib/modem.js processLine /
 * onStreamEnd). Without this check a failed pull logs "pulled
 * successfully" and the run dies two calls later at createContainer with
 * a misleading "(HTTP code 404) No such image".
 *
 * Exported for unit tests (fake modem).
 */
export function followPull(modem: PullModem, stream: NodeJS.ReadableStream): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let inBandError: Error | null = null;
    modem.followProgress(
      stream,
      (err: Error | null) => {
        if (err) {
          reject(err);
        } else if (inBandError) {
          reject(inBandError);
        } else {
          resolve();
        }
      },
      (event: PullProgressEvent) => {
        if (!inBandError && (event.error || event.errorDetail?.message)) {
          inBandError = new Error(
            `Image pull failed: ${event.errorDetail?.message ?? event.error ?? 'unknown daemon error'}`
          );
        }
      }
    );
  });
}

/**
 * Run `attempt` up to `delaysMs.length + 1` times, sleeping between tries.
 * Returns on the first success; throws the LAST error once retries are
 * exhausted. `onRetry` fires before each sleep with the attempt number and
 * the error that caused it. Exported for unit tests (docker-pull.test.ts).
 */
export async function pullWithRetries(
  attempt: () => Promise<void>,
  opts: {
    delaysMs: number[];
    /** Abort check between attempts — a retry window must not extend an
     * aborted run's hold on its concurrency slot and memory headroom. */
    isAborted?: () => boolean;
    onRetry?: (attemptNo: number, err: Error) => void | Promise<void>;
    sleep?: (ms: number) => Promise<void>;
  }
): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  for (let i = 0; ; i++) {
    try {
      await attempt();
      return;
    } catch (err) {
      if (i >= opts.delaysMs.length || opts.isAborted?.()) throw err;
      await opts.onRetry?.(i + 1, err as Error);
      await sleep(opts.delaysMs[i] ?? 0);
    }
  }
}

/**
 * Tag a digest-pinned image `repo:sha256-<hex>`. An image pulled only by
 * digest has no tag, so the periodic dangling-image prune would delete it
 * between runs (forcing a re-pull every time) and disk-pressure eviction,
 * which walks tags, would never see it. The tag names the digest it points
 * at; cache lookups still go through `repo@digest`, never this tag.
 */
async function tagPinnedImage(digestRef: string): Promise<void> {
  const [repo, digest] = digestRef.split('@');
  if (!repo || !digest) return;
  await docker.getImage(digestRef).tag({ repo, tag: digest.replace(':', '-') });
}

/**
 * Pull a Docker image. Cache reuse is decided by ensureImage (image-guard.ts);
 * this only pulls. Credentials are resolved only when the plan allows it
 * (never for public images), and resolveRegistryAuth only ever matches them
 * to the image's own registry (IMAGE_REGISTRY_TOKEN only under
 * IMAGE_REGISTRY): the daemon forwards X-Registry-Auth to whatever registry
 * the reference names.
 */
async function pullImage(
  image: string,
  runId: string,
  useRegistryAuth: boolean,
  isAborted?: () => boolean
): Promise<void> {
  console.log(`Pulling image ${image}...`);
  await writeLifecycleLog(runId, 'INFO', `Pulling image ${image}...`);

  // Never for public images (planImageFetch); resolved per registry at pull
  // time from env or Docker credential helpers, so short-lived tokens (ECR,
  // GCP) are fresh.
  const auth = useRegistryAuth ? await getRegistryAuth(image) : undefined;

  const pullOnce = () =>
    new Promise<void>((resolve, reject) => {
      const pullOpts = auth || {};
      void docker.pull(
        image,
        pullOpts,
        (err: Error | null, stream: NodeJS.ReadableStream | undefined) => {
          if (err) {
            reject(err);
            return;
          }
          if (!stream) {
            reject(new Error('No stream returned from docker pull'));
            return;
          }

          followPull(docker.modem as PullModem, stream).then(resolve, reject);
        }
      );
    });

  // Transient pulls failures are common exactly when it hurts most: a
  // fleet scale-up cold-pulls the same multi-GB image on every new
  // droplet at once (2026-07-16: 4 runs failed on mid-transfer pull
  // errors and their input chunks were dropped for 24h — nothing
  // upstream retries a run that died before its container existed).
  // Two retries with backoff ride out registry/stream blips; a
  // persistent failure (bad ref, auth) still fails the run with the
  // real error surfaced by followPull.
  await pullWithRetries(pullOnce, {
    delaysMs: [5_000, 15_000],
    isAborted,
    onRetry: async (attemptNo, err) => {
      console.warn(`[${runId}] Pull attempt ${String(attemptNo)} failed: ${err.message}`);
      await writeLifecycleLog(
        runId,
        'WARN',
        `Image pull attempt ${String(attemptNo)} failed (${err.message}); retrying...`
      );
    },
  });

  console.log(`Image ${image} pulled successfully`);
  await writeLifecycleLog(runId, 'INFO', `Image ${image} pulled successfully`);
}

/**
 * APIFY_* variables that actor env (actor.json / default run options) and
 * runtime env (`crc call -e`, run-start `envVars`) may set. They only tune
 * the SDK's own behaviour; every other APIFY_* variable is identity,
 * credentials, URLs or limits and stays the platform's.
 * - APIFY_HEADLESS: documented as a user knob (docs/runner.md).
 * - APIFY_PROXY_*: per-actor proxy credentials predate the three-tier
 *   proxy resolution and are still set this way.
 * - The rest are the SDK's standard settings (@apify/consts APIFY_ENV_VARS)
 *   that Apify lets actor authors set: browser path, logging, state
 *   persistence, Xvfb, purge, input-secret decryption, warnings.
 */
export const USER_OVERRIDABLE_PLATFORM_ENV: ReadonlySet<string> = new Set([
  'APIFY_HEADLESS',
  'APIFY_LOG_LEVEL',
  'APIFY_LOG_FORMAT',
  'APIFY_PROXY_PASSWORD',
  'APIFY_PROXY_HOSTNAME',
  'APIFY_PROXY_PORT',
  'APIFY_CHROME_EXECUTABLE_PATH',
  'APIFY_XVFB',
  'APIFY_PERSIST_STATE_INTERVAL_MILLIS',
  'APIFY_SYSTEM_INFO_INTERVAL_MILLIS',
  'APIFY_PURGE_ON_START',
  'APIFY_LOCAL_STORAGE_DIR',
  'APIFY_DISABLE_OUTDATED_WARNING',
  'APIFY_SDK_LATEST_VERSION',
  'APIFY_INPUT_SECRETS_PRIVATE_KEY_FILE',
  'APIFY_INPUT_SECRETS_PRIVATE_KEY_PASSPHRASE',
  'APIFY_METAMORPH_AFTER_SLEEP_MILLIS',
]);

/**
 * Aliases of values the platform controls that it doesn't set itself.
 * Newer SDKs read ACTOR_* before the APIFY_* names (@apify/consts
 * ACTOR_ENV_VARS), so these would silently replace the run ID, storages,
 * limits or URLs. ACTOR_* isn't denied by prefix: it's a common prefix for
 * actors' own settings. Other CRAWLEE_* variables are crawler tuning.
 */
const RESERVED_ALIAS_ENV: ReadonlySet<string> = new Set([
  'CRAWLEE_STORAGE_DIR',
  'CRAWLEE_DEFAULT_DATASET_ID',
  'CRAWLEE_DEFAULT_KEY_VALUE_STORE_ID',
  'CRAWLEE_DEFAULT_REQUEST_QUEUE_ID',
  'CRAWLEE_MEMORY_MBYTES',
  'ACTOR_ID',
  'ACTOR_RUN_ID',
  'ACTOR_TASK_ID',
  'ACTOR_BUILD_ID',
  'ACTOR_BUILD_NUMBER',
  'ACTOR_BUILD_TAGS',
  'ACTOR_FULL_NAME',
  'ACTOR_DEFAULT_DATASET_ID',
  'ACTOR_DEFAULT_KEY_VALUE_STORE_ID',
  'ACTOR_DEFAULT_REQUEST_QUEUE_ID',
  'ACTOR_STORAGES_JSON',
  'ACTOR_INPUT_KEY',
  'ACTOR_MEMORY_MBYTES',
  'ACTOR_TIMEOUT_AT',
  'ACTOR_STARTED_AT',
  'ACTOR_EVENTS_WEBSOCKET_URL',
  'ACTOR_WEB_SERVER_PORT',
  'ACTOR_WEB_SERVER_URL',
  'ACTOR_STANDBY_PORT',
  'ACTOR_STANDBY_URL',
  'ACTOR_MAX_PAID_DATASET_ITEMS',
  'ACTOR_MAX_TOTAL_CHARGE_USD',
  'ACTOR_PERMISSION_LEVEL',
  'ACTOR_MCP_CONNECTOR_BASE_URL',
]);

/**
 * The ACTOR_* twin of a platform APIFY_* variable: APIFY_ACTOR_RUN_ID →
 * ACTOR_RUN_ID, APIFY_DEFAULT_DATASET_ID → ACTOR_DEFAULT_DATASET_ID.
 */
function actorTwin(key: string): string | null {
  if (key.startsWith('APIFY_ACTOR_')) return key.slice('APIFY_'.length);
  if (key.startsWith('APIFY_')) return `ACTOR_${key.slice('APIFY_'.length)}`;
  return null;
}

/**
 * Whether a variable is reserved for the platform: every APIFY_* variable
 * except USER_OVERRIDABLE_PLATFORM_ENV (deny-by-prefix, so new platform
 * variables are protected by default), the aliases above, and — given the
 * platform env of a run — every variable the platform sets plus its
 * ACTOR_* twin.
 */
export function isReservedPlatformEnvKey(
  key: string,
  platformEnv: Record<string, string> = {}
): boolean {
  if (USER_OVERRIDABLE_PLATFORM_ENV.has(key)) return false;
  if (key.startsWith('APIFY_') || RESERVED_ALIAS_ENV.has(key)) return true;
  for (const platformKey of Object.keys(platformEnv)) {
    if (USER_OVERRIDABLE_PLATFORM_ENV.has(platformKey)) continue;
    if (platformKey === key || actorTwin(platformKey) === key) return true;
  }
  return false;
}

/**
 * Merge a run's environment: platform < actor env < runtime env, with
 * reserved platform variables dropped from the user-supplied layers so
 * they can't replace the run token, run/storage IDs, API URL or limits.
 * Returns the dropped keys so the caller can tell the user why.
 */
export function mergeActorEnv(
  platformEnv: Record<string, string>,
  actorEnv: Record<string, string>,
  runtimeEnv: Record<string, string>
): { env: Record<string, string>; blocked: string[] } {
  const blocked = new Set<string>();
  const userEnv: Record<string, string> = {};
  for (const layer of [actorEnv, runtimeEnv]) {
    for (const [key, value] of Object.entries(layer)) {
      if (isReservedPlatformEnvKey(key, platformEnv)) {
        blocked.add(key);
      } else {
        userEnv[key] = value;
      }
    }
  }
  return { env: { ...platformEnv, ...userEnv }, blocked: [...blocked] };
}

/**
 * Build Apify-compatible environment variables for a run.
 */
export function buildActorEnv(options: {
  runId: string;
  actorId: string;
  userId?: string;
  apiBaseUrl: string;
  token: string;
  defaultDatasetId: string;
  defaultKeyValueStoreId: string;
  defaultRequestQueueId: string;
  memoryMbytes?: number;
  timeoutSecs?: number;
  proxyPassword?: string | null;
  proxyHostname?: string | null;
  proxyPort?: number | null;
  /**
   * The default key-value store record the actor reads as its input:
   * `INPUT`, or `INPUT-METAMORPH-<n>` after a metamorph with input.
   */
  inputKey?: string;
}): Record<string, string> {
  const {
    runId,
    actorId,
    userId,
    apiBaseUrl,
    token,
    defaultDatasetId,
    defaultKeyValueStoreId,
    defaultRequestQueueId,
    memoryMbytes = config.defaultMemoryMb,
    timeoutSecs = config.defaultTimeoutSecs,
    inputKey = 'INPUT',
  } = options;

  const timeoutAt = new Date(Date.now() + timeoutSecs * 1000).toISOString();
  const containerApiBaseUrl = translateLocalhostForContainer(apiBaseUrl);

  const env: Record<string, string> = {
    // Identity
    APIFY_ACTOR_ID: actorId,
    APIFY_ACTOR_RUN_ID: runId,
    APIFY_USER_ID: userId ?? 'anonymous',

    // API connection (rewritten on macOS so the actor container can reach back
    // to the host-running API; see translateLocalhostForContainer).
    APIFY_API_BASE_URL: containerApiBaseUrl,
    APIFY_TOKEN: token,
    APIFY_API_PUBLIC_BASE_URL: containerApiBaseUrl,

    // Storage IDs
    APIFY_DEFAULT_DATASET_ID: defaultDatasetId,
    APIFY_DEFAULT_KEY_VALUE_STORE_ID: defaultKeyValueStoreId,
    APIFY_DEFAULT_REQUEST_QUEUE_ID: defaultRequestQueueId,

    // Runtime flags
    APIFY_IS_AT_HOME: '1',
    APIFY_HEADLESS: '1',
    APIFY_MEMORY_MBYTES: String(memoryMbytes),
    APIFY_TIMEOUT_AT: timeoutAt,

    // Input key
    APIFY_INPUT_KEY: inputKey,

    // Container info
    APIFY_CONTAINER_PORT: '4321',
    APIFY_CONTAINER_URL: `http://run-${runId}:4321`,

    // Also set CRAWLEE_ variants for newer crawlers
    CRAWLEE_STORAGE_DIR: '/tmp/storage',

    // The ACTOR_* names newer SDKs and apify-client read (@apify/consts
    // ACTOR_ENV_VARS). apify-client's setStatusMessage() — and so
    // Actor.setStatusMessage() — reads only ACTOR_RUN_ID and was a no-op
    // without it.
    ACTOR_ID: actorId,
    ACTOR_RUN_ID: runId,
    ACTOR_DEFAULT_DATASET_ID: defaultDatasetId,
    ACTOR_DEFAULT_KEY_VALUE_STORE_ID: defaultKeyValueStoreId,
    ACTOR_DEFAULT_REQUEST_QUEUE_ID: defaultRequestQueueId,
    ACTOR_INPUT_KEY: inputKey,
    ACTOR_MEMORY_MBYTES: String(memoryMbytes),
    ACTOR_TIMEOUT_AT: timeoutAt,
    ACTOR_WEB_SERVER_PORT: '4321',
    ACTOR_WEB_SERVER_URL: `http://run-${runId}:4321`,
  };

  // Apify proxy env injection — only when non-null. An empty env var
  // routes the SDK through the present-path with a bad value (confusing
  // 401s); absent var activates the well-tested API fallback to
  // /v2/users/me. See proxy-resolver.ts for resolution semantics.
  if (options.proxyPassword) env.APIFY_PROXY_PASSWORD = options.proxyPassword;
  if (options.proxyHostname) env.APIFY_PROXY_HOSTNAME = options.proxyHostname;
  if (options.proxyPort) env.APIFY_PROXY_PORT = String(options.proxyPort);

  return env;
}

/**
 * Clean up Docker resources to free disk space.
 * Removes: stopped containers, dangling images, build cache — and, under
 * disk pressure, ALL unused tagged images.
 */
export async function cleanupDocker(
  // Injectable seams for unit tests; production uses the module docker
  // client and the real disk probe.
  deps: {
    dockerClient?: Docker;
    getDiskUsageRatio?: () => number;
  } = {}
): Promise<void> {
  const client = deps.dockerClient ?? docker;
  const diskRatio = deps.getDiskUsageRatio ?? getDiskUsageRatio;
  try {
    // Remove stopped containers — ONLY ours. The label filter matches
    // listRunningContainers/stopRun; without it this swept every exited
    // container on the host (innocent bystanders on shared Docker hosts)
    // and widened the remove()-race window in executeRun.
    const containers = await client.listContainers({
      all: true,
      filters: { status: ['exited', 'dead'], label: ['crawlee-cloud.run-id'] },
    });
    for (const c of containers) {
      try {
        await client.getContainer(c.Id).remove();
      } catch {
        // ignore
      }
    }
    if (containers.length > 0) {
      console.log(`[Cleanup] Removed ${String(containers.length)} stopped container(s)`);
    }

    // Prune dangling images
    const pruneResult = await client.pruneImages({ filters: { dangling: { true: true } } });
    const reclaimedMb = Math.round((pruneResult.SpaceReclaimed || 0) / 1024 / 1024);
    if (reclaimedMb > 0) {
      console.log(`[Cleanup] Pruned dangling images: ${String(reclaimedMb)}MB freed`);
    }

    // Prune build cache
    await client.pruneBuilder();

    // Disk-pressure eviction of unused TAGGED images. Dangling-prune
    // alone never shrinks this fleet: growth comes from new per-actor
    // `:latest` tags (2.5-8.4GB each, browsers bundled), which filled
    // both 80GB prod runner disks to 100% on 2026-08-04 while this
    // cleanup ran faithfully every 30 minutes — every image pull then
    // failed with "no space left on device" (104 runs). Evicted images
    // re-pull on next claim (~1-2 min). Threshold sits BELOW the claim
    // gate (diskClaimMaxPct) so eviction normally keeps the runner
    // claimable and the gate stays a last resort.
    //
    // Eviction is scoped to tags under the configured IMAGE_REGISTRY
    // prefix — the only images with a PROVEN re-pull path. A blanket
    // `dangling:false` prune (docker image prune -a) would also remove
    // (a) locally built images in the default no-registry deployment
    // (crc push builds `crawlee-cloud/actor-NAME:latest` straight on the
    // host daemon — eviction would be permanent, next pull 404s against
    // Docker Hub), (b) custom `default_run_options.image` values that
    // resolve locally even when a registry IS configured (queue.ts gives
    // them priority over the registry-derived name), and (c) innocent
    // bystanders on shared Docker hosts — the same blast-radius concern
    // that keeps the container removal above label-scoped.
    //
    // Per-tag, non-forced remove: the daemon refuses images referenced
    // by any container (running or stopped), so in-use images and a pull
    // racing this sweep stay safe; multi-tag images just lose the
    // registry tag. Registry-prefixed tags ARE the fleet's growth source,
    // so this still solves the incident.
    const ratio = diskRatio();
    if (ratio * 100 >= config.diskEvictPct) {
      if (!config.imageRegistry) {
        console.warn(
          `[Cleanup] Disk ${String(Math.round(ratio * 100))}% full (>= ${String(config.diskEvictPct)}% eviction threshold) but no IMAGE_REGISTRY configured — skipping image eviction (locally built images cannot be re-pulled). Free disk space manually.`
        );
      } else {
        const prefix = `${config.imageRegistry}/`;
        const images = await client.listImages();
        let evictedTags = 0;
        let evictedMb = 0;
        for (const image of images) {
          // Digest-pinned pulls are tagged `repo:sha256-<hex>` after the
          // pull (see tagPinnedImage), so they are covered here too.
          for (const tag of image.RepoTags ?? []) {
            if (!tag.startsWith(prefix)) continue;
            try {
              await client.getImage(tag).remove();
              evictedTags++;
              evictedMb += Math.round((image.Size || 0) / 1024 / 1024);
            } catch {
              // In use, shared, or already gone — the daemon is the
              // authority; skip.
            }
          }
        }
        console.log(
          `[Cleanup] Disk ${String(Math.round(ratio * 100))}% full (>= ${String(config.diskEvictPct)}% eviction threshold) — evicted ${String(evictedTags)} unused registry image tag(s): ~${String(evictedMb)}MB freed`
        );
      }
    }
  } catch (err) {
    console.error('[Cleanup] Error:', (err as Error).message);
  }
}

let cleanupInterval: ReturnType<typeof setInterval> | null = null;

/** Start periodic Docker cleanup (every 30 minutes) */
export function startPeriodicCleanup(): void {
  const intervalMs = 30 * 60 * 1000;
  console.log('[Cleanup] Starting periodic Docker cleanup (every 30m)');
  cleanupInterval = setInterval(() => {
    void cleanupDocker();
  }, intervalMs);
}

/** Stop periodic cleanup */
export function stopPeriodicCleanup(): void {
  if (cleanupInterval) {
    clearInterval(cleanupInterval);
    cleanupInterval = null;
  }
}

/**
 * Check Docker daemon connectivity.
 */
export async function checkDocker(): Promise<boolean> {
  try {
    await docker.ping();
    return true;
  } catch {
    return false;
  }
}

/**
 * List all running Actor containers.
 */
export async function listRunningContainers(): Promise<Docker.ContainerInfo[]> {
  const containers = await docker.listContainers({
    filters: {
      label: ['crawlee-cloud.run-id'],
    },
  });
  return containers;
}

/**
 * SIGTERM grace when a metamorph or reboot replaces a container. The SDK's
 * Actor.metamorph() / Actor.reboot() have finished (reboot persists state
 * first) and only sleep until they are stopped, and Node as PID 1 ignores
 * SIGTERM: the abort grace of 10 s would only delay the next container.
 */
export const REPLACE_STOP_GRACE_SECS = 3;

/**
 * Stop a specific run's container.
 *
 * Lists with `all: true`: without it, a container that exists but is not
 * yet running (created, start() pending — the abort-vs-start race) is
 * invisible and the abort is silently lost. Running containers get a
 * graceful stop (SIGTERM, then SIGKILL after `graceSecs`: 10 for an abort,
 * REPLACE_STOP_GRACE_SECS for a metamorph or reboot); non-running ones are
 * force-removed —
 * stop() on a created container errors, and there is no process to let
 * exit gracefully anyway.
 */
export async function stopRun(runId: string, graceSecs = 10): Promise<void> {
  const containers = await docker.listContainers({
    all: true,
    filters: {
      label: [`crawlee-cloud.run-id=${runId}`],
    },
  });

  for (const containerInfo of containers) {
    const container = docker.getContainer(containerInfo.Id);
    if (containerInfo.State === 'running') {
      await container.stop({ t: graceSecs });
      console.log(`Stopped container ${containerInfo.Id} for run ${runId}`);
    } else {
      await container.remove({ force: true });
      console.log(
        `Removed non-running container ${containerInfo.Id} (${containerInfo.State}) for run ${runId}`
      );
    }
  }
}
