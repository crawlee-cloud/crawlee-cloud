/** Dataset segments through the run manager: the shim takes the Actor's pushes, the uploader sends them to the host. */
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readdir, readFile, rm as rmDir, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ApifyClient } from 'apify-client';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import type { Identity } from '../src/identity.js';
import type { JobSpec } from '../src/jobSpec.js';
import { LABEL_DATASET, LABEL_EPOCH, LABEL_SEGMENTS, RunManager } from '../src/runManager.js';
import { ModeStore } from '../src/segments/modeStore.js';
import { nodeSeqOps } from '../src/segments/seqStore.js';
import { ApiShim, type ShimOptions } from '../src/shim/server.js';
import { ProxyGateway, type GatewayOptions } from '../src/proxy/gateway.js';
import { BucketClient } from '../src/bucket/client.js';
import { startFakeUploadHost, type FakeUploadHost } from './fakeApi.js';
import { startFakeS3, type FakeS3 } from './fakeS3.js';
import { FakeDocker } from './fakeDocker.js';
import { newSigner, seal } from './seal.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const DIGEST2 = `sha256:${'b'.repeat(64)}`;
const signer = newSigner();
const enc = generateKeyPairSync('x25519').privateKey;
const id: Identity = {
  apiUrl: 'http://api',
  workspaceId: 'ws1',
  runnerId: 'r1',
  signingKey: generateKeyPairSync('ed25519').privateKey,
  encryptionKey: enc,
  jobSpecSigningKey: signer.publicKey,
  enrolledAt: new Date().toISOString(),
};
const VOL = 'ccrun-run1-1-data';
const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
  v: 1,
  runId: 'run1',
  epoch: 1,
  workspaceId: 'ws1',
  runnerId: 'r1',
  issuedAt: new Date().toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  image: { ref: 'ghcr.io/acme/actor', digest: DIGEST, source: 'registry' },
  container: {
    image: `ghcr.io/acme/actor@${DIGEST}`,
    networkMode: 'bridge',
    mounts: [{ type: 'volume', source: VOL, target: '/data' }],
  },
  memoryMb: 512,
  timeoutSecs: null,
  env: {
    APIFY_TOKEN: 'tok',
    APIFY_DEFAULT_DATASET_ID: 'ds1',
    APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kvs1',
  },
  input: null,
  storageMode: 'x',
  ...over,
});
const offer = (s: JobSpec) => ({
  type: 'offer',
  runId: s.runId,
  epoch: s.epoch,
  leaseTtlMs: 180_000,
  jobSpec: seal(s, signer, enc, { runId: s.runId, epoch: s.epoch }),
});
const metamorph = (s: JobSpec, n = 1) => ({
  type: 'metamorph',
  runId: 'run1',
  epoch: 1,
  n,
  jobSpec: seal(s, signer, enc, { runId: 'run1', epoch: 1, metamorph: n }),
});
const until = async (f: () => boolean, ms = 4000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 2));
  }
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ── the rig ──

interface Opts {
  shim?: boolean;
  feature?: boolean;
  drainMs?: number;
  dataDir?: string;
  answerTimeoutMs?: number;
  keepMs?: number;
  /** A runner with no bucket client (the bucket is not configured or could not be built). */
  noBucket?: boolean;
  /** RUNNER_PRIVATE_PREVIEW=0. */
  noPreview?: boolean;
  /** Cloudflare Access service token headers on the runner's own requests. */
  access?: boolean;
}
interface Rig {
  docker: FakeDocker;
  host: FakeUploadHost;
  dataDir: string;
  /** What this process sent, in order, as short event names (plus the raw frames in `sent`). */
  events: string[];
  sent: Array<Record<string, unknown>>;
  logs: string[];
  /** Everything the plain upload route of the fake API received (forward mode). */
  posts: string[];
  shims: ApiShim[];
  link: { connected: boolean; feature: boolean; preview: boolean };
  /** The runner's own bucket (linked and private runs write here) and the client the run manager gets for it. */
  s3: FakeS3;
  /** Every request the run manager made with its own fetch (the preview, in these tests). */
  fetches: Array<{ url: string; init: RequestInit }>;
  /** The status the preview PUT is answered with. */
  previewStatus: number;
  /** How many times the run manager asked for the bucket to be tested again. */
  retests: { n: number };
  /** Added to the run manager's clock (ms); the retest rate limit counts on it. */
  skew: { ms: number };
  /** The retest answers when this resolves (a retest still running). */
  retestGate: Promise<void> | null;
  /** Do not deliver segment_report frames to the host (the runner stops before they arrive). */
  holdReports: boolean;
  /** Makes the next shims fail to start (a restore that throws). */
  shimFails?: boolean;
  /** Delay for the next `segment_reported` answers, in ms. */
  reportDelay: { ms: number; drop?: boolean };
  rm: RunManager;
  make(o?: Opts): RunManager;
  client(): ApifyClient;
  start(s?: JobSpec): Promise<void>;
  statuses(): unknown[];
}

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const c of cleanup.splice(0).reverse()) await c().catch(() => {});
});

async function fakeApi(posts: string[]): Promise<string> {
  const server: Server = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      posts.push(`${req.method} ${req.url}`);
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ data: {} }));
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  cleanup.push(async () => {
    server.closeAllConnections();
    await new Promise((r) => server.close(r));
  });
  return `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
}

async function rig(o: Opts = {}): Promise<Rig> {
  const host = await startFakeUploadHost(() => Date.now());
  cleanup.push(() => host.close());
  const dataDir = o.dataDir ?? (await mkdtemp(join(tmpdir(), 'seg-e2e-')));
  if (!o.dataDir) cleanup.push(() => rmDir(dataDir, { recursive: true, force: true }));
  const posts: string[] = [];
  const apiUrl = await fakeApi(posts);
  const s3 = await startFakeS3('my-bucket');
  cleanup.push(() => s3.close());
  host.bucketHas = (key) => s3.objects.has(key);
  const docker = new FakeDocker();
  docker.pullResult = (ref) => ({ id: 'sha256:img', repoDigests: [ref], repoTags: [] });
  const r = {
    docker,
    host,
    dataDir,
    events: [] as string[],
    sent: [] as Array<Record<string, unknown>>,
    logs: [] as string[],
    posts,
    shims: [] as ApiShim[],
    link: { connected: true, feature: o.feature ?? true, preview: true },
    s3,
    fetches: [] as Array<{ url: string; init: RequestInit }>,
    previewStatus: 200,
    retests: { n: 0 },
    skew: { ms: 0 },
    retestGate: null,
    holdReports: false,
    reportDelay: { ms: 0 },
  } as unknown as Rig;
  const current: { rm: RunManager | null } = { rm: null };
  host.reply = (m) => {
    if (m.type === 'segment_reported' && r.reportDelay.drop) return;
    const deliver = () => {
      r.events.push(`recv ${String(m.type)}`);
      current.rm?.onUploadFrame(m);
    };
    if (m.type === 'segment_reported' && r.reportDelay.ms > 0)
      setTimeout(deliver, r.reportDelay.ms);
    else deliver();
  };
  const cfgFor = (x: Opts) =>
    loadConfig({
      RUNNER_API_URL: apiUrl,
      RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*',
      RUNNER_MEMORY_MB: '1024',
      RUNNER_SLOTS: '2',
      RUNNER_DATA_DIR: dataDir,
      RUNNER_BUCKET_ENDPOINT: s3.endpoint,
      RUNNER_BUCKET_NAME: 'my-bucket',
      RUNNER_BUCKET_ACCESS_KEY_ID: 'fake-key-id',
      RUNNER_BUCKET_SECRET_ACCESS_KEY: 'fake-secret-for-tests-only',
      ...(x.shim === false ? {} : { RUNNER_API_SHIM: '1' }),
      ...(x.shim === false ? { RUNNER_API_SHIM: '0' } : {}),
      ...(x.noPreview ? { RUNNER_PRIVATE_PREVIEW: '0' } : {}),
      ...(x.access
        ? { CF_ACCESS_CLIENT_ID: 'access-id-xyz', CF_ACCESS_CLIENT_SECRET: 'access-secret-xyz' }
        : {}),
    });
  r.make = (x: Opts = o) => {
    const gw = (g: GatewayOptions) => new ProxyGateway({ ...g, host: '127.0.0.1' });
    const cfg = cfgFor(x);
    const bucketClient = x.noBucket ? undefined : new BucketClient(cfg.bucket);
    if (bucketClient) cleanup.push(() => Promise.resolve(bucketClient.destroy()));
    const rm = new RunManager(
      cfg,
      id,
      docker,
      (m) => {
        r.sent.push(m);
        if (m.type === 'run_status') r.events.push(`run_status ${String(m.status)}`);
        if (m.type === 'segment_upload' || m.type === 'segment_report') {
          r.events.push(`send ${String(m.type)}`);
          if (!(m.type === 'segment_report' && r.holdReports)) host.handle(m);
        }
      },
      {
        log: (m) => r.logs.push(m),
        bucket: {
          ok: () => true,
          retest: () => {
            r.retests.n++;
            return r.retestGate ?? Promise.resolve();
          },
        },
        now: () => Date.now() + r.skew.ms,
        ...(bucketClient ? { bucketClient } : {}),
        timing: {
          secondMs: 20,
          logFlushMs: 10,
          ackTimeoutMs: 300,
          backpressureMs: 30,
          ...(x.drainMs ? { uploadDrainMs: x.drainMs } : {}),
          ...(x.keepMs ? { keepMs: x.keepMs } : {}),
        },
        fetch: (input, init) => {
          r.fetches.push({ url: String(input), init: init ?? {} });
          return Promise.resolve(new Response(null, { status: r.previewStatus }));
        },
        proxyGateway: gw,
        apiShim: (so: ShimOptions) => {
          if (r.shimFails) throw new Error('no shim today');
          const s = new ApiShim({ ...so, host: '127.0.0.1' });
          r.shims.push(s);
          cleanup.push(() => s.close());
          return s;
        },
        inContainer: () => false,
        segmentTesting: {
          allowLoopbackHttp: true,
          answerTimeoutMs: x.answerTimeoutMs ?? 30_000,
          putTimeoutMs: 5_000,
        },
      }
    );
    rm.setLink({
      connected: () => r.link.connected,
      congested: () => false,
      canSend: (f) =>
        (r.link.feature && f === 'segment_upload') || (r.link.preview && f === 'dataset_preview'),
    });
    current.rm = rm;
    r.rm = rm;
    return rm;
  };
  r.rm = r.make(o);
  r.client = () => {
    const s = r.shims[r.shims.length - 1];
    s.setAllowedClients(['127.0.0.1']);
    return new ApifyClient({
      baseUrl: `http://127.0.0.1:${s.address?.port}`,
      token: 'tok',
      maxRetries: 0,
      timeoutSecs: 20,
    });
  };
  r.statuses = () => r.sent.filter((m) => m.type === 'run_status').map((m) => m.status);
  r.start = async (s = spec()) => {
    r.rm.onOffer(offer(s));
    await until(() => r.statuses().includes('RUNNING'));
    r.rm.onAck(s.runId, 1);
    await until(() => docker.calls.some((c) => c.startsWith('startContainer')));
    if (r.shims.length) await until(() => r.shims[r.shims.length - 1].address !== null);
  };
  cleanup.push(async () => r.rm.dispose());
  return r;
}

