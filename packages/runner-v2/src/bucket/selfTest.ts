/**
 * The runner's bucket self-test: writes, reads, range-reads and deletes a test object, then reports bucket health.
 * It never sends credentials: the frame carries the endpoint origin, bucket, region and path style, and a fixed code.
 *
 * The hosts that read this runner's segments read them by range and refuse a store that ignores it, so the range
 * step is part of the test. HEAD cannot tell a missing bucket from a missing key, so the test starts with a PUT.
 */
import { randomBytes, randomUUID } from 'node:crypto';
import {
  BUCKET_SELF_TEST_CODES,
  validateBucketSelfTest,
  type BucketSelfTest,
  type BucketSelfTestCode,
  type BucketSelfTestStep,
} from '@crawlee-cloud/runner-protocol';
import type { BucketClient } from './client.js';

/** The part of {@link BucketClient} the test uses (tests pass a stand-in). */
export type SelfTestClient = Pick<
  BucketClient,
  'endpoint' | 'bucket' | 'region' | 'pathStyle' | 'put' | 'get' | 'getRange' | 'delete'
>;

export const HEALTHY_RETEST_MS = 6 * 60 * 60_000;
export const FAILING_RETEST_MS = 5 * 60_000;

const SIZE = 64;
const RANGE_START = 8;
const RANGE_END = 15;

class StepFailure extends Error {
  constructor(
    readonly step: BucketSelfTestStep,
    readonly code: BucketSelfTestCode,
    readonly status: number | null
  ) {
    super(`${step}: ${code}`);
  }
}

/** Only the fixed fields of a client error: its text is never used. */
function failureOf(step: BucketSelfTestStep, e: unknown): StepFailure {
  if (e instanceof StepFailure) return e;
  const err = e as { code?: unknown; status?: unknown; name?: unknown } | null;
  const code = typeof err?.code === 'string' ? err.code : '';
  const isCode = (c: string): c is BucketSelfTestCode =>
    (BUCKET_SELF_TEST_CODES as readonly string[]).includes(c);
  const status = typeof err?.status === 'number' ? err.status : null;
  // only a BucketError carries one of the protocol's codes; anything else is a transport-level failure
  return new StepFailure(
    step,
    err?.name === 'BucketError' && isCode(code) ? code : 'network_error',
    err?.name === 'BucketError' ? status : null
  );
}

/** One run of the four steps. Never throws, never carries a credential. */
export async function runBucketSelfTest(
  client: SelfTestClient,
  ids: { workspaceId: string; runnerId: string },
  now: () => number = Date.now
): Promise<BucketSelfTest> {
  const key = `${ids.workspaceId}/runners/${ids.runnerId}/self-test/${randomUUID()}`;
  const sent = randomBytes(SIZE);
  let written = false;
  let failure: StepFailure | null = null;
  try {
    try {
      await client.put(key, sent);
      written = true;
    } catch (e) {
      const f = failureOf('put', e);
      // a PUT that timed out or lost its connection may still have stored the object: the delete below tries anyway
      if (f.code === 'timeout' || f.code === 'network_error') written = true;
      throw f;
    }
    let whole: Buffer;
    try {
      whole = await client.get(key, { maxBytes: SIZE });
    } catch (e) {
      throw failureOf('get', e);
    }
    if (!whole.equals(sent)) throw new StepFailure('get', 'content_mismatch', null);
    let part: Buffer;
    try {
      part = await client.getRange(key, RANGE_START, RANGE_END, {
        maxBytes: RANGE_END - RANGE_START + 1,
      });
    } catch (e) {
      throw failureOf('range', e);
    }
    if (!part.equals(sent.subarray(RANGE_START, RANGE_END + 1)))
      throw new StepFailure('range', 'content_mismatch', null);
  } catch (e) {
    failure = e as StepFailure;
  }
  // The object is removed whatever happened; a delete that fails after the rest passed is a failure of its own,
  // because leftover objects pile up.
  if (written) {
    try {
      await client.delete(key);
    } catch (e) {
      if (!failure)
        failure = new StepFailure('delete', 'delete_failed', failureOf('delete', e).status);
    }
  }
  const base = {
    type: 'bucket_self_test' as const,
    configured: true,
    at: now(),
  };
  const place = {
    endpoint: client.endpoint,
    bucket: client.bucket,
    region: client.region,
    pathStyle: client.pathStyle,
  };
  const frame: Record<string, unknown> = failure
    ? {
        ...base,
        ok: false,
        ...place,
        step: failure.step,
        code: failure.code,
        status: failure.status,
      }
    : { ...base, ok: true, ...place };
  const checked = validateBucketSelfTest(frame);
  if (checked.ok) return checked.value;
  // a field the host would refuse (an odd bucket name, say) is left out rather than the whole result
  const bare = validateBucketSelfTest({
    ...frame,
    endpoint: undefined,
    bucket: undefined,
    region: undefined,
    pathStyle: undefined,
  });
  if (bare.ok) return bare.value;
  return {
    type: 'bucket_self_test',
    ok: false,
    configured: true,
    at: now(),
    step: 'put',
    code: 'bad_endpoint',
  };
}

