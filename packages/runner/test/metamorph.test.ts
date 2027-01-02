/**
 * Metamorph and reboot (queue.ts superviseRunContainers, createReplaceHandler;
 * docker.ts executeRun's replacement handling). The API records the request
 * on the run row and publishes run:metamorph / run:reboot; the runner stops
 * the container, reads the run's new state and starts the next container in
 * the same run, with the same deadline.
 *
 * Docker and Redis are mocked: executeRun drives a fake dockerode container.
 */
import { describe, it, expect, vi, beforeEach } from 'vitest';
import type { RunContainerState, RunResultLike } from '../src/queue.js';

const dockerState = vi.hoisted(() => ({
  created: [] as Array<Record<string, unknown>>,
  /** Resolves the current container's wait(). */
  exit: null,
  onStart: null,
}));

vi.mock('dockerode', () => {
  class FakeDocker {
    modem = {};
    getImage() {
      return {
        inspect: () => Promise.resolve({ Id: 'sha256:local' }),
        tag: () => Promise.resolve(),
      };
    }
    createContainer(opts: Record<string, unknown>) {
      dockerState.created.push(opts);
      const listeners: Record<string, Array<() => void>> = {};
      const container = {
        id: `c${String(dockerState.created.length)}`,
        attach: () =>
          Promise.resolve({
            on: (event: string, fn: () => void) => {
              (listeners[event] ??= []).push(fn);
            },
          }),
        start: () => {
          dockerState.onStart?.();
          return Promise.resolve();
        },
        wait: () =>
          new Promise<{ StatusCode: number }>((resolve) => {
            dockerState.exit = (code) => {
              resolve({ StatusCode: code });
              listeners.end?.forEach((fn) => fn());
            };
          }),
        stats: () => Promise.resolve({}),
        inspect: () => Promise.resolve({ State: { OOMKilled: false } }),
        stop: () => Promise.resolve(),
        remove: () => Promise.resolve(),
      };
      return Promise.resolve(container);
    }
  }
  return { default: FakeDocker };
});

const logLines = vi.hoisted(() => [] as Array<{ level: string; message: string }>);
vi.mock('ioredis', () => {
  class FakeRedis {
    on() {
      return this;
    }
    rpush(_key: string, entry: string) {
      logLines.push(JSON.parse(entry) as { level: string; message: string });
      return Promise.resolve(1);
    }
    expire() {
      return Promise.resolve(1);
    }
    pipeline() {
      return { rpush() {}, ltrim() {}, expire() {}, publish() {}, exec: () => Promise.resolve([]) };
    }
  }
  return { Redis: FakeRedis, default: FakeRedis };
});

const { executeRun, buildActorEnv } = await import('../src/docker.js');
const {
  superviseRunContainers,
  createReplaceHandler,
  containerStateFromRow,
  sameContainerState,
  previousActorIds,
} = await import('../src/queue.js');

const state = (over: Partial<RunContainerState> = {}): RunContainerState => ({
  status: 'RUNNING',
  actorId: 'actor-a',
  inputKey: 'INPUT',
  metamorphCount: 0,
  rebootCount: 0,
  ...over,
});

const result = (over: Partial<RunResultLike> = {}): RunResultLike => ({
  exitCode: 0,
  startedAt: new Date(1_000),
  finishedAt: new Date(2_000),
  oomKilled: false,
  peakMemoryMb: null,
  containerStartedAt: new Date(1_000),
  timedOut: false,
  ...over,
});