const uploads = (r: Rig) => r.sent.filter((m) => m.type === 'segment_upload');
const reports = (r: Rig) => r.sent.filter((m) => m.type === 'segment_report');
const lastStatus = (r: Rig) => r.sent.filter((m) => m.type === 'run_status').at(-1);
const seqs = (r: Rig) => uploads(r).map((f) => f.seq as number);
/** The seqs of this run count on from a start of the file's choosing: assert that each is the last plus one. */
const consecutive = (a: number[]) => a.every((v, i) => i === 0 || v === a[i - 1] + 1);
const item = (n: number) => [{ n }];

beforeEach(() => {});

describe('segment mode through the run manager', () => {
  // Must pass 1
  it('3 pushes then exit 0: upload and report per push, then SUCCEEDED after the third receipt', async () => {
    const r = await rig();
    await r.start();
    const labels = r.docker.containers.get(r.docker.first)?.req.labels ?? {};
    expect(labels[LABEL_SEGMENTS]).toBe('1');
    expect(labels[LABEL_DATASET]).toBe('ds1');
    const c = r.client();
    for (let i = 0; i < 3; i++) await c.dataset('ds1').pushItems(item(i));
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().includes('SUCCEEDED'));
    expect(r.events.filter((e) => !e.startsWith('recv segment_upload_url'))).toEqual([
      'run_status RUNNING',
      ...Array.from({ length: 3 }, () => [
        'send segment_upload',
        'send segment_report',
        'recv segment_reported',
      ]).flat(),
      'run_status SUCCEEDED',
    ]);
    expect(r.sent[0]).toMatchObject({ type: 'accept' });
    expect(seqs(r)).toHaveLength(3);
    expect(consecutive(seqs(r))).toBe(true);
    expect(r.host.stored.size).toBe(3);
  });

  // Must pass 2
  it('a host that answers a report 2 s late still gets its receipt before the terminal status', async () => {
    const r = await rig();
    await r.start();
    r.reportDelay.ms = 2000;
    const c = r.client();
    const push = c.dataset('ds1').pushItems(item(1));
    await until(() => reports(r).length === 1);
    r.docker.finish(r.docker.first, 0);
    await pause(100);
    expect(r.statuses()).not.toContain('SUCCEEDED');
    await push;
    await until(() => r.statuses().includes('SUCCEEDED'), 6000);
    const recv = r.events.indexOf('recv segment_reported');
    expect(recv).toBeGreaterThan(-1);
    expect(r.events.indexOf('run_status SUCCEEDED')).toBeGreaterThan(recv);
  }, 15_000);

  // Must pass 3
  it('feature absent: no segment frames, the push goes to the API route', async () => {
    const r = await rig({ feature: false });
    await r.start();
    expect(r.docker.containers.get(r.docker.first)?.req.labels[LABEL_SEGMENTS]).toBe('0');
    await r.client().dataset('ds1').pushItems(item(1));
    expect(r.posts.some((p) => p.startsWith('POST /v2/datasets/ds1/items'))).toBe(true);
    expect(r.sent.some((m) => String(m.type).startsWith('segment'))).toBe(false);
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().includes('SUCCEEDED'));
  });

  // Must pass 4
  it('RUNNER_API_SHIM unset: no shim and no segment mode even with the feature listed', async () => {
    const r = await rig({ shim: false });
    await r.start();
    expect(r.shims).toHaveLength(0);
    expect(r.docker.containers.get(r.docker.first)?.req.labels[LABEL_SEGMENTS]).toBe('0');
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().includes('SUCCEEDED'));
    expect(r.sent.some((m) => String(m.type).startsWith('segment'))).toBe(false);
  });

  it('a dataset id that is not plain letters and digits keeps the run in forward mode', async () => {
    const r = await rig();
    await r.start(spec({ env: { APIFY_TOKEN: 'tok', APIFY_DEFAULT_DATASET_ID: 'a/b' } }));
    expect(r.docker.containers.get(r.docker.first)?.req.labels[LABEL_SEGMENTS]).toBe('0');
  });

  // Must pass 5
  it('a runner restart after 2 reported pushes: the third push continues the seq, no stale_seq', async () => {
    const r = await rig();
    await r.start();
    const c = r.client();
    await c.dataset('ds1').pushItems(item(1));
    await c.dataset('ds1').pushItems(item(2));
    expect(r.host.mark).toBe(seqs(r)[1]);
    r.rm.dispose();
    await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    expect((await readdir(join(r.dataDir, 'uploads'))).sort()).toHaveLength(2);
    await r.client().dataset('ds1').pushItems(item(3));
    expect(seqs(r)).toHaveLength(3);
    expect(consecutive(seqs(r))).toBe(true);
    expect(r.events.some((e) => e.includes('stale'))).toBe(false);
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().includes('SUCCEEDED'));
    expect(r.logs.some((l) => l.includes('stale_seq'))).toBe(false);
  });

  // Must pass 6
  it('a restart while a push is in flight: the retry gets a fresh seq above the granted one', async () => {
    const r = await rig();
    await r.start();
    r.host.dropAnswers = 1; // the host grants seq 1 and the answer is lost
    const inflight = r.client().dataset('ds1').pushItems(item(1));
    inflight.catch(() => {});
    await until(() => uploads(r).length === 1);
    r.rm.dispose();
    await expect(inflight).rejects.toBeTruthy();
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    await r.client().dataset('ds1').pushItems(item(1)); // the client's own retry
    expect(seqs(r)).toHaveLength(2);
    expect(seqs(r)[1]).toBeGreaterThan(seqs(r)[0]);
    expect(r.logs.some((l) => l.includes('stale_seq'))).toBe(false);
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().includes('SUCCEEDED'));
  });

  // Must pass 7
  it('lease_revoked during an upload: the container is removed, no status is sent, nothing more is uploaded', async () => {
    const r = await rig();
    await r.start();
    r.host.dropAnswers = 1;
    const inflight = r.client().dataset('ds1').pushItems(item(1));
    inflight.catch(() => {});
    await until(() => uploads(r).length === 1);
    r.rm.onRevoked('run1', 1);
    await until(() => r.docker.containers.size === 0);
    await expect(inflight).rejects.toBeTruthy();
    const before = r.sent.length;
    await pause(150);
    expect(r.sent.length).toBe(before);
    expect(r.statuses()).toEqual(['RUNNING']);
    expect(reports(r)).toHaveLength(0);
  });

  // Must pass 8
  describe('the host refuses storage_limit on the last push', () => {
    const run = async (exit: number) => {
      const r = await rig();
      await r.start();
      const c = r.client();
      await c.dataset('ds1').pushItems(item(1));
      await c.dataset('ds1').pushItems(item(2));
      r.host.storageLimit = true;
      await expect(c.dataset('ds1').pushItems(item(3))).rejects.toBeTruthy();
      r.docker.finish(r.docker.first, exit);
      await until(() => r.statuses().some((s) => s === 'FAILED' || s === 'SUCCEEDED'));
      return lastStatus(r);
    };
    it('the Actor exits 1: FAILED with the container message', async () => {
      const s = await run(1);
      expect(s).toMatchObject({ status: 'FAILED' });
      expect(String(s?.statusMessage)).toBe('the container exited with code 1');
    });
    it('the Actor ignores the error and exits 0: FAILED, dataset items could not be stored', async () => {
      const s = await run(0);
      expect(s).toMatchObject({ status: 'FAILED' });
      expect(String(s?.statusMessage)).toBe('dataset items could not be stored (storage_limit)');
    });
  });

  // Must pass 9
  it('the host never answers a report: after the drain time the run is FAILED with the message', async () => {
    const r = await rig({ drainMs: 300 });
    await r.start();
    r.reportDelay.drop = true;
    const inflight = r.client().dataset('ds1').pushItems(item(1));
    inflight.catch(() => {});
    // answer the grant, drop the answer to the report
    await until(() => reports(r).length === 1);
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().some((s) => s === 'FAILED' || s === 'SUCCEEDED'), 6000);
    expect(lastStatus(r)).toMatchObject({ status: 'FAILED' });
    expect(String(lastStatus(r)?.statusMessage)).toContain('dataset items could not be stored');
  });

  // Must pass 10
  it('a push after a metamorph continues the same seq sequence on the same epoch', async () => {
    const r = await rig();
    await r.start();
    await r.client().dataset('ds1').pushItems(item(1));
    r.rm.onMetamorph(
      metamorph(
        spec({
          image: { ref: 'ghcr.io/acme/other', digest: DIGEST2, source: 'registry' },
          container: {
            image: `ghcr.io/acme/other@${DIGEST2}`,
            networkMode: 'bridge',
            mounts: [{ type: 'volume', source: VOL, target: '/data' }],
          },
          metamorph: 1,
        })
      )
    );
    await until(() => r.sent.some((m) => m.type === 'runner.metamorphed'));
    const labels = r.docker.containers.get(r.docker.first)?.req.labels ?? {};
    expect(labels[LABEL_SEGMENTS]).toBe('1');
    expect(r.shims).toHaveLength(1);
    await r.client().dataset('ds1').pushItems(item(2));
    expect(uploads(r).map((f) => f.epoch)).toEqual([1, 1]);
    expect(consecutive(seqs(r))).toBe(true);
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().includes('SUCCEEDED'));
  });

  // Must pass 11
  it('a recovered container without the segments label stays in forward mode though the host lists the feature', async () => {
    const r = await rig({ feature: false });
    await r.start();
    expect(r.docker.containers.get(r.docker.first)?.req.labels[LABEL_SEGMENTS]).toBe('0');
    r.rm.dispose();
    r.link.feature = true;
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    await r.client().dataset('ds1').pushItems(item(1));
    expect(r.posts.some((p) => p.startsWith('POST /v2/datasets/ds1/items'))).toBe(true);
    expect(r.sent.some((m) => String(m.type).startsWith('segment'))).toBe(false);
  });

  // Must pass 12
  it('upload errors reach the log as a code only: no URL, key or header value', async () => {
    const r = await rig();
    await r.start();
    r.host.refuseNext.push('invalid_grant');
    await expect(r.client().dataset('ds1').pushItems(item(1))).rejects.toBeTruthy();
    const text = r.logs.join('\n');
    expect(text).not.toContain(r.host.url);
    expect(text).not.toContain('127.0.0.1');
    expect(text).not.toContain('/put/');
    expect(text).not.toContain('ws1/datasets');
    expect(text).not.toContain('content-length');
    expect(text).toContain('invalid_grant');
  });
});