export interface HealthOptions {
  healthyMs?: number;
  failingMs?: number;
  now?: () => number;
  log?: (m: string) => void;
}

/**
 * Keeps the latest self-test result: run at start, every 6 h while healthy, every 5 min while failing. With no
 * bucket there is nothing to test: the result is `{ ok: false, configured: false }` from the start.
 */
export class BucketHealth {
  private last: BucketSelfTest | null;
  private timer: NodeJS.Timeout | null = null;
  private running: Promise<BucketSelfTest> | null = null;
  private stopped = false;
  private readonly listeners = new Set<(r: BucketSelfTest) => void>();

  constructor(
    private readonly client: SelfTestClient | null,
    private readonly ids: { workspaceId: string; runnerId: string },
    private readonly opts: HealthOptions = {}
  ) {
    this.last = client
      ? null
      : { type: 'bucket_self_test', ok: false, configured: false, at: (opts.now ?? Date.now)() };
  }

  /** The latest result; null until the first test has finished. */
  latest(): BucketSelfTest | null {
    return this.last;
  }

  /** True when the last finished test passed. False before the first one finishes. */
  ok(): boolean {
    return this.last?.ok === true;
  }

  /** Called with each new result. Returns the way to stop listening. */
  onResult(cb: (r: BucketSelfTest) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  /** False until the first test has finished (and always false for a runner with no bucket client). */
  pending(): boolean {
    return this.client !== null && this.last === null;
  }

  /** Resolves when the first result is in, or after `ms`, whichever comes first. Never rejects. */
  settled(ms: number): Promise<void> {
    if (!this.pending()) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let off: () => void = () => {};
      const timer = setTimeout(() => {
        off();
        resolve();
      }, ms);
      timer.unref?.();
      off = this.onResult(() => {
        clearTimeout(timer);
        off();
        resolve();
      });
    });
  }

  /** Tests now (once at a time) and schedules the next run. */
  retest(): Promise<BucketSelfTest> {
    const client = this.client;
    if (!client) return Promise.resolve(this.last as BucketSelfTest);
    if (this.running) return this.running;
    this.running = runBucketSelfTest(client, this.ids, this.opts.now)
      .then((r) => {
        if (!this.stopped) {
          this.last = r;
          this.opts.log?.(
            r.ok
              ? 'bucket self-test passed'
              : `bucket self-test failed: ${r.step ?? ''} ${r.code ?? ''}`.trim()
          );
          for (const cb of [...this.listeners]) {
            try {
              cb(r);
            } catch {
              // a listener must not stop the schedule
            }
          }
        }
        return r;
      })
      .finally(() => {
        this.running = null;
        this.schedule();
      });
    return this.running;
  }

  start(): void {
    if (this.stopped || !this.client) return;
    void this.retest();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
  }

  private schedule(): void {
    if (this.stopped || !this.client) return;
    if (this.timer) clearTimeout(this.timer);
    const ms = this.ok()
      ? (this.opts.healthyMs ?? HEALTHY_RETEST_MS)
      : (this.opts.failingMs ?? FAILING_RETEST_MS);
    this.timer = setTimeout(() => void this.retest(), ms);
    this.timer.unref();
  }
}