/** A supervise harness: `starts` are answered in order, `reads` likewise. */
function harness(opts: {
  starts: Array<RunResultLike | Error>;
  reads: Array<RunContainerState | null>;
  timeoutSecs?: number;
  now?: () => number;
  aborted?: () => boolean;
}) {
  let replaceRequested = false;
  const started: Array<{ state: RunContainerState; timeoutSecs: number }> = [];
  const logs: string[] = [];
  const starts = [...opts.starts];
  const reads = [...opts.reads];
  const run = superviseRunContainers({
    runId: 'run-1',
    initial: state(),
    timeoutSecs: opts.timeoutSecs ?? 3600,
    start: (s, timeoutSecs) => {
      started.push({ state: s, timeoutSecs });
      const next = starts.shift();
      if (!next) throw new Error('unexpected start');
      if (next instanceof Error) return Promise.reject(next);
      return Promise.resolve(next);
    },
    readState: () => Promise.resolve(reads.length > 0 ? reads.shift() : null),
    isAborted: opts.aborted ?? (() => false),
    isReplaceRequested: () => replaceRequested,
    clearReplaceRequested: () => {
      replaceRequested = false;
    },
    log: (_level, message) => {
      logs.push(message);
      return Promise.resolve();
    },
    now: opts.now ?? (() => 2_000),
  });
  return {
    run,
    started,
    logs,
    request: () => {
      replaceRequested = true;
    },
  };
}

describe('superviseRunContainers', () => {
  it('runs one container when nothing is requested', async () => {
    const h = harness({ starts: [result()], reads: [state()] });
    const out = await h.run;
    expect(h.started).toHaveLength(1);
    expect(out.exitCode).toBe(0);
  });

  it('metamorph: starts the target actor with its input key and what is left of the timeout', async () => {
    const h = harness({
      starts: [
        result({ exitCode: 143, containerStartedAt: new Date(10_000), peakMemoryMb: 300 }),
        result({ exitCode: 0, startedAt: new Date(70_000), peakMemoryMb: 200 }),
      ],
      reads: [
        state({ actorId: 'actor-b', inputKey: 'INPUT-METAMORPH-1', metamorphCount: 1 }),
        state({ actorId: 'actor-b', inputKey: 'INPUT-METAMORPH-1', metamorphCount: 1 }),
      ],
      timeoutSecs: 100,
      now: () => 70_000,
    });
    const out = await h.run;
    expect(h.started.map((s) => s.state.actorId)).toEqual(['actor-a', 'actor-b']);
    expect(h.started[1].state.inputKey).toBe('INPUT-METAMORPH-1');
    // deadline = first container start (10 s) + 100 s; now is 70 s → 40 s left
    expect(h.started[1].timeoutSecs).toBe(40);
    // the old container's exit is not the run's: the last container's is
    expect(out.exitCode).toBe(0);
    expect(out.startedAt).toEqual(new Date(1_000));
    expect(out.peakMemoryMb).toBe(300);
    expect(h.logs).toContain('Metamorph: starting Actor actor-b (input key INPUT-METAMORPH-1)');
  });

  it('reboot: starts the same actor again', async () => {
    const h = harness({
      starts: [result({ exitCode: 143 }), result({ exitCode: 1 })],
      reads: [state({ rebootCount: 1 }), state({ rebootCount: 1 })],
    });
    const out = await h.run;
    expect(h.started.map((s) => s.state)).toEqual([state(), state({ rebootCount: 1 })]);
    expect(out.exitCode).toBe(1);
    expect(h.logs).toContain('Reboot: starting the container again');
  });

  it('starts a container again when a request kept it from starting but its change was already read', async () => {
    const h = harness({
      starts: [result({ exitCode: 137, containerStartedAt: null }), result()],
      reads: [state(), state()],
    });
    await h.run;
    expect(h.started).toHaveLength(2);
  });

  it('ends TIMED-OUT without starting the next container when the deadline has passed', async () => {
    const h = harness({
      starts: [result({ exitCode: 143, containerStartedAt: new Date(0) })],
      reads: [state({ metamorphCount: 1, actorId: 'actor-b' })],
      timeoutSecs: 60,
      now: () => 61_000,
    });
    const out = await h.run;
    expect(h.started).toHaveLength(1);
    expect(out).toMatchObject({ exitCode: 143, timedOut: true, containerStartedAt: null });
  });

  it('does not swap an aborted, timed-out or no-longer-RUNNING run', async () => {
    const aborted = harness({
      starts: [result({ exitCode: 143 })],
      reads: [],
      aborted: () => true,
    });
    expect((await aborted.run).exitCode).toBe(143);
    expect(aborted.started).toHaveLength(1);

    const timedOut = harness({
      starts: [result({ exitCode: 143, timedOut: true })],
      reads: [state({ metamorphCount: 1 })],
    });
    await timedOut.run;
    expect(timedOut.started).toHaveLength(1);

    const failed = harness({
      starts: [result({ exitCode: 0 })],
      reads: [state({ status: 'FAILED', metamorphCount: 1 })],
    });
    await failed.run;
    expect(failed.started).toHaveLength(1);

    const unreadable = harness({ starts: [result()], reads: [null] });
    await unreadable.run;
    expect(unreadable.started).toHaveLength(1);
  });

  it('treats a start() failure as a replacement only while one is requested', async () => {
    const plain = harness({ starts: [new Error('no such container')], reads: [] });
    await expect(plain.run).rejects.toThrow('no such container');

    let replaceRequested = true;
    const starts: Array<RunResultLike | Error> = [new Error('no such container'), result()];
    const out = await superviseRunContainers({
      runId: 'run-1',
      initial: state(),
      timeoutSecs: 3600,
      start: () => {
        const next = starts.shift();
        return next instanceof Error ? Promise.reject(next) : Promise.resolve(next);
      },
      readState: () => Promise.resolve(state({ metamorphCount: 1, actorId: 'actor-b' })),
      isAborted: () => false,
      isReplaceRequested: () => replaceRequested,
      clearReplaceRequested: () => {
        replaceRequested = false;
      },
      log: () => Promise.resolve(),
    });
    expect(out.exitCode).toBe(0);
    expect(starts).toHaveLength(0);
  });
});