const post503 = async (r: Rig, i = r.shims.length - 1): Promise<unknown> => {
  const s = r.shims[i];
  s.setAllowedClients(['127.0.0.1']);
  const c = new ApifyClient({
    baseUrl: `http://127.0.0.1:${s.address?.port}`,
    token: 'tok',
    maxRetries: 0,
    timeoutSecs: 20,
  });
  return c
    .dataset('ds1')
    .pushItems(item(9))
    .then(
      () => 'accepted',
      (e: unknown) => e
    );
};
/** Docker never answers: whatever the run manager does to the container next, it cannot be what stops the pushes. */
const hangDocker = (r: Rig): void => {
  const hang = () => new Promise<void>(() => {});
  Object.assign(r.docker, { removeContainer: hang, killContainer: hang, stopContainer: hang });
};
const forwarded = (r: Rig) => r.posts.filter((p) => p.startsWith('POST /v2/datasets/'));
const modeFile = (r: Rig) => join(r.dataDir, 'uploads', 'run1-1.mode.json');

describe('segment mode: fix round 1', () => {
  it('forward mode writes both labels as off and empty', async () => {
    const r = await rig({ feature: false });
    await r.start();
    const labels = r.docker.containers.get(r.docker.first)?.req.labels ?? {};
    expect(labels[LABEL_SEGMENTS]).toBe('0');
    expect(labels[LABEL_DATASET]).toBe('');
  });

  it('after onRevoked a push is never forwarded to the API', async () => {
    const r = await rig();
    await r.start();
    await r.client().dataset('ds1').pushItems(item(1));
    hangDocker(r);
    r.rm.onRevoked('run1', 1);
    const out = await post503(r);
    expect(out).not.toBe('accepted');
    expect(forwarded(r)).toEqual([]);
    expect(reports(r)).toHaveLength(1);
  });

  it('a host that no longer holds the lease: its pushes stop, nothing more is sent or forwarded', async () => {
    const r = await rig();
    await r.start();
    hangDocker(r);
    r.host.refuseNext.push('not_lease_holder');
    expect(await post503(r)).not.toBe('accepted');
    const frames = r.sent.length;
    expect(await post503(r)).not.toBe('accepted');
    await pause(100);
    expect(r.sent.length).toBe(frames);
    expect(r.statuses()).toEqual(['RUNNING']);
    expect(forwarded(r)).toEqual([]);
    expect(r.logs.join('\n')).toContain('no longer holds this lease');
  });

  it('revoked during a PUT: the PUT is aborted and nothing is reported', async () => {
    const r = await rig();
    await r.start();
    let release: () => void = () => {};
    r.host.holdPut = new Promise<void>((res) => (release = res));
    const push = post503(r);
    await until(() => r.host.putStarted === 1);
    r.rm.onRevoked('run1', 1);
    await until(() => r.host.putAborted === 1);
    release();
    await push;
    await pause(100);
    expect(reports(r)).toHaveLength(0);
    expect(forwarded(r)).toEqual([]);
  });

  it('a restart with no mode record: the run keeps the label but its pushes are refused, never forwarded', async () => {
    const r = await rig();
    await r.start();
    r.rm.dispose();
    await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
    await rmDir(modeFile(r));
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    expect(await post503(r)).not.toBe('accepted');
    expect(forwarded(r)).toEqual([]);
    expect(uploads(r)).toHaveLength(0);
    expect(r.logs.join('\n')).toContain('no matching record');
  });

  it('a blocked run answers 503 to a push with another token, none, or by run id, and never forwards', async () => {
    const r = await rig();
    await r.start();
    r.rm.dispose();
    await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
    await rmDir(modeFile(r));
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    const s = r.shims[1];
    s.setAllowedClients(['127.0.0.1']);
    const base = `http://127.0.0.1:${s.address?.port}`;
    for (const [path, auth] of [
      ['/v2/datasets/ds1/items', 'Bearer other'],
      ['/v2/datasets/ds1/items', ''],
      ['/v2/actor-runs/run1/dataset/items', 'Bearer tok'],
      ['/v2/acts/a~b/runs/last/dataset/items', 'Bearer tok'],
    ] as const) {
      const res = await fetch(base + path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...(auth ? { authorization: auth } : {}) },
        body: '[{"a":1}]',
      });
      expect(res.status, path + auth).toBe(503);
    }
    expect(forwarded(r)).toEqual([]);
    expect(r.posts.filter((p) => p.startsWith('POST'))).toEqual([]);
    expect(uploads(r)).toHaveLength(0);
  });

  it('forget while the seq write-ahead is in flight leaves no seq file behind', async () => {
    const r = await rig();
    await r.start();
    const realWrite = nodeSeqOps.writeFile;
    let open: () => void = () => {};
    const gate = new Promise<void>((res) => (open = res));
    let entered = false;
    // the first write of the seq file is held: the removal runs while the write-ahead is under way
    nodeSeqOps.writeFile = async (file, data) => {
      if (file.includes('run1-1.json')) {
        entered = true;
        await gate;
      }
      return realWrite(file, data);
    };
    try {
      const push = r
        .client()
        .dataset('ds1')
        .pushItems(item(1))
        .catch(() => {});
      await until(() => entered);
      r.rm.onRevoked('run1', 1);
      await pause(150);
      open();
      await push;
      await pause(150);
      const left = (await readdir(join(r.dataDir, 'uploads'))).filter((n) =>
        n.startsWith('run1-1')
      );
      expect(left).toEqual([]);
    } finally {
      nodeSeqOps.writeFile = realWrite;
      open();
    }
  });

  it('a restart with a record for another dataset: refused the same way', async () => {
    const r = await rig();
    await r.start();
    r.rm.dispose();
    await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
    await new ModeStore(r.dataDir, 'run1', 1).write('other');
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    expect(await post503(r)).not.toBe('accepted');
    expect(forwarded(r)).toEqual([]);
    expect(r.logs.join('\n')).toContain('no matching record');
  });

  it('a metamorph with another token or dataset is refused: spec_segments_changed', async () => {
    for (const env of [
      { APIFY_TOKEN: 'tok2', APIFY_DEFAULT_DATASET_ID: 'ds1' },
      { APIFY_TOKEN: 'tok', APIFY_DEFAULT_DATASET_ID: 'ds2' },
    ]) {
      const r = await rig();
      await r.start();
      r.rm.onMetamorph(
        metamorph(
          spec({
            env,
            image: { ref: 'ghcr.io/acme/other', digest: DIGEST2, source: 'registry' },
            container: {
              image: `ghcr.io/acme/other@${DIGEST2}`,
              networkMode: 'bridge',
              mounts: [{ type: 'volume', source: VOL, target: '/data' }],
            },
            metamorph: 1,
          })
        )
      );
      await until(() => r.statuses().includes('FAILED'));
      expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_segments_changed/);
      r.rm.dispose();
    }
  });

  it('after dispose a container exit reports nothing and starts no timer', async () => {
    const r = await rig();
    await r.start();
    r.rm.dispose();
    const n = r.sent.length;
    r.docker.finish(r.docker.first, 0);
    await pause(200);
    expect(r.sent.length).toBe(n);
    expect(r.statuses()).toEqual(['RUNNING']);
  });

  it('storage_limit is sticky: a later push that succeeds does not clear it', async () => {
    const r = await rig();
    await r.start();
    r.host.storageLimit = true;
    expect(await post503(r)).not.toBe('accepted');
    r.host.storageLimit = false;
    await r.client().dataset('ds1').pushItems(item(2));
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().some((s) => s === 'FAILED' || s === 'SUCCEEDED'));
    expect(lastStatus(r)).toMatchObject({ status: 'FAILED' });
    expect(String(lastStatus(r)?.statusMessage)).toBe(
      'dataset items could not be stored (storage_limit)'
    );
  });

  it('forget removes the seq file and the mode file of an exited recovered container', async () => {
    const r = await rig({ keepMs: 150 });
    await r.start();
    await r.client().dataset('ds1').pushItems(item(1));
    expect((await readdir(join(r.dataDir, 'uploads'))).sort()).toHaveLength(2);
    r.rm.dispose();
    await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
    r.docker.finish(r.docker.first, 0);
    r.make();
    expect(await r.rm.recover()).toBe(1);
    const end = Date.now() + 4000;
    while ((await readdir(join(r.dataDir, 'uploads'))).length > 0) {
      if (Date.now() > end) throw new Error('files not removed');
      await pause(20);
    }
  });

  it('two runs uploading at once: each run gets only its own frames and receipts', async () => {
    const r = await rig();
    r.host.perRunMarks = true;
    await r.start();
    await r.client().dataset('ds1').pushItems(item(0));
    // the seq of a run starts at the second of its first push: keep the two runs' seqs apart
    await pause(3100);
    const s2 = spec({
      runId: 'run2',
      container: {
        image: `ghcr.io/acme/actor@${DIGEST}`,
        networkMode: 'bridge',
        mounts: [{ type: 'volume', source: 'ccrun-run2-1-data', target: '/data' }],
      },
    });
    r.rm.onOffer(offer(s2));
    await until(() => r.sent.some((m) => m.runId === 'run2' && m.status === 'RUNNING'));
    r.rm.onAck('run2', 1);
    await until(() => r.shims.length === 2);
    await until(() => r.shims[1].address !== null);
    const clientFor = (i: number) => {
      r.shims[i].setAllowedClients(['127.0.0.1']);
      return new ApifyClient({
        baseUrl: `http://127.0.0.1:${r.shims[i].address?.port}`,
        token: 'tok',
        maxRetries: 0,
        timeoutSecs: 20,
      });
    };
    const push = async (i: number, from: number) => {
      for (let n = 0; n < 3; n++)
        await clientFor(i)
          .dataset('ds1')
          .pushItems(item(from + n));
    };
    await Promise.all([push(0, 10), push(1, 20)]);
    for (const id of ['run1', 'run2']) {
      const up = uploads(r).filter((f) => f.runId === id);
      const rep = reports(r).filter((f) => f.runId === id);
      expect(up).toHaveLength(id === 'run1' ? 4 : 3);
      expect(rep).toHaveLength(up.length);
      expect(consecutive(up.map((f) => f.seq as number))).toBe(true);
      expect(rep.map((f) => f.seq)).toEqual(up.map((f) => f.seq));
      for (const f of rep) expect(String(f.key)).toContain(`/${id}/`);
    }
    expect([...r.host.stored.keys()].filter((k) => k.includes('/run2/'))).toHaveLength(3);
  });

  it('a blocked restored run: a metamorph to another dataset is refused, its pushes never forward', async () => {
    const r = await rig();
    await r.start();
    r.rm.dispose();
    await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
    await rmDir(modeFile(r));
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    r.rm.onMetamorph(
      metamorph(
        spec({
          env: { APIFY_TOKEN: 'tok', APIFY_DEFAULT_DATASET_ID: 'ds2' },
          image: { ref: 'ghcr.io/acme/other', digest: DIGEST2, source: 'registry' },
          container: {
            image: `ghcr.io/acme/other@${DIGEST2}`,
            networkMode: 'bridge',
            mounts: [{ type: 'volume', source: VOL, target: '/data' }],
          },
          metamorph: 1,
        })
      )
    );
    await until(() => r.statuses().includes('FAILED'));
    expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_segments_changed/);
    expect(forwarded(r)).toEqual([]);
  });

  it('a container labelled segments=1 with no token still gets a closed interceptor and a log line', async () => {
    const r = await rig();
    await r.start();
    r.rm.dispose();
    await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
    const c = r.docker.containers.get(r.docker.first);
    if (c?.req.env) delete c.req.env.APIFY_TOKEN;
    r.make();
    expect(await r.rm.recover()).toBe(1);
    expect(r.logs.join('\n')).toContain('no matching record');
    expect(uploads(r)).toHaveLength(0);
    expect(forwarded(r)).toEqual([]);
  });

  it('a forward-mode run whose image labels say segments=1 stays forward after a restart', async () => {
    const r = await rig({ feature: false });
    await r.start();
    const c = r.docker.containers.get(r.docker.first);
    // the daemon merges the image's labels under the run's own: the run's '0' wins, the dataset label is the image's
    expect(c?.req.labels[LABEL_SEGMENTS]).toBe('0');
    if (c) c.req.labels[LABEL_DATASET] = 'ds1';
    r.rm.dispose();
    r.link.feature = true;
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    await r.client().dataset('ds1').pushItems(item(1));
    expect(forwarded(r).length).toBeGreaterThan(0);
    expect(r.sent.some((m) => String(m.type).startsWith('segment'))).toBe(false);
  });
});