describe('createReplaceHandler', () => {
  it('ignores runs this runner does not own', async () => {
    const stop = vi.fn(() => Promise.resolve());
    const mark = vi.fn();
    await createReplaceHandler(
      () => new Set(['mine']),
      () => Promise.resolve(true),
      stop,
      mark
    )('theirs');
    expect(stop).not.toHaveBeenCalled();
    expect(mark).not.toHaveBeenCalled();
  });

  it('marks the run before stopping its container', async () => {
    const order: string[] = [];
    await createReplaceHandler(
      () => new Set(['run-1']),
      () => Promise.resolve(true),
      () => {
        order.push('stop');
        return Promise.resolve();
      },
      () => order.push('mark')
    )('run-1');
    expect(order).toEqual(['mark', 'stop']);
  });

  it('leaves the container alone when its state already includes the request', async () => {
    const stop = vi.fn(() => Promise.resolve());
    await createReplaceHandler(
      () => new Set(['run-1']),
      () => Promise.resolve(false),
      stop,
      vi.fn()
    )('run-1');
    expect(stop).not.toHaveBeenCalled();
  });

  it('stops when the state cannot be compared, and never throws', async () => {
    const mark = vi.fn();
    await expect(
      createReplaceHandler(
        () => new Set(['run-1']),
        () => Promise.reject(new Error('db down')),
        () => Promise.reject(new Error('gone')),
        mark
      )('run-1')
    ).resolves.toBeUndefined();
    expect(mark).toHaveBeenCalledWith('run-1');
  });
});

describe('container state', () => {
  const m = (inputKey?: string) => ({
    createdAt: '2027-01-01T00:00:00.000Z',
    actorId: 'actor-b',
    buildId: '',
    previousActorId: 'actor-a',
    ...(inputKey ? { inputKey } : {}),
  });

  it('keeps the input key of the latest metamorph that had input', () => {
    const row = { status: 'RUNNING', actor_id: 'actor-c', reboot_count: 2 };
    expect(containerStateFromRow({ ...row, metamorphs: [] }).inputKey).toBe('INPUT');
    expect(containerStateFromRow({ ...row, metamorphs: undefined })).toEqual(
      state({ actorId: 'actor-c', rebootCount: 2 })
    );
    expect(
      containerStateFromRow({ ...row, metamorphs: [m('INPUT-METAMORPH-1'), m()] })
    ).toMatchObject({ inputKey: 'INPUT-METAMORPH-1', metamorphCount: 2 });
  });

  it('compares only the counters', () => {
    expect(sameContainerState(state(), state({ actorId: 'x' }))).toBe(true);
    expect(sameContainerState(state(), state({ rebootCount: 1 }))).toBe(false);
    expect(sameContainerState(state(), state({ metamorphCount: 1 }))).toBe(false);
  });

  it('lists the actors a run ran before, once each', () => {
    expect(previousActorIds({ metamorphs: null })).toEqual([]);
    expect(
      previousActorIds({
        metamorphs: [m(), { ...m(), previousActorId: 'actor-b' }, m()],
      })
    ).toEqual(['actor-a', 'actor-b']);
  });

  it('sets APIFY_INPUT_KEY and ACTOR_INPUT_KEY to the given key', () => {
    const env = buildActorEnv({
      runId: 'r',
      actorId: 'a',
      apiBaseUrl: 'http://api:3000',
      token: 't',
      defaultDatasetId: 'd',
      defaultKeyValueStoreId: 'k',
      defaultRequestQueueId: 'q',
      inputKey: 'INPUT-METAMORPH-2',
    });
    expect(env.APIFY_INPUT_KEY).toBe('INPUT-METAMORPH-2');
    expect(env.ACTOR_INPUT_KEY).toBe('INPUT-METAMORPH-2');
  });
});

describe('executeRun replacement (mocked dockerode)', () => {
  beforeEach(() => {
    dockerState.created = [];
    dockerState.exit = null;
    dockerState.onStart = null;
    logLines.length = 0;
  });

  const options = {
    runId: 'run-1',
    actorId: 'actor-a',
    image: 'crawlee-cloud/actor-a:latest',
    env: { APIFY_INPUT_KEY: 'INPUT' },
    timeoutSecs: 60,
  };

  it('does not create a container when a replacement was requested during the pull', async () => {
    const out = await executeRun({ ...options, isBeingReplaced: () => true });
    expect(dockerState.created).toHaveLength(0);
    expect(out).toMatchObject({ exitCode: 137, containerStartedAt: null, timedOut: false });
    expect(logLines.at(-1)).toMatchObject({
      level: 'INFO',
      message: 'Container not started: a metamorph or reboot replaced it',
    });
  });

  it('logs a replaced container as stopped for a metamorph, not as a failure', async () => {
    let replaced = false;
    dockerState.onStart = () => {
      // The run:metamorph handler marks the run, then stops the container.
      setTimeout(() => {
        replaced = true;
        dockerState.exit?.(143);
      }, 5);
    };
    const out = await executeRun({ ...options, isBeingReplaced: () => replaced });
    expect(dockerState.created).toHaveLength(1);
    expect(out.exitCode).toBe(143);
    expect(out.containerStartedAt).toBeInstanceOf(Date);
    expect(out.timedOut).toBe(false);
    const finish = logLines.at(-1);
    expect(finish).toEqual(
      expect.objectContaining({
        level: 'INFO',
        message: 'Container stopped for a metamorph or reboot (exit code 143)',
      })
    );
    expect(logLines.some((l) => l.message.startsWith('Container finished'))).toBe(false);
  });

  it('passes the container env it is given (the next container of a metamorph)', async () => {
    dockerState.onStart = () => setTimeout(() => dockerState.exit?.(0), 5);
    await executeRun({
      ...options,
      actorId: 'actor-b',
      image: 'crawlee-cloud/actor-b:latest',
      env: { APIFY_INPUT_KEY: 'INPUT-METAMORPH-1', APIFY_ACTOR_ID: 'actor-b' },
    });
    const created = dockerState.created[0];
    expect(created.Image).toBe('crawlee-cloud/actor-b:latest');
    expect(created.Env).toEqual(['APIFY_INPUT_KEY=INPUT-METAMORPH-1', 'APIFY_ACTOR_ID=actor-b']);
    expect(created.Labels).toMatchObject({
      'crawlee-cloud.run-id': 'run-1',
      'crawlee-cloud.actor-id': 'actor-b',
    });
  });
});