describe('storage modes through the run manager', () => {
  const other = (over: Partial<JobSpec> = {}) =>
    spec({
      image: { ref: 'ghcr.io/acme/other', digest: DIGEST2, source: 'registry' },
      container: {
        image: `ghcr.io/acme/other@${DIGEST2}`,
        networkMode: 'bridge',
        mounts: [{ type: 'volume', source: VOL, target: '/data' }],
      },
      metamorph: 1,
      ...over,
    });
  const label = (r: Rig, k: string) => r.docker.containers.get(r.docker.first)?.req.labels[k];
  const raw = async (r: Rig, path: string, token = 'tok') => {
    const s = r.shims[r.shims.length - 1];
    s.setAllowedClients(['127.0.0.1']);
    const res = await fetch(`http://127.0.0.1:${s.address?.port}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      body: '[{"a":1}]',
    });
    return res.status;
  };

  it('a private run is labelled with its storage mode, and the label is restored after a restart', async () => {
    const r = await rig();
    await r.start(spec({ storageMode: 'private' }));
    expect(label(r, 'crawlee-cloud.storage')).toBe('private');
    expect(label(r, LABEL_SEGMENTS)).toBe('1');
    r.rm.dispose();
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    await r.client().dataset('ds1').pushItems(item(1));
    await until(() => uploads(r).length === 1);
    expect(forwarded(r)).toEqual([]);
  });

  it('a private run whose link lost the feature before the begin gets 503, never a forward', async () => {
    const r = await rig();
    r.rm.onOffer(offer(spec({ storageMode: 'private' })));
    r.link.feature = false;
    await until(() => r.statuses().includes('RUNNING'));
    r.rm.onAck('run1', 1);
    await until(() => r.shims.length > 0 && r.shims[0].address !== null);
    expect(await post503(r)).not.toBe('accepted');
    expect(await raw(r, '/v2/datasets/ds1/items')).toBe(503);
    expect(forwarded(r)).toEqual([]);
    expect(uploads(r)).toHaveLength(0);
  });

  it('a private run whose mode record cannot be written gets 503, never a forward', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'seg-e2e-'));
    cleanup.push(() => rmDir(dataDir, { recursive: true, force: true }));
    await mkdir(join(dataDir, 'uploads', 'run1-1.mode.json', 'x'), { recursive: true });
    const r = await rig({ dataDir });
    await r.start(spec({ storageMode: 'private' }));
    expect(await raw(r, '/v2/datasets/ds1/items')).toBe(503);
    expect(forwarded(r)).toEqual([]);
  });

  it('the same write failure on a linked run keeps its pushes on the API path (best effort)', async () => {
    const dataDir = await mkdtemp(join(tmpdir(), 'seg-e2e-'));
    cleanup.push(() => rmDir(dataDir, { recursive: true, force: true }));
    await mkdir(join(dataDir, 'uploads', 'run1-1.mode.json', 'x'), { recursive: true });
    const r = await rig({ dataDir });
    await r.start(spec({ storageMode: 'linked' }));
    expect(await raw(r, '/v2/datasets/ds1/items')).toBe(200);
    expect(forwarded(r).length).toBeGreaterThan(0);
  });

  it('linked without segment_upload: pushes are forwarded to the API', async () => {
    const r = await rig({ feature: false });
    await r.start(spec({ storageMode: 'linked' }));
    expect(label(r, 'crawlee-cloud.storage')).toBe('linked');
    await r.client().dataset('ds1').pushItems(item(1));
    expect(forwarded(r).length).toBeGreaterThan(0);
    expect(uploads(r)).toHaveLength(0);
  });

  it('a private run answers 503 to a named dataset, another token and a run-id path, forwarding nothing', async () => {
    const r = await rig();
    await r.start(spec({ storageMode: 'private' }));
    expect(await raw(r, '/v2/datasets/named-ds/items')).toBe(503);
    expect(await raw(r, '/v2/datasets/ds1/items', 'other')).toBe(503);
    expect(await raw(r, '/v2/actor-runs/other-run/dataset/items')).toBe(503);
    expect(await raw(r, '/v2/acts/a~b/runs/last/dataset/items')).toBe(503);
    expect(forwarded(r)).toEqual([]);
    expect(r.posts.filter((p) => p.startsWith('POST'))).toEqual([]);
    // its own dataset still works
    await r.client().dataset('ds1').pushItems(item(1));
    await until(() => uploads(r).length === 1);
  });

  it('a host-storage run still forwards a push to a named dataset', async () => {
    const r = await rig();
    await r.start(spec());
    expect(await raw(r, '/v2/datasets/named-ds/items')).toBe(200);
    expect(forwarded(r).some((p) => p.includes('named-ds'))).toBe(true);
  });

  it.each([
    ['without a mode record', true],
    ['with segments=0 on the container', false],
  ])(
    'a restored private container %s stays blocked and forwards nothing',
    async (_n, dropRecord) => {
      const r = await rig();
      await r.start(spec({ storageMode: 'private' }));
      r.rm.dispose();
      await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
      if (dropRecord) await rmDir(modeFile(r));
      else {
        const c = r.docker.containers.get(r.docker.first);
        if (c) c.req.labels[LABEL_SEGMENTS] = '0';
      }
      r.make();
      expect(await r.rm.recover()).toBe(1);
      await until(() => r.shims.length === 2 && r.shims[1].address !== null);
      expect(await raw(r, '/v2/datasets/ds1/items')).toBe(503);
      expect(await raw(r, '/v2/datasets/named-ds/items')).toBe(503);
      expect(forwarded(r)).toEqual([]);
      expect(uploads(r)).toHaveLength(0);
    }
  );

  it.each([
    ['host to private', undefined, 'private'],
    ['private to host', 'private', undefined],
    ['linked to private', 'linked', 'private'],
    ['private to linked', 'private', 'linked'],
  ])('a metamorph from %s is refused: spec_storage_changed', async (_n, from, to) => {
    const r = await rig();
    await r.start(spec(from ? { storageMode: from } : {}));
    r.rm.onMetamorph(metamorph(other(to ? { storageMode: to } : {})));
    await until(() => r.statuses().includes('FAILED'));
    expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_storage_changed/);
    expect(forwarded(r)).toEqual([]);
  });

  it('a metamorph that keeps the storage mode goes through', async () => {
    const r = await rig();
    await r.start(spec({ storageMode: 'private' }));
    r.rm.onMetamorph(metamorph(other({ storageMode: 'private' })));
    await until(() => r.docker.calls.filter((c) => c.startsWith('createContainer')).length === 2);
    expect(r.statuses()).not.toContain('FAILED');
  });

  it('a recovered private run whose shim could not be restored is refused on metamorph: spec_storage_changed', async () => {
    const r = await rig();
    await r.start(spec({ storageMode: 'private' }));
    r.rm.dispose();
    r.shimFails = true;
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await pause(50);
    r.rm.onMetamorph(metamorph(other({ storageMode: 'private' })));
    await until(() => r.statuses().includes('FAILED'));
    expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_storage_changed/);
  });

  it('a restored host-storage run with no record keeps the dataset its label names, not the env one', async () => {
    const r = await rig();
    await r.start();
    r.rm.dispose();
    await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
    await rmDir(modeFile(r));
    const c = r.docker.containers.get(r.docker.first);
    if (c?.req.env) c.req.env.APIFY_DEFAULT_DATASET_ID = 'ds9';
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    expect(await raw(r, '/v2/datasets/ds1/items')).toBe(503);
    expect(forwarded(r)).toEqual([]);
  });

  it.each(['/v2/datasets/ds1/items/', '/v2//datasets/ds1/items', '/v2/datasets//ds1/items/'])(
    'a private run: %s is the same route, never forwarded',
    async (path) => {
      const r = await rig();
      await r.start(spec({ storageMode: 'private' }));
      const st = await raw(r, path);
      expect([201, 503]).toContain(st);
      expect(forwarded(r)).toEqual([]);
      expect(await raw(r, path.replace('ds1', 'named'))).toBe(503);
      expect(forwarded(r)).toEqual([]);
    }
  );
});

// ── 12d: segments written to the runner's own bucket, and the private dataset preview ──

describe('bucket writes through the run manager', () => {
  const post = async (r: Rig, body: string | Buffer, headers: Record<string, string> = {}) => {
    const s = r.shims[r.shims.length - 1];
    s.setAllowedClients(['127.0.0.1']);
    const res = await fetch(`http://127.0.0.1:${s.address?.port}/v2/datasets/ds1/items`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok', ...headers },
      body,
    });
    return { status: res.status, text: await res.text() };
  };
  const previewCalls = (r: Rig) => r.fetches.filter((f) => f.url.includes('/preview'));
  const finishOk = async (r: Rig) => {
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().includes('SUCCEEDED'));
  };
  const priv = () => spec({ storageMode: 'private' });

  it.each(['linked', 'private'] as const)(
    '%s: two pushes land in the bucket at the granted keys, plain, and none reach the grant URL',
    async (mode) => {
      const r = await rig();
      await r.start(spec({ storageMode: mode }));
      const c = r.client();
      await c.dataset('ds1').pushItems(item(1));
      await c.dataset('ds1').pushItems(item(2));
      await finishOk(r);
      const grants = [...r.host.grants.values()];
      expect(grants).toHaveLength(2);
      expect(r.s3.puts().map((p) => p.key)).toEqual(grants.map((g) => g.key));
      expect([...r.s3.objects.keys()].sort()).toEqual(grants.map((g) => g.key).sort());
      for (const p of r.s3.puts()) {
        expect(p.headers['content-encoding']).toBeUndefined();
        expect(p.headers['content-type']).toBe('application/x-ndjson');
        expect(Object.keys(p.headers).filter((h) => h.startsWith('x-amz-checksum'))).toEqual([]);
        expect(p.headers['x-amz-sdk-checksum-algorithm']).toBeUndefined();
      }
      expect(r.host.hits).toEqual([]);
      expect(reports(r)).toHaveLength(2);
      const lastReport = r.events.lastIndexOf('send segment_report');
      expect(r.events.indexOf('run_status SUCCEEDED')).toBeGreaterThan(lastReport);
      expect(forwarded0(r)).toEqual([]);
    }
  );

  it('private: one preview PUT before SUCCEEDED, with the items, the run token and the enrolled origin', async () => {
    const r = await rig();
    await r.start(priv());
    await r
      .client()
      .dataset('ds1')
      .pushItems([{ a: 1 }, { a: 2 }]);
    await r
      .client()
      .dataset('ds1')
      .pushItems([{ a: 3 }]);
    await finishOk(r);
    const calls = previewCalls(r);
    expect(calls).toHaveLength(1);
    const { url, init } = calls[0];
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/x\/datasets\/ds1\/preview$/);
    expect(init.method).toBe('PUT');
    expect(init.redirect).toBe('error');
    const h = init.headers as Record<string, string>;
    expect(h.authorization).toBe('Bearer tok');
    expect(h['content-type']).toBe('application/json');
    const body = String(init.body);
    expect(Buffer.byteLength(body)).toBeLessThanOrEqual(128 * 1024);
    expect(JSON.parse(body)).toEqual({ items: [{ a: 1 }, { a: 2 }, { a: 3 }] });
    // before the terminal status: the fetch was made while the run was still RUNNING
    expect(r.events.filter((e) => e === 'run_status SUCCEEDED')).toHaveLength(1);
  });

  it('private: the preview is sent before the terminal status is reported', async () => {
    const r = await rig();
    const order: string[] = [];
    await r.start(priv());
    const origFetches = r.fetches;
    const push = origFetches.push.bind(origFetches);
    origFetches.push = (...a) => {
      order.push(`preview(${String(r.statuses().at(-1))})`);
      return push(...a);
    };
    await r.client().dataset('ds1').pushItems(item(1));
    await finishOk(r);
    expect(order).toEqual(['preview(RUNNING)']);
  });

  it('private: 150 small items give a preview of 100', async () => {
    const r = await rig();
    await r.start(priv());
    await r
      .client()
      .dataset('ds1')
      .pushItems(Array.from({ length: 150 }, (_, n) => ({ n })));
    await finishOk(r);
    const body = JSON.parse(String(previewCalls(r)[0].init.body)) as { items: unknown[] };
    expect(body.items).toHaveLength(100);
  });

  it('private: three items of 60 KiB give a preview of 2, under 128 KiB', async () => {
    const r = await rig();
    await r.start(priv());
    const big = (n: number) => ({ n, pad: 'x'.repeat(60 * 1024) });
    await r
      .client()
      .dataset('ds1')
      .pushItems([big(0), big(1), big(2)]);
    await finishOk(r);
    const raw = String(previewCalls(r)[0].init.body);
    expect((JSON.parse(raw) as { items: unknown[] }).items).toHaveLength(2);
    expect(Buffer.byteLength(raw)).toBeLessThanOrEqual(128 * 1024);
  });

  it('private: an item that does not fit ends the preview: later small items are not added', async () => {
    const r = await rig();
    await r.start(priv());
    await r
      .client()
      .dataset('ds1')
      .pushItems([{ n: 0, pad: 'x'.repeat(100 * 1024) }]);
    await r
      .client()
      .dataset('ds1')
      .pushItems([{ n: 1, pad: 'x'.repeat(100 * 1024) }]);
    await r
      .client()
      .dataset('ds1')
      .pushItems([{ n: 2 }]);
    await finishOk(r);
    const body = JSON.parse(String(previewCalls(r)[0].init.body)) as {
      items: Array<{ n: number }>;
    };
    expect(body.items.map((i) => i.n)).toEqual([0]);
  });

  it('no dataset_preview feature: no preview call, the run still succeeds', async () => {
    const r = await rig();
    await r.start(priv());
    r.link.preview = false;
    await r.client().dataset('ds1').pushItems(item(1));
    await finishOk(r);
    expect(previewCalls(r)).toEqual([]);
  });

  it('a failing preview PUT (500) does not change the outcome and logs the status only', async () => {
    const r = await rig();
    r.previewStatus = 500;
    await r.start(priv());
    await r.client().dataset('ds1').pushItems(item(1));
    await finishOk(r);
    expect(previewCalls(r)).toHaveLength(1);
    expect(r.statuses().at(-1)).toBe('SUCCEEDED');
    const line = r.logs.find((l) => l.includes('preview'));
    expect(line).toMatch(/HTTP 500/);
    expect(r.logs.join('\n')).not.toContain('tok"');
  });

  it('a preview PUT that throws is logged without its error text and does not change the outcome', async () => {
    const r = await rig();
    await r.start(priv());
    r.fetches.push = () => {
      throw new Error('connect ECONNREFUSED http://secret.example Bearer tok');
    };
    await r.client().dataset('ds1').pushItems(item(1));
    await finishOk(r);
    expect(r.logs.join('\n')).not.toContain('secret.example');
    expect(r.logs.join('\n')).not.toContain('Bearer');
  });

  it('a private run that pushed nothing sends no preview', async () => {
    const r = await rig();
    await r.start(priv());
    await finishOk(r);
    expect(previewCalls(r)).toEqual([]);
  });

  it.each(['linked', 'host'] as const)('a %s run sends no preview', async (mode) => {
    const r = await rig();
    await r.start(mode === 'host' ? spec() : spec({ storageMode: mode }));
    await r.client().dataset('ds1').pushItems(item(1));
    await finishOk(r);
    expect(previewCalls(r)).toEqual([]);
  });

  it('the preview goes to the enrolled origin even when the spec names another API host', async () => {
    const r = await rig();
    await r.start(
      spec({
        storageMode: 'private',
        env: {
          APIFY_TOKEN: 'tok',
          APIFY_DEFAULT_DATASET_ID: 'ds1',
          APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kvs1',
          APIFY_API_BASE_URL: 'http://evil.example:9',
        },
      })
    );
    await r.client().dataset('ds1').pushItems(item(1));
    await finishOk(r);
    const calls = previewCalls(r);
    expect(calls).toHaveLength(1);
    expect(new URL(calls[0].url).hostname).toBe('127.0.0.1');
    expect(r.fetches.some((f) => f.url.includes('evil.example'))).toBe(false);
  });

  it('a preview is not sent for items that were never stored', async () => {
    const r = await rig();
    await r.start(priv());
    r.s3.always = 403;
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(403);
    r.s3.always = null;
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().length > 1 && r.statuses().at(-1) !== 'RUNNING');
    expect(previewCalls(r)).toEqual([]);
  });

  it.each(['linked', 'private'] as const)(
    '%s: a bucket 403 is permanent: the push gets 403 storage-refused (access_denied), nothing is reported, the bucket is retested',
    async (mode) => {
      const r = await rig();
      await r.start(spec({ storageMode: mode }));
      r.s3.always = 403;
      const res = await post(r, '[{"a":1}]');
      expect(res.status).toBe(403);
      expect(res.text).toContain('storage-refused');
      expect(res.text).toContain('access_denied');
      expect(reports(r)).toHaveLength(0);
      expect(r.host.hits).toEqual([]);
      expect(r.retests.n).toBeGreaterThan(0);
    }
  );

  it('a bucket that is down for a moment (503) is retried and reported', async () => {
    const r = await rig();
    await r.start(spec({ storageMode: 'linked' }));
    r.s3.overrides.push(503, 503);
    await r.client().dataset('ds1').pushItems(item(1));
    expect(r.s3.puts().map((p) => p.status)).toEqual([503, 503, 200]);
    expect(reports(r)).toHaveLength(1);
    expect(r.host.hits).toEqual([]);
  }, 20_000);

  it('a push gzip-encoded by the Actor is stored with no content-encoding on the bucket PUT', async () => {
    const r = await rig();
    await r.start(priv());
    const { gzipSync } = await import('node:zlib');
    const res = await post(r, gzipSync(Buffer.from('[{"a":1}]')), { 'content-encoding': 'gzip' });
    expect(res.status).toBe(201);
    expect(r.s3.puts()).toHaveLength(1);
    expect(r.s3.puts()[0].headers['content-encoding']).toBeUndefined();
    expect(r.s3.puts()[0].headers['content-type']).toBe('application/x-ndjson');
  });

  it.each([
    ['..', 'ws1/../x/1.jsonl.gz'],
    ['.', 'ws1/./x/1.jsonl.gz'],
    ['an empty segment', 'ws1//x/1.jsonl.gz'],
    ['a leading slash', '/ws1/x/1.jsonl.gz'],
    ['a control character', 'ws1/x/\u0001.jsonl.gz'],
    ['a backslash', 'ws1\\x/1.jsonl.gz'],
  ])(
    'a granted key with %s is refused before any request: nothing written, nothing reported',
    async (_n, key) => {
      const r = await rig();
      r.host.grantKey = key;
      await r.start(priv());
      const res = await post(r, '[{"a":1}]');
      // the protocol parser refuses the grant frame itself, so the push is answered as "not stored right now"
      expect(res.status).toBe(503);
      expect(JSON.parse(res.text)).toEqual({
        error: {
          type: 'service-unavailable',
          message: 'dataset items could not be stored right now',
        },
      });
      expect(r.s3.seen).toEqual([]);
      expect(r.host.hits).toEqual([]);
      expect(reports(r)).toHaveLength(0);
    }
  );

  it('a restarted private container keeps the bucket target and never falls back to the grant URL', async () => {
    const r = await rig();
    await r.start(priv());
    r.rm.dispose();
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    await r.client().dataset('ds1').pushItems(item(1));
    await until(() => reports(r).length === 1);
    expect(r.s3.puts()).toHaveLength(1);
    expect(r.host.hits).toEqual([]);
    expect(r.s3.puts()[0].key).toBe([...r.host.grants.values()][0].key);
  });

  it('a private run with no bucket client answers 503 and never uses the grant URL', async () => {
    const r = await rig();
    const rm = r.rm;
    rm.dispose();
    // a manager built without a bucket client
    const bare = new RunManager(
      loadConfig({
        RUNNER_API_URL: 'http://127.0.0.1:9',
        RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*',
        RUNNER_MEMORY_MB: '1024',
        RUNNER_SLOTS: '2',
        RUNNER_DATA_DIR: r.dataDir,
        RUNNER_API_SHIM: '1',
        RUNNER_BUCKET_ENDPOINT: r.s3.endpoint,
        RUNNER_BUCKET_NAME: 'my-bucket',
        RUNNER_BUCKET_ACCESS_KEY_ID: 'fake-key-id',
        RUNNER_BUCKET_SECRET_ACCESS_KEY: 'fake-secret-for-tests-only',
      }),
      id,
      r.docker,
      (m) => {
        r.sent.push(m);
      },
      {
        log: (m) => r.logs.push(m),
        bucket: { ok: () => true },
        timing: { secondMs: 20, logFlushMs: 10, ackTimeoutMs: 300 },
        fetch: () => Promise.resolve(new Response(null, { status: 200 })),
        apiShim: (so: ShimOptions) => {
          const s = new ApiShim({ ...so, host: '127.0.0.1' });
          r.shims.push(s);
          cleanup.push(() => s.close());
          return s;
        },
        inContainer: () => false,
      }
    );
    bare.setLink({
      connected: () => true,
      congested: () => false,
      canSend: (f) => f === 'segment_upload',
    });
    r.rm = bare;
    cleanup.push(async () => bare.dispose());
    await r.start(priv());
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(503);
    expect(uploads(r)).toHaveLength(0);
    expect(r.host.hits).toEqual([]);
  });

  it('a granted key outside the run layout is a local fault (invalid_grant, 503): nothing written, nothing reported', async () => {
    const r = await rig();
    r.host.grantKey = ({ seq }) => `ws9/datasets/ds1/run1/1/${seq}.jsonl.gz`;
    await r.start(priv());
    const res = await post(r, '[{"a":1}]');
    expect(res.status).toBe(503);
    expect(r.logs.join('\n')).toContain('invalid_grant');
    expect(r.logs.join('\n')).not.toContain('ws9');
    expect(r.s3.seen).toEqual([]);
    expect(reports(r)).toHaveLength(0);
  });

  // M3: the write path asks for a retest at most once a minute
  describe('retests from the write path', () => {
    it('are limited to one a minute, and allowed again after it', async () => {
      const r = await rig();
      await r.start(priv());
      r.s3.always = 403;
      for (let i = 0; i < 3; i++) expect((await post(r, '[{"a":1}]')).status).toBe(403);
      expect(r.retests.n).toBe(1);
      r.skew.ms = 59_000;
      expect((await post(r, '[{"a":1}]')).status).toBe(403);
      expect(r.retests.n).toBe(1);
      r.skew.ms = 61_000;
      expect((await post(r, '[{"a":1}]')).status).toBe(403);
      expect(r.retests.n).toBe(2);
    });

    it('join a retest that is still running, even after a minute', async () => {
      const r = await rig();
      let release = (): void => {};
      r.retestGate = new Promise<void>((res) => {
        release = res;
      });
      await r.start(priv());
      r.s3.always = 403;
      await post(r, '[{"a":1}]');
      r.skew.ms = 120_000;
      await post(r, '[{"a":1}]');
      expect(r.retests.n).toBe(1);
      release();
      await pause(10);
      r.skew.ms = 240_000;
      await post(r, '[{"a":1}]');
      expect(r.retests.n).toBe(2);
    });
  });

  // M4: a restored run without a bucket client
  describe('a restart with no bucket client', () => {
    it('a linked run goes on best effort: its pushes take the API path', async () => {
      const r = await rig();
      await r.start(spec({ storageMode: 'linked' }));
      r.rm.dispose();
      r.make({ noBucket: true });
      expect(await r.rm.recover()).toBe(1);
      await until(() => r.shims.length === 2 && r.shims[1].address !== null);
      const before = r.s3.seen.length;
      await r.client().dataset('ds1').pushItems(item(1));
      expect(forwarded0(r)).toHaveLength(1);
      expect(r.s3.seen).toHaveLength(before);
      expect(uploads(r)).toHaveLength(0);
      expect(r.logs.some((l) => l.includes('no bucket to write to'))).toBe(true);
    });

    it('a private run stays blocked: 503, nothing forwarded, nothing written', async () => {
      const r = await rig();
      await r.start(priv());
      r.rm.dispose();
      r.make({ noBucket: true });
      expect(await r.rm.recover()).toBe(1);
      await until(() => r.shims.length === 2 && r.shims[1].address !== null);
      const res = await post(r, '[{"a":1}]');
      expect(res.status).toBe(503);
      expect(forwarded0(r)).toEqual([]);
      expect(r.s3.seen).toEqual([]);
      expect(uploads(r)).toHaveLength(0);
    });
  });

  // M5: the preview of what was stored, also when the drain was not clean
  describe('the private preview and an unclean drain', () => {
    it('the host refuses the last push (storage_limit): the run fails, the preview of the stored items still goes first', async () => {
      const r = await rig();
      await r.start(priv());
      const c = r.client();
      await c.dataset('ds1').pushItems([{ a: 1 }]);
      await c.dataset('ds1').pushItems([{ a: 2 }]);
      r.host.storageLimit = true;
      await expect(c.dataset('ds1').pushItems([{ a: 3 }])).rejects.toBeTruthy();
      const order: string[] = [];
      const push = r.fetches.push.bind(r.fetches);
      r.fetches.push = (...a) => {
        order.push(`preview(${String(r.statuses().at(-1))})`);
        return push(...a);
      };
      r.docker.finish(r.docker.first, 0);
      await until(() => r.statuses().some((s) => s === 'FAILED' || s === 'SUCCEEDED'));
      expect(lastStatus(r)).toMatchObject({ status: 'FAILED' });
      expect(order).toEqual(['preview(RUNNING)']);
      const body = JSON.parse(String(previewCalls(r)[0].init.body)) as { items: unknown[] };
      expect(body.items).toEqual([{ a: 1 }, { a: 2 }]);
    });

    it('RUNNER_PRIVATE_PREVIEW=0: a private run sends no preview, whatever it pushed', async () => {
      const r = await rig({ noPreview: true });
      await r.start(priv());
      await r.client().dataset('ds1').pushItems(item(1));
      await finishOk(r);
      expect(previewCalls(r)).toEqual([]);
      expect(r.s3.puts()).toHaveLength(1);
      expect(reports(r)).toHaveLength(1);
    });
  });

  // M6
  it('a restart between the bucket PUT and the report: the retry is stored and reported once, nothing is lost', async () => {
    const r = await rig();
    await r.start(spec({ storageMode: 'linked' }));
    await r.client().dataset('ds1').pushItems(item(1));
    expect(reports(r)).toHaveLength(1);
    // the second push reaches the bucket, then the runner stops before the host sees its report
    r.holdReports = true;
    const inflight = r.client().dataset('ds1').pushItems(item(2));
    inflight.catch(() => {});
    await until(() => reports(r).length === 2);
    expect(r.s3.puts()).toHaveLength(2);
    r.rm.dispose();
    await expect(inflight).rejects.toBeTruthy();
    r.holdReports = false;
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    await r.client().dataset('ds1').pushItems(item(2)); // the client's own retry
    r.docker.finish(r.docker.first, 0);
    await until(() => r.statuses().includes('SUCCEEDED'));
    const reported = r.host.received.filter((f) => f.type === 'segment_report');
    const keys = reported.map((f) => String(f.key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(keys).toHaveLength(2);
    const { gunzipSync } = await import('node:zlib');
    const text = keys.map((k) => gunzipSync(r.s3.objects.get(k) ?? Buffer.alloc(0)).toString());
    expect(text.join('')).toContain('"n":1');
    expect(text.join('')).toContain('"n":2');
    expect(r.host.hits).toEqual([]);
  });

  it('the bucket secret, the run token and the access headers never reach a log line, a frame or the preview body', async () => {
    const r = await rig({ access: true });
    await r.start(priv());
    r.s3.overrides.push(503); // a retried write
    await r.client().dataset('ds1').pushItems(item(1));
    r.s3.always = 403; // a refused write
    await post(r, '[{"a":2}]');
    r.s3.always = null;
    r.docker.finish(r.docker.first, 0);
    // the refused push was never stored, so the run ends FAILED; the preview of the stored item goes first
    await until(() => r.statuses().some((x) => x === 'FAILED' || x === 'SUCCEEDED'));
    expect(previewCalls(r)).toHaveLength(1);
    const surface = [
      r.logs.join('\n'),
      JSON.stringify(r.sent),
      r.fetches.map((f) => `${f.url} ${String(f.init.body)}`).join('\n'),
    ].join('\n');
    for (const secret of [
      'fake-secret-for-tests-only',
      'fake-key-id',
      'access-id-xyz',
      'access-secret-xyz',
    ])
      expect(surface).not.toContain(secret);
    // the run token goes only where it belongs: the preview's Authorization header
    expect(surface).not.toContain('Bearer tok');
    expect(surface).not.toContain('"tok"');
    expect(surface).not.toMatch(/\btok\b/);
    expect(r.logs.some((l) => l.includes('/put/'))).toBe(false);
  }, 20_000);
});

/** Dataset POSTs the fake API saw (forward mode): none is expected when segments carry the push. */
function forwarded0(r: Rig): string[] {
  return r.posts.filter((p) => p.includes('/datasets/') && p.includes('/items'));
}

// ── 12e: a private run's records and INPUT go through the bucket ──

describe('private records and INPUT through the bucket', () => {
  const KV = 'kvs1';
  const kvSpec = (over: Partial<JobSpec> = {}) =>
    spec({
      env: {
        APIFY_TOKEN: 'tok',
        APIFY_DEFAULT_DATASET_ID: 'ds1',
        APIFY_DEFAULT_KEY_VALUE_STORE_ID: KV,
      },
      input: { value: '{"q":1}', contentType: 'application/json' },
      ...over,
    });
  const inputKey = (n = 'INPUT') => `ws1/key-value-stores/${KV}/records/${n}`;
  /** Every record call that reached the API: the shim's forwards and the runner's own fetches. */
  const kvPosts = (r: Rig) => [
    ...r.posts.filter((p) => p.includes('/key-value-stores/')),
    ...r.fetches
      .filter((f) => f.url.includes('/key-value-stores/'))
      .map((f) => `${String(f.init.method)} ${new URL(f.url).pathname}`),
  ];
  const offerFails = async (r: Rig, s: JobSpec) => {
    r.rm.onOffer(offer(s));
    await until(() => r.statuses().includes('RUNNING'));
    r.rm.onAck(s.runId, 1);
    await until(() => r.statuses().includes('FAILED'));
    expect(String(lastStatus(r)?.statusMessage)).toBe(
      'could not start: the input could not be stored'
    );
    expect(r.docker.calls.some((c) => c.startsWith('startContainer'))).toBe(false);
  };
  const other = (over: Partial<JobSpec> = {}) =>
    kvSpec({
      image: { ref: 'ghcr.io/acme/other', digest: DIGEST2, source: 'registry' },
      container: {
        image: `ghcr.io/acme/other@${DIGEST2}`,
        networkMode: 'bridge',
        mounts: [{ type: 'volume', source: VOL, target: '/data' }],
      },
      metamorph: 1,
      ...over,
    });

  it('private: INPUT lands in the bucket, never at the API, and the Actor reads it back', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    expect(r.s3.objects.get(inputKey())?.toString()).toBe('{"q":1}');
    expect(r.s3.types.get(inputKey())).toBe('application/json');
    expect(kvPosts(r)).toEqual([]);
    const rec = await r.client().keyValueStore(KV).getRecord('INPUT');
    expect(rec?.value).toEqual({ q: 1 });
    expect(kvPosts(r)).toEqual([]);
  });

  it('private: an Actor record write and listing stay in the bucket', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    const kv = r.client().keyValueStore(KV);
    await kv.setRecord({ key: 'OUTPUT', value: { ok: true } });
    expect(r.s3.objects.has(`ws1/key-value-stores/${KV}/records/OUTPUT`)).toBe(true);
    const keys = (await kv.listKeys()).items.map((i) => i.key).sort();
    expect(keys).toEqual(['INPUT', 'OUTPUT']);
    expect(kvPosts(r)).toEqual([]);
  });

  it('private: a metamorph INPUT goes to INPUT-METAMORPH-<n> in the bucket', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    r.rm.onMetamorph(
      metamorph(
        other({
          storageMode: 'private',
          input: { value: '{"m":2}', contentType: 'application/json' },
        })
      )
    );
    await until(() => r.s3.objects.has(inputKey('INPUT-METAMORPH-1')));
    expect(r.s3.objects.get(inputKey('INPUT-METAMORPH-1'))?.toString()).toBe('{"m":2}');
    expect(kvPosts(r)).toEqual([]);
  });

  it('linked: INPUT still goes through the API, nothing in the bucket', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'linked' }));
    expect(kvPosts(r)).toContain(`PUT /v2/key-value-stores/${KV}/records/INPUT`);
    expect(r.s3.objects.has(inputKey())).toBe(false);
  });

  it('host: INPUT still goes through the API, nothing in the bucket', async () => {
    const r = await rig();
    await r.start(kvSpec());
    expect(kvPosts(r)).toContain(`PUT /v2/key-value-stores/${KV}/records/INPUT`);
    expect(r.s3.seen).toEqual([]);
  });

  it('private: a bucket failure on INPUT fails the run before the container starts, saying nothing of the bucket', async () => {
    const r = await rig();
    r.s3.always = 403;
    await offerFails(r, kvSpec({ storageMode: 'private' }));
    expect(String(lastStatus(r)?.statusMessage)).not.toMatch(/my-bucket|ws1|403|127\.0\.0\.1/);
    expect(r.logs.join('\n')).not.toMatch(/my-bucket|403|fake-secret/);
    expect(kvPosts(r)).toEqual([]);
    expect(r.retests.n).toBeGreaterThan(0);
  });

  it.each(['..', '.', 'a/b', 'a\\b', ''])(
    'private: store id %j is declined at the offer (storage_unsupported), no bucket request, no API record call',
    async (bad) => {
      const r = await rig();
      r.rm.onOffer(
        offer(
          kvSpec({
            storageMode: 'private',
            env: {
              APIFY_TOKEN: 'tok',
              APIFY_DEFAULT_DATASET_ID: 'ds1',
              APIFY_DEFAULT_KEY_VALUE_STORE_ID: bad,
            },
          })
        )
      );
      await until(() => r.sent.some((m) => m.type === 'decline'));
      expect(r.sent.find((m) => m.type === 'decline')?.reason).toBe('storage_unsupported');
      expect(r.statuses()).not.toContain('RUNNING');
      expect(r.s3.seen).toEqual([]);
      expect(kvPosts(r)).toEqual([]);
    }
  );

  it.each([
    ['APIFY_DEFAULT_KEY_VALUE_STORE_ID', { APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kvs2' }],
    ['ACTOR_DEFAULT_KEY_VALUE_STORE_ID', { ACTOR_DEFAULT_KEY_VALUE_STORE_ID: 'kvs2' }],
  ])('a private metamorph with another %s is refused: spec_storage_changed', async (_n, env) => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    r.rm.onMetamorph(
      metamorph(other({ storageMode: 'private', env: { ...kvSpec().env, ...env } }))
    );
    await until(() => r.statuses().includes('FAILED'));
    expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_storage_changed/);
    expect(r.docker.calls.filter((c) => c.startsWith('createContainer'))).toHaveLength(1);
  });

  it('a private metamorph that keeps the store id (ACTOR_ form equal too) goes through', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    r.rm.onMetamorph(
      metamorph(
        other({
          storageMode: 'private',
          env: { ...kvSpec().env, ACTOR_DEFAULT_KEY_VALUE_STORE_ID: KV },
        })
      )
    );
    await until(() => r.docker.calls.filter((c) => c.startsWith('createContainer')).length === 2);
    expect(r.statuses()).not.toContain('FAILED');
  });

  it('a recovered private run refuses a metamorph with another store id, and accepts its own', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    r.rm.dispose();
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    r.rm.onMetamorph(
      metamorph(
        other({
          storageMode: 'private',
          env: { ...kvSpec().env, APIFY_DEFAULT_KEY_VALUE_STORE_ID: 'kvs2' },
        })
      )
    );
    await until(() => r.statuses().includes('FAILED'));
    expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_storage_changed/);
  });

  it('a recovered private run accepts a metamorph that keeps its store id', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    r.rm.dispose();
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    r.rm.onMetamorph(metamorph(other({ storageMode: 'private' })));
    await until(() => r.docker.calls.filter((c) => c.startsWith('createContainer')).length === 2);
    expect(r.statuses()).not.toContain('FAILED');
  });

  it('a private metamorph with another ACTOR_DEFAULT_DATASET_ID is refused: spec_storage_changed', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    r.rm.onMetamorph(
      metamorph(
        other({
          storageMode: 'private',
          env: { ...kvSpec().env, ACTOR_DEFAULT_DATASET_ID: 'ds2' },
        })
      )
    );
    await until(() => r.statuses().includes('FAILED'));
    expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_storage_changed/);
    expect(r.docker.calls.filter((c) => c.startsWith('createContainer'))).toHaveLength(1);
  });

  it('a recovered private run refuses a metamorph with another ACTOR_DEFAULT_DATASET_ID, and accepts its own', async () => {
    for (const [id, ok] of [
      ['ds2', false],
      ['ds1', true],
    ] as const) {
      const r = await rig();
      await r.start(kvSpec({ storageMode: 'private' }));
      r.rm.dispose();
      r.make();
      expect(await r.rm.recover()).toBe(1);
      await until(() => r.shims.length === 2 && r.shims[1].address !== null);
      r.rm.onMetamorph(
        metamorph(
          other({ storageMode: 'private', env: { ...kvSpec().env, ACTOR_DEFAULT_DATASET_ID: id } })
        )
      );
      if (ok) {
        await until(
          () => r.docker.calls.filter((c) => c.startsWith('createContainer')).length === 2
        );
        expect(r.statuses()).not.toContain('FAILED');
      } else {
        await until(() => r.statuses().includes('FAILED'));
        expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_storage_changed/);
      }
    }
  });

  // a recovered run's storage mode, probed by a metamorph to the expected mode: only a run in that mode accepts it
  it.each([
    ['a baked label (linked) with no record', 'linked', 'rm', {}, 'host'],
    ['a baked label (private) with no record', 'private', 'rm', {}, 'private'],
    ['an unreadable record and a linked label', 'linked', 'bad', {}, 'private'],
    ['an unreadable record and a private label', 'private', 'bad', {}, 'private'],
    [
      'an unreadable record and a host label',
      'linked',
      'bad',
      { 'crawlee-cloud.storage': 'host' },
      'private',
    ],
    ['no record and a host label', 'linked', 'rm', { 'crawlee-cloud.storage': 'host' }, 'host'],
    ['a linked record and no label', 'linked', 'keep', { 'crawlee-cloud.storage': '' }, 'host'],
    ['a linked record and a linked label', 'linked', 'keep', {}, 'linked'],
    ['a private record and a private label', 'private', 'keep', {}, 'private'],
    [
      'a private record and a host label',
      'private',
      'keep',
      { 'crawlee-cloud.storage': 'host' },
      'private',
    ],
    [
      'a private record and a linked label',
      'private',
      'keep',
      { 'crawlee-cloud.storage': 'linked' },
      'private',
    ],
    [
      'a private record and no label',
      'private',
      'keep',
      { 'crawlee-cloud.storage': '' },
      'private',
    ],
    [
      'a linked record and a private label',
      'linked',
      'keep',
      { 'crawlee-cloud.storage': 'private' },
      'private',
    ],
    [
      'a linked record and a host label',
      'linked',
      'keep',
      { 'crawlee-cloud.storage': 'host' },
      'host',
    ],
  ] as const)(
    'recover: %s gives the mode it should (see the table)',
    async (_n, start, record, labels, want) => {
      const r = await rig();
      await r.start(kvSpec({ storageMode: start }));
      r.rm.dispose();
      const file = join(r.dataDir, 'uploads', 'run1-1.storage.json');
      expect(JSON.parse(await readFile(file, 'utf8'))).toEqual({ storage: start });
      if (record === 'rm') await rmDir(file);
      if (record === 'bad') await writeFile(file, 'not json');
      Object.assign(r.docker.containers.get(r.docker.first).req.labels, labels);
      r.make();
      expect(await r.rm.recover()).toBe(1);
      await until(() => r.shims.length === 2 && r.shims[1].address !== null);
      r.rm.onMetamorph(
        metamorph(other({ ...(want === 'host' ? {} : { storageMode: want }), env: kvSpec().env }))
      );
      await until(
        () =>
          r.docker.calls.filter((c) => c.startsWith('createContainer')).length === 2 ||
          r.statuses().includes('FAILED')
      );
      expect(r.statuses()).not.toContain('FAILED');
    }
  );

  it('recover: a container with no storage record and a private label is private, not host (it fails closed)', async () => {
    const r = await rig();
    await r.start(spec());
    r.rm.dispose();
    Object.assign(r.docker.containers.get(r.docker.first).req.labels, {
      'crawlee-cloud.storage': 'private',
    });
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await pause(100);
    r.rm.onMetamorph(metamorph(other()));
    await until(() => r.statuses().includes('FAILED'));
    expect(String(lastStatus(r)?.statusMessage)).toMatch(/spec_storage_changed/);
  });

  it('recover: a baked private label with no record answers every push 503 and forwards nothing', async () => {
    const r = await rig();
    await r.start(spec());
    r.rm.dispose();
    Object.assign(r.docker.containers.get(r.docker.first).req.labels, {
      'crawlee-cloud.storage': 'private',
    });
    r.make({ noBucket: true });
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    expect(await shimCall(r, '/v2/datasets/ds1/items')).toBe(503);
    expect(await shimCall(r, '/v2/datasets/other/items')).toBe(503);
    expect(forwarded(r)).toEqual([]);
  });

  /** One call through the newest shim, as the container. */
  const shimCall = async (r: Rig, path: string, method = 'POST', body = '[{"a":1}]') => {
    const sh = r.shims[r.shims.length - 1];
    sh.setAllowedClients(['127.0.0.1']);
    const res = await fetch(`http://127.0.0.1:${sh.address?.port}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: 'Bearer tok' },
      body,
    });
    return res.status;
  };

  it('recover: a private run whose storage record is unreadable stays private-and-blocked (PROBE1)', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    await writeFile(join(r.dataDir, 'uploads', 'run1-1.storage.json'), 'garbage');
    r.rm.dispose();
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    // its own dataset goes to the bucket (never the host); any other is refused
    expect(await shimCall(r, '/v2/datasets/other/items')).toBe(503);
    expect(forwarded(r)).toEqual([]);
    expect(kvPosts(r)).toEqual([]);
    expect(await shimCall(r, '/v2/datasets/ds1/items')).toBe(201);
    expect(forwarded(r)).toEqual([]);
  });

  it.each(['host', 'bogus'])(
    'recover: a linked run whose storage record names %j counts as unreadable: private and blocked',
    async (word) => {
      const r = await rig();
      await r.start(kvSpec({ storageMode: 'linked' }));
      await writeFile(
        join(r.dataDir, 'uploads', 'run1-1.storage.json'),
        JSON.stringify({ storage: word })
      );
      r.rm.dispose();
      r.make();
      expect(await r.rm.recover()).toBe(1);
      await until(() => r.shims.length === 2 && r.shims[1].address !== null);
      expect(await shimCall(r, '/v2/datasets/other/items')).toBe(503);
      expect(forwarded(r)).toEqual([]);
    }
  );

  it.each(['-1', '9007199254740993', '1.5', 'x'])(
    'recover: a container with epoch label %j is skipped and left alone; a valid run still recovers',
    async (bad) => {
      const r = await rig();
      await r.start();
      await pause(3100);
      const s2 = spec({
        runId: 'run2',
        container: {
          image: `ghcr.io/acme/actor@${DIGEST}`,
          networkMode: 'bridge',
          mounts: [{ type: 'volume', source: 'ccrun-run2-1-data', target: '/data' }],
        },
      });
      r.rm.onOffer(offer(s2));
      await until(() => r.sent.some((m) => m.runId === 'run2' && m.status === 'RUNNING'));
      r.rm.onAck('run2', 1);
      await until(() => r.docker.calls.filter((c) => c.startsWith('startContainer')).length === 2);
      r.rm.dispose();
      const ids = [...r.docker.containers.keys()];
      const c2 = r.docker.containers.get(ids[1]);
      if (c2) c2.req.labels[LABEL_EPOCH] = bad;
      r.make();
      await expect(r.rm.recover()).resolves.toBe(1);
      expect(r.rm.leases()).toEqual([{ runId: 'run1', epoch: 1 }]);
      expect(r.docker.calls.some((c) => c.startsWith('removeContainer'))).toBe(false);
    }
  );

  it('recover: an unreadable record with no bucket answers the record PUT 503 and forwards nothing', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    await writeFile(join(r.dataDir, 'uploads', 'run1-1.storage.json'), 'garbage');
    r.rm.dispose();
    r.make({ noBucket: true });
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    expect(await shimCall(r, '/v2/datasets/ds1/items')).toBe(503);
    expect(await shimCall(r, `/v2/key-value-stores/${KV}/records/OUT`, 'PUT', '{"s":1}')).toBe(503);
    expect(forwarded(r)).toEqual([]);
    expect(kvPosts(r)).toEqual([]);
  });

  it('a linked run started with the shim off still records its mode, and a restarted runner accepts a linked metamorph (PROBE2)', async () => {
    const r = await rig({ shim: false });
    await r.start(kvSpec({ storageMode: 'linked' }));
    expect(
      JSON.parse(await readFile(join(r.dataDir, 'uploads', 'run1-1.storage.json'), 'utf8'))
    ).toEqual({
      storage: 'linked',
    });
    r.rm.dispose();
    r.make({ shim: false });
    expect(await r.rm.recover()).toBe(1);
    await pause(100);
    r.rm.onMetamorph(metamorph(other({ storageMode: 'linked' })));
    await until(
      () =>
        r.docker.calls.filter((c) => c.startsWith('createContainer')).length === 2 ||
        r.statuses().includes('FAILED')
    );
    expect(r.statuses()).not.toContain('FAILED');
  });

  it.each(['linked', 'private'] as const)(
    'a %s run whose storage record cannot be written fails at start, with no container',
    async (mode) => {
      const dataDir = await mkdtemp(join(tmpdir(), 'seg-rec-'));
      cleanup.push(() => rmDir(dataDir, { recursive: true, force: true }));
      // a directory where the record file goes: the rename fails
      await mkdir(join(dataDir, 'uploads', 'run1-1.storage.json', 'x'), { recursive: true });
      const r = await rig({ dataDir });
      r.rm.onOffer(offer(kvSpec({ storageMode: mode })));
      await until(() => r.statuses().includes('RUNNING'));
      r.rm.onAck('run1', 1);
      await until(() => r.statuses().includes('FAILED'));
      expect(String(lastStatus(r)?.statusMessage)).toMatch(/storage mode could not be recorded/);
      expect(r.docker.calls.some((c) => c.startsWith('createContainer'))).toBe(false);
      expect(forwarded(r)).toEqual([]);
      expect(kvPosts(r)).toEqual([]);
    }
  );

  it.each(['../x', 'a/b', 'a.b', 'a\\b', '', 'x'.repeat(65)])(
    'an offer with run id %j in a bucket mode is declined and touches no file',
    async (runId) => {
      for (const mode of ['linked', 'private'] as const) {
        const r = await rig();
        r.rm.onOffer(
          offer(
            kvSpec({
              runId,
              storageMode: mode,
              container: {
                image: `ghcr.io/acme/actor@${DIGEST}`,
                networkMode: 'bridge',
                mounts: [],
              },
            })
          )
        );
        await until(() => r.sent.some((m) => m.type === 'decline'));
        expect(await readdir(r.dataDir)).toEqual([]);
        expect(r.docker.calls.some((c) => c.startsWith('createContainer'))).toBe(false);
      }
    }
  );

  // nanoid-like ids ('_' and '-' are in the stock API's alphabet)
  describe.each(['linked', 'private'] as const)('%s run with nanoid-like ids', (mode) => {
    const RID = 'aB_9-xQ_r2-Zk7_mN3-pL';
    const DS = 'dS_1-xQ_r2-Zk7_mN3-pL';
    const KVID = 'kV_1-xQ_r2-Zk7_mN3-pL';
    const nano = () =>
      kvSpec({
        runId: RID,
        storageMode: mode,
        env: {
          APIFY_TOKEN: 'tok',
          APIFY_DEFAULT_DATASET_ID: DS,
          APIFY_DEFAULT_KEY_VALUE_STORE_ID: KVID,
        },
        container: { image: `ghcr.io/acme/actor@${DIGEST}`, networkMode: 'bridge', mounts: [] },
      });

    it('starts, writes its record, and writes segments at the documented keys', async () => {
      const r = await rig();
      r.host.datasetId = DS;
      await r.start(nano());
      expect(r.statuses()).not.toContain('FAILED');
      const rec = JSON.parse(
        await readFile(join(r.dataDir, 'uploads', `${RID}-1.storage.json`), 'utf8')
      ) as { storage: string };
      expect(rec.storage).toBe(mode);
      await r.client().dataset(DS).pushItems(item(1));
      await until(() => [...r.s3.objects.keys()].some((k) => k.includes('/datasets/')));
      const keys = [...r.s3.objects.keys()].filter((k) => k.includes('/datasets/'));
      expect(keys).toHaveLength(1);
      expect(keys[0]).toMatch(new RegExp(`^ws1/datasets/${DS}/${RID}/1/[0-9]+\\.jsonl\\.gz$`));
      if (mode === 'private')
        expect(r.s3.objects.has(`ws1/key-value-stores/${KVID}/records/INPUT`)).toBe(true);
    });

    it('restores after a restart with its mode', async () => {
      const r = await rig();
      r.host.datasetId = DS;
      await r.start(nano());
      r.rm.dispose();
      await until(() => r.shims[0] && (r.shims[0] as unknown as { closed: boolean }).closed);
      r.make();
      expect(await r.rm.recover()).toBe(1);
      await until(() => r.shims.length === 2 && r.shims[1].address !== null);
      expect(r.statuses()).not.toContain('FAILED');
      await r.client().dataset(DS).pushItems(item(2));
      await until(() => [...r.s3.objects.keys()].some((k) => k.includes('/datasets/')));
      expect(forwarded(r)).toEqual([]);
    });
  });

  it('private: a run with no bucket client fails its input and never reaches the API', async () => {
    const r = await rig();
    r.make({ noBucket: true });
    await offerFails(r, kvSpec({ storageMode: 'private' }));
    expect(kvPosts(r)).toEqual([]);
  });

  it('a restored private container still serves its records from the bucket', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    r.rm.dispose();
    r.make();
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    const rec = await r.client().keyValueStore(KV).getRecord('INPUT');
    expect(rec?.value).toEqual({ q: 1 });
    expect(kvPosts(r)).toEqual([]);
  });

  it('a restored private run with no bucket client answers 503 on its records and never forwards', async () => {
    const r = await rig();
    await r.start(kvSpec({ storageMode: 'private' }));
    r.rm.dispose();
    r.make({ noBucket: true });
    expect(await r.rm.recover()).toBe(1);
    await until(() => r.shims.length === 2 && r.shims[1].address !== null);
    const sh = r.shims[r.shims.length - 1];
    sh.setAllowedClients(['127.0.0.1']);
    const get = async (path: string) =>
      (
        await fetch(`http://127.0.0.1:${sh.address?.port}${path}`, {
          headers: { authorization: 'Bearer tok' },
        })
      ).status;
    expect(await get(`/v2/key-value-stores/${KV}/records/INPUT`)).toBe(503);
    expect(await get(`/v2/key-value-stores/${KV}/keys`)).toBe(503);
    expect(kvPosts(r)).toEqual([]);
  });
});
