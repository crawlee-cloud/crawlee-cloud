import { createServer, type Server } from 'node:http';
import {
  createServer as createTcp,
  type AddressInfo,
  type Server as TcpServer,
  type Socket,
} from 'node:net';
import { segmentKey } from '@crawlee-cloud/runner-protocol';
import type * as RunnerProtocol from '@crawlee-cloud/runner-protocol';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeSegment, type EncodedSegment } from '../src/segments/format.js';
import { putSegment, type PutRequest, type PutResult } from '../src/segments/put.js';
import { SeqStore, type SeqStoreOps } from '../src/segments/seqStore.js';
import { BucketError } from '../src/bucket/client.js';
import { SegmentUploader, type BucketTarget } from '../src/segments/uploader.js';
import { startFakeUploadHost, type FakeUploadHost } from './fakeApi.js';

// A real report cannot exceed the protocol frame cap (its block count is bounded), so the clamp is exercised by
// lowering the protocol constant for one test.
const protoCap = vi.hoisted(() => ({ v: 0 }));
vi.mock('@crawlee-cloud/runner-protocol', async (orig) => {
  const m = await orig<RunnerProtocol>();
  return {
    ...m,
    get RUNNER_FRAME_CAP_BYTES(): number {
      return protoCap.v || m.RUNNER_FRAME_CAP_BYTES;
    },
  };
});

const T0 = 1_800_000_000_000;

function memOps(
  files = new Map<string, string>(),
  log: string[] = []
): SeqStoreOps & {
  files: Map<string, string>;
  log: string[];
} {
  return {
    files,
    log,
    mkdir: async () => {},
    readFile: async (f) => files.get(f) ?? null,
    writeFile: async (f, d) => {
      log.push('write');
      files.set(f, d);
    },
    fsync: async () => {
      log.push('fsync');
    },
    fsyncDir: async () => {
      log.push('fsyncDir');
    },
    rename: async (a, b) => {
      log.push('rename');
      files.set(b, files.get(a));
      files.delete(a);
    },
    rm: async (f) => {
      files.delete(f);
    },
  };
}

interface Rig {
  host: FakeUploadHost;
  up: SegmentUploader;
  ops: ReturnType<typeof memOps>;
  sleeps: number[];
  clock: { t: number };
  puts: PutRequest[];
  seg: EncodedSegment;
  connected: { fn: () => boolean };
  putFn: { fn: (r: PutRequest) => Promise<PutResult> };
  sent: Array<Record<string, unknown>>;
  sendFails: { n: number };
}

let rigs: Rig[] = [];

async function rig(
  o: {
    ops?: ReturnType<typeof memOps>;
    runId?: string;
    seed?: number;
    hostSkewMs?: number;
    deps?: Partial<ConstructorParameters<typeof SegmentUploader>[0]>;
  } = {}
): Promise<Rig> {
  const clock = { t: T0 };
  const host = await startFakeUploadHost(() => clock.t - (o.hostSkewMs ?? 0));
  const sendFails = { n: 0 };
  const ops = o.ops ?? memOps();
  const sleeps: number[] = [];
  const connected = { fn: () => true };
  const puts: PutRequest[] = [];
  const sent: Array<Record<string, unknown>> = [];
  const real = (r: PutRequest): Promise<PutResult> =>
    putSegment(r, { allowLoopbackHttp: true, timeoutMs: 5_000 });
  const putFn = { fn: real };
  const store = new SeqStore('/data', o.runId ?? 'run1', 1, ops, () => clock.t);
  const up = new SegmentUploader({
    runId: o.runId ?? 'run1',
    epoch: 1,
    datasetId: 'ds1',
    workspaceId: 'ws1',
    store,
    allowLoopbackHttp: true,
    send: (f) => {
      if (!connected.fn()) return false;
      if (sendFails.n > 0) {
        sendFails.n--;
        return false;
      }
      sent.push(f);
      ops.log.push(`send:${String(f.type)}:${String(f.seq)}`);
      host.handle(f);
      return true;
    },
    canSend: () => connected.fn(),
    put: (r) => {
      puts.push(r);
      return putFn.fn(r);
    },
    now: () => clock.t,
    sleep: (ms, signal) =>
      new Promise((resolve) => {
        setImmediate(() => {
          if (!signal?.aborted) {
            sleeps.push(ms);
            clock.t += ms;
          }
          resolve();
        });
      }),
    ...o.deps,
  });
  host.reply = (m) => up.onFrame(m);
  const r: Rig = {
    host,
    up,
    ops,
    sleeps,
    clock,
    puts,
    seg: encodeSegment([{ a: 1 }, { b: 'two' }]),
    connected,
    putFn,
    sent,
    sendFails,
  };
  rigs.push(r);
  return r;
}

const seqsOf = (r: Rig, type = 'segment_upload'): number[] =>
  r.sent.filter((f) => f.type === type).map((f) => f.seq as number);
const setSeq = (r: Rig, seq: number): void => {
  r.ops.files.set('/data/uploads/run1-1.json', JSON.stringify({ seq }));
};

beforeEach(() => {
  rigs = [];
});
afterEach(async () => {
  for (const r of rigs) await r.host.close();
});

describe('happy path', () => {
  it('requests with the right bytes and sha, PUTs exactly content-length, reports, gets ok', async () => {
    const r = await rig();
    const out = await r.up.upload(r.seg);
    expect(out).toMatchObject({ ok: true, created: true, itemCount: 2 });
    const req = r.sent[0];
    expect(req).toMatchObject({
      type: 'segment_upload',
      runId: 'run1',
      epoch: 1,
      datasetId: 'ds1',
      bytes: r.seg.bytes.length,
      sha256: r.seg.sha256,
    });
    expect(r.sent[1]).toMatchObject({ type: 'segment_report', itemCount: 2 });
    expect(r.host.hits).toHaveLength(1);
    const names = r.host.hits[0].rawHeaders
      .filter((_, i) => i % 2 === 0)
      .map((n) => n.toLowerCase());
    expect(names.sort()).toEqual(['connection', 'content-length', 'host']);
    expect(
      r.host.stored.get(`ws1/datasets/ds1/run1/1/${seqsOf(r)[0]}.jsonl.gz`)?.equals(r.seg.bytes)
    ).toBe(true);
  });

  it('never sends a token, access headers, cookies or content-encoding on a PUT', async () => {
    const r = await rig();
    await r.up.upload(r.seg);
    for (const p of r.puts)
      for (const n of Object.keys(p.headers))
        expect([
          'authorization',
          'cookie',
          'content-encoding',
          'cf-access-client-id',
        ]).not.toContain(n.toLowerCase());
    for (const h of r.host.hits)
      for (let i = 0; i < h.rawHeaders.length; i += 2)
        expect(h.rawHeaders[i].toLowerCase()).not.toMatch(
          /authorization|cookie|encoding|cf-access/
        );
  });
});

describe('seqs', () => {
  it('stale_seq after an expired grant: a fresh seq above 5, same bytes', async () => {
    const r = await rig();
    setSeq(r, 4);
    let first = true;
    r.putFn.fn = async (req) => {
      if (first) {
        first = false;
        r.clock.t += 400_000; // past the deadline before anything is PUT
        return { kind: 'network' };
      }
      return putSegment(req, { allowLoopbackHttp: true });
    };
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    const seqs = seqsOf(r);
    expect(seqs[0]).toBe(5);
    expect(seqs[1]).toBeGreaterThan(5);
    expect(
      r.sent.filter((f) => f.type === 'segment_upload').every((f) => f.sha256 === r.seg.sha256)
    ).toBe(true);
  });

  it('a granted seq whose answer was lost: the next request is 6, never 5', async () => {
    const r = await rig();
    setSeq(r, 4);
    r.host.dropAnswers = 1;
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(seqsOf(r)).toEqual([5, 6]);
    expect(r.host.mark).toBe(6);
  });

  it('after a restart with the seq file present the first request is file seq + 1', async () => {
    const r = await rig();
    setSeq(r, 7);
    await r.up.upload(r.seg);
    expect(seqsOf(r)[0]).toBe(8);
    const ops2 = memOps(new Map(r.ops.files));
    const r2 = await rig({ ops: ops2 });
    await r2.up.upload(r2.seg);
    expect(seqsOf(r2)[0]).toBe(9);
  });

  it('with the seq file missing the seed is seconds, bumps double, no seq repeats', async () => {
    const r = await rig();
    const seed = Math.floor(T0 / 1000);
    r.host.mark = seed + 10;
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    const seqs = seqsOf(r);
    expect(seqs[0]).toBe(seed);
    expect(seqs).toEqual([seed, seed + 1, seed + 3, seed + 7, seed + 15]);
    expect(new Set(seqs).size).toBe(seqs.length);
  });

  it('goes permanent when the seq space runs out', async () => {
    const r = await rig();
    setSeq(r, 9_999_999_999);
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'seq_exhausted' });
    expect(r.sent).toHaveLength(0);
  });

  it('writes, fsyncs and renames the seq file before the frame goes out', async () => {
    const r = await rig();
    setSeq(r, 1);
    await r.up.upload(r.seg);
    const i = r.ops.log.indexOf('send:segment_upload:2');
    expect(i).toBeGreaterThan(2);
    expect(r.ops.log.slice(i - 4, i)).toEqual(['write', 'fsync', 'rename', 'fsyncDir']);
    expect(JSON.parse(r.ops.files.get('/data/uploads/run1-1.json'))).toEqual({ seq: 2 });
  });

  it('forget deletes the seq file', async () => {
    const r = await rig();
    await r.up.upload(r.seg);
    await r.up.forget();
    expect(r.ops.files.size).toBe(0);
  });
});

describe('PUT failures', () => {
  it('503 with Retry-After 5: the same URL again, then ok', async () => {
    const r = await rig();
    r.host.putOverrides.push({ status: 503, headers: { 'retry-after': '5' } });
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(r.host.hits.map((h) => h.path)[0]).toBe(r.host.hits[1].path);
    expect(r.sleeps).toContain(5_000);
    expect(seqsOf(r)).toHaveLength(1);
  });

  it('503 until past the deadline: a fresh seq', async () => {
    const r = await rig();
    for (let i = 0; i < 20; i++) r.host.putOverrides.push({ status: 503 });
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(seqsOf(r).length).toBe(2);
    expect(new Set(r.host.hits.map((h) => h.path)).size).toBe(2);
  });

  it('403: a fresh seq', async () => {
    const r = await rig();
    r.host.putOverrides.push({ status: 403 });
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(seqsOf(r)).toHaveLength(2);
  });

  it('400: exactly one fresh-seq retry, then permanent', async () => {
    const r = await rig();
    r.host.putOverrides.push({ status: 400 }, { status: 400 }, { status: 400 });
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'bad_body' });
    expect(seqsOf(r)).toHaveLength(2);
    expect(seqsOf(r, 'segment_report')).toHaveLength(0);
  });

  it('411 is permanent', async () => {
    const r = await rig();
    r.host.putOverrides.push({ status: 411 });
    expect(await r.up.upload(r.seg)).toMatchObject({
      ok: false,
      code: 'length_required',
    });
  });

  it('a corrupted body is refused 400 by the host: one retry, bad_body, never reported', async () => {
    const r = await rig();
    r.putFn.fn = (req) => {
      const body = Buffer.from(req.body);
      body[body.length - 1] = body[body.length - 1] ^ 0xff;
      return putSegment({ ...req, body }, { allowLoopbackHttp: true });
    };
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'bad_body' });
    expect(seqsOf(r, 'segment_report')).toHaveLength(0);
    expect(r.host.stored.size).toBe(0);
  });

  it('a connection reset: the same URL is retried', async () => {
    const r = await rig();
    r.host.putOverrides.push({ reset: true });
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(seqsOf(r)).toHaveLength(1);
    expect(r.host.hits).toHaveLength(2);
    expect(r.host.hits[0].path).toBe(r.host.hits[1].path);
  });

  it('409 goes on to the report', async () => {
    const r = await rig();
    r.putFn.fn = async (req) => {
      await putSegment(req, { allowLoopbackHttp: true });
      return putSegment(req, { allowLoopbackHttp: true }); // the host answers 409
    };
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(r.host.hits.map((h) => h.status)).toEqual([201, 409]);
    expect(seqsOf(r, 'segment_report')).toHaveLength(1);
  });

  it('a 307 is not followed: a fresh seq', async () => {
    const r = await rig();
    r.host.putOverrides.push({ status: 307, headers: { location: `${r.host.url}/put/999` } });
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(r.host.hits.some((h) => h.path === '/put/999')).toBe(false);
    expect(seqsOf(r)).toHaveLength(2);
  });
});

describe('refusals and the lease', () => {
  it('the lease moves after the grant: the report is refused, leaseLost, nothing more sent', async () => {
    const r = await rig();
    r.putFn.fn = async (req) => {
      const res = await putSegment(req, { allowLoopbackHttp: true });
      r.host.leaseEpoch = 2;
      return res;
    };
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, leaseLost: true });
    const n = r.sent.length;
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, leaseLost: true });
    expect(r.sent).toHaveLength(n);
  });

  it('a segment_upload refused not_lease_holder: leaseLost', async () => {
    const r = await rig();
    r.host.leaseEpoch = 2;
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, leaseLost: true });
    expect(r.host.hits).toHaveLength(0);
  });

  it('too_many_uploads backs off and retries under a fresh seq', async () => {
    const r = await rig();
    r.host.refuseNext.push('too_many_uploads', 'too_many_uploads');
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(r.sleeps.slice(0, 2)).toEqual([5_000, 10_000]);
    expect(new Set(seqsOf(r)).size).toBe(3);
  });

  it('gives up on retry-later refusals after 10 minutes with the last code', async () => {
    const r = await rig();
    for (let i = 0; i < 100; i++) r.host.refuseNext.push('storage_unavailable');
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'storage_unavailable' });
  });

  it('storage_limit and wrong_dataset are permanent at once, nothing PUT', async () => {
    const r = await rig();
    r.host.storageLimit = true;
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'storage_limit' });
    const r2 = await rig();
    r2.host.datasetId = 'other';
    expect(await r2.up.upload(r2.seg)).toEqual({ ok: false, code: 'wrong_dataset' });
    expect(r.host.hits).toHaveLength(0);
    expect(r2.host.hits).toHaveLength(0);
  });

  it('a report refused grant_expired is re-uploaded under a fresh seq', async () => {
    const r = await rig();
    r.host.refuseNext.push('', 'grant_expired');
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(seqsOf(r)).toHaveLength(2);
    expect(seqsOf(r, 'segment_report')).toHaveLength(2);
  });

  it('a lost report answer: the same report is sent again, created:false is ok', async () => {
    const r = await rig();
    r.putFn.fn = async (req) => {
      const res = await putSegment(req, { allowLoopbackHttp: true });
      r.host.dropAnswers = 1;
      return res;
    };
    const out = await r.up.upload(r.seg);
    expect(out).toMatchObject({ ok: true, created: false });
    const reports = r.sent.filter((f) => f.type === 'segment_report');
    expect(reports).toHaveLength(2);
    expect(reports[0]).toEqual(reports[1]);
  });

  it('ignores an answer for another key and waits for the right one', async () => {
    const r = await rig();
    const reply = r.host.reply;
    r.host.reply = (m) => {
      if (m.type === 'segment_reported') reply({ ...m, key: 'ws1/datasets/ds1/run1/1/1.jsonl.gz' });
      reply(m);
    };
    expect(await r.up.upload(r.seg)).toMatchObject({ ok: true, created: true });
  });

  it('drops frames with another seq, run or an unrelated error', async () => {
    const r = await rig();
    const reply = r.host.reply;
    r.host.reply = (m) => {
      reply({ type: 'error', code: 'storage_limit', runId: 'run1', seq: 123 });
      reply({ type: 'error', code: 'storage_limit', runId: 'other', seq: m.seq });
      reply({ type: 'error', code: 'storage_limit', runId: null, seq: null });
      reply(m);
    };
    expect((await r.up.upload(r.seg)).ok).toBe(true);
  });
});

describe('connection', () => {
  it('sends nothing while disconnected, resumes after, and the wait is not counted toward giving up', async () => {
    const r = await rig();
    r.connected.fn = () => r.clock.t < T0 + 1_000 || r.clock.t >= T0 + 700_000;
    r.host.refuseNext.push('too_many_uploads', 'too_many_uploads');
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(seqsOf(r).length).toBeGreaterThanOrEqual(3);
    expect(new Set(seqsOf(r)).size).toBe(seqsOf(r).length);
  });

  it('canSend false from the start: nothing is sent until it turns true', async () => {
    const r = await rig();
    r.connected.fn = () => r.clock.t >= T0 + 30_000;
    const p = r.up.upload(r.seg);
    expect((await p).ok).toBe(true);
    expect(r.sleeps.filter((s) => s === 1_000).length).toBeGreaterThanOrEqual(30);
  });

  it('a disconnect while waiting for a grant repeats the request under a fresh seq', async () => {
    const r = await rig();
    setSeq(r, 4);
    r.host.dropAnswers = 1;
    const p = r.up.upload(r.seg);
    await new Promise((res) => setImmediate(res));
    r.up.onDisconnect();
    expect((await p).ok).toBe(true);
    expect(seqsOf(r)).toEqual([5, 6]);
  });
});

describe('report size', () => {
  it('refuses a segment whose report cannot be valid', async () => {
    const r = await rig();
    const bad = { ...r.seg, blocks: [...r.seg.blocks, ...r.seg.blocks] };
    expect(await r.up.upload(bad)).toEqual({ ok: false, code: 'invalid_report' });
    expect(r.sent).toHaveLength(0);
  });
});

describe('putSegment address pinning', () => {
  const put = (url: string, o: Parameters<typeof putSegment>[1]) =>
    putSegment({ url, headers: { 'content-length': '1' }, body: Buffer.from('x') }, o);

  it.each(['127.0.0.1', '169.254.169.254', '10.0.0.1', '::1', '192.168.1.1', 'fd00::1'])(
    'refuses a name that resolves to %s',
    async (ip) => {
      expect(await put('https://cdn.example.com/x', { lookup: async () => [ip] })).toEqual({
        kind: 'refused',
      });
    }
  );

  it('refuses when any resolved address is refused', async () => {
    expect(
      await put('https://cdn.example.com/x', { lookup: async () => ['93.184.216.34', '10.0.0.1'] })
    ).toEqual({ kind: 'refused' });
  });

  it('refuses literal refused addresses and plain http', async () => {
    expect(await put('https://169.254.169.254/x', {})).toEqual({ kind: 'refused' });
    expect(await put('https://[::1]/x', {})).toEqual({ kind: 'refused' });
    expect(
      await put('http://cdn.example.com/x', { lookup: async () => ['93.184.216.34'] })
    ).toEqual({
      kind: 'refused',
    });
  });

  describe('loopback http', () => {
    let server: Server;
    let port: number;
    let lookups = 0;
    const hosts: string[] = [];
    beforeEach(async () => {
      lookups = 0;
      hosts.length = 0;
      server = createServer((req, res) => {
        hosts.push(String(req.headers.host));
        req.resume();
        req.on('end', () => res.writeHead(201).end());
      });
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      port = (server.address() as AddressInfo).port;
    });
    afterEach(async () => {
      await new Promise<void>((r) => server.close(() => r()));
    });

    it('is refused unless the runner config allows it', async () => {
      expect(await put(`http://localhost:${port}/x`, {})).toEqual({ kind: 'refused' });
      expect(await put(`http://127.0.0.1:${port}/x`, {})).toEqual({ kind: 'refused' });
    });

    it('is allowed for the literal 127.0.0.1 only with the flag', async () => {
      const r = await put(`http://127.0.0.1:${port}/x`, {
        allowLoopbackHttp: true,
        lookup: async () => {
          lookups++;
          return ['10.0.0.1'];
        },
      });
      expect(r).toMatchObject({ kind: 'status', status: 201 });
      expect(lookups).toBe(0);
      expect(hosts[0]).toBe(`127.0.0.1:${port}`);
    });

    it('refuses the name localhost even with the flag', async () => {
      expect(
        await put(`http://localhost:${port}/x`, {
          allowLoopbackHttp: true,
          lookup: async () => ['127.0.0.1'],
        })
      ).toEqual({ kind: 'refused' });
      expect(hosts).toHaveLength(0);
    });

    it('does not allow another name over http even with the flag', async () => {
      expect(
        await put(`http://evil.example.com:${port}/x`, {
          allowLoopbackHttp: true,
          lookup: async () => ['127.0.0.1'],
        })
      ).toEqual({ kind: 'refused' });
    });

    it('a name whose first answer is refused is refused on that one answer, without a second lookup', async () => {
      let n = 0;
      const r = await put('https://cdn.example.com/x', {
        lookup: async () => (++n === 1 ? ['10.0.0.1'] : ['93.184.216.34']),
      });
      expect(r).toEqual({ kind: 'refused' });
      expect(n).toBe(1);
    });
  });
});

const tick = (): Promise<void> => new Promise((res) => setImmediate(res));

describe('fix round: a report already sent is never replaced by a second upload', () => {
  it('report stored, answers lost for 8 minutes, then answered: one key, one segment_upload', async () => {
    const r = await rig();
    const orig = r.host.reply;
    r.host.reply = (m) => {
      if (m.type === 'segment_reported' && r.clock.t < T0 + 480_000) return;
      orig(m);
    };
    const out = await r.up.upload(r.seg);
    expect(out).toMatchObject({ ok: true });
    expect(seqsOf(r)).toHaveLength(1);
    expect(r.host.stored.size).toBe(1);
  });

  it('a host that never answers the report: 20 reports, then report_timeout, never a second upload', async () => {
    const r = await rig();
    const orig = r.host.reply;
    r.host.reply = (m) => {
      if (m.type === 'segment_reported') return;
      orig(m);
    };
    const out = await r.up.upload(r.seg);
    expect(out).toEqual({ ok: false, code: 'report_timeout' });
    expect(seqsOf(r)).toHaveLength(1);
    expect(seqsOf(r, 'segment_report')).toHaveLength(20);
    expect(r.host.stored.size).toBe(1);
  });

  it('19 lost report answers, then answered: stored', async () => {
    const r = await rig();
    const orig = r.host.reply;
    let lost = 0;
    r.host.reply = (m) => {
      if (m.type === 'segment_reported' && lost++ < 19) return;
      orig(m);
    };
    expect(await r.up.upload(r.seg)).toMatchObject({ ok: true });
    expect(seqsOf(r, 'segment_report')).toHaveLength(20);
  });
});

describe('fix round: a refused send is not a spin', () => {
  it('send false while canSend is true: backs off at least a second, uses few seqs', async () => {
    const r = await rig();
    r.sendFails.n = 3;
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(r.sleeps.filter((s) => s >= 1_000).length).toBeGreaterThanOrEqual(3);
    expect(Math.max(...r.sleeps)).toBeGreaterThanOrEqual(4_000);
    expect(seqsOf(r).length).toBeLessThanOrEqual(4);
  });

  it('send false for the report: backs off and sends it again', async () => {
    const r = await rig();
    let reports = 0;
    const real = r.up;
    r.sendFails.n = 0;
    r.host.reply = (m) => {
      if (m.type === 'segment_upload_url') r.sendFails.n = 2;
      if (m.type === 'segment_reported') reports++;
      real.onFrame(m);
    };
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(reports).toBe(1);
    expect(seqsOf(r)).toHaveLength(1);
    expect(r.sleeps).toContain(1_000);
    expect(r.sleeps).toContain(2_000);
  });
});

describe('fix round: putSegment ends what a slow or odd server starts', () => {
  let tcp: TcpServer;
  let port: number;
  let handler: (sock: Socket) => void;
  beforeEach(async () => {
    tcp = createTcp((sock) => {
      sock.on('error', () => {});
      handler(sock);
    });
    await new Promise<void>((r) => tcp.listen(0, '127.0.0.1', r));
    port = (tcp.address() as AddressInfo).port;
  });
  afterEach(async () => {
    await new Promise<void>((r) => tcp.close(() => r()));
  });
  const put = (timeoutMs: number): Promise<PutResult> =>
    putSegment(
      {
        url: `http://127.0.0.1:${port}/x`,
        headers: { 'content-length': '1' },
        body: Buffer.from('x'),
      },
      { allowLoopbackHttp: true, timeoutMs }
    );

  it('a server that drips header bytes is cut off at the wall-clock timeout', async () => {
    handler = (sock) => {
      sock.once('data', () => {
        let n = 0;
        const t = setInterval(() => {
          if (sock.destroyed || n++ > 30) return clearInterval(t);
          sock.write(n === 1 ? 'HTTP/1.1 200 OK\r\nX-a: b' : 'c');
        }, 200);
        sock.on('close', () => clearInterval(t));
      });
    };
    const t0 = Date.now();
    expect(await put(1_500)).toEqual({ kind: 'network' });
    expect(Date.now() - t0).toBeLessThan(2_500);
  });

  it('a 101 upgrade is a network failure and the socket is destroyed', async () => {
    let closed = false;
    handler = (sock) => {
      sock.on('close', () => (closed = true));
      sock.once('data', () => {
        sock.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: x\r\n\r\n');
      });
    };
    expect(await put(5_000)).toEqual({ kind: 'network' });
    await new Promise((res) => setTimeout(res, 50));
    expect(closed).toBe(true);
  });

  it('a connection closed without a response is a network failure', async () => {
    handler = (sock) => {
      sock.once('data', () => sock.end());
    };
    expect(await put(5_000)).toEqual({ kind: 'network' });
  });

  it('settles on the response headers without waiting for the body', async () => {
    handler = (sock) => {
      sock.once('data', () => {
        sock.write('HTTP/1.1 201 Created\r\nContent-Length: 1000000\r\n\r\nabc');
      });
    };
    const t0 = Date.now();
    expect(await put(5_000)).toMatchObject({ kind: 'status', status: 201 });
    expect(Date.now() - t0).toBeLessThan(1_000);
  });
});

describe('fix round: the PUT gets the time the grant has left', () => {
  it('after a failed attempt the second PUT is limited to what is left of the grant', async () => {
    const r = await rig();
    let n = 0;
    const real = r.putFn.fn;
    r.putFn.fn = async (req) => {
      if (n++ === 0) {
        r.clock.t += 200_000;
        return { kind: 'network' };
      }
      return real(req);
    };
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(r.puts[0].timeoutMs).toBe(120_000);
    expect(r.puts[1].timeoutMs).toBeLessThan(85_000);
    expect(r.puts[1].timeoutMs).toBeGreaterThan(0);
  });
});

describe('fix round: one budget per segment', () => {
  it('grants that are expired before the PUT finishes: backoff, then gave_up', async () => {
    const r = await rig();
    r.putFn.fn = async () => {
      r.clock.t += 400_000;
      return { kind: 'network' };
    };
    const out = await r.up.upload(r.seg);
    expect(out).toEqual({ ok: false, code: 'gave_up' });
    expect(seqsOf(r).length).toBeLessThanOrEqual(21);
    expect(r.sleeps).toContain(2_000);
  });

  it('segment_exists on every request: at most 21 seqs, backoffs capped at a minute, gave_up', async () => {
    const r = await rig();
    for (let i = 0; i < 100; i++) r.host.refuseNext.push('segment_exists');
    const out = await r.up.upload(r.seg);
    expect(out).toEqual({ ok: false, code: 'gave_up' });
    expect(seqsOf(r).length).toBeLessThanOrEqual(21);
    expect(Math.max(...r.sleeps)).toBe(60_000);
    expect(r.sleeps).toContain(1_000);
  });

  it('a PUT that never connects (name does not resolve) is given up, not retried forever', async () => {
    const r = await rig();
    r.putFn.fn = async () => ({ kind: 'network' });
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'gave_up' });
  });

  it('a host clock an hour behind still gives the grant its full life', async () => {
    const r = await rig({ hostSkewMs: 3_600_000 });
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(seqsOf(r)).toHaveLength(1);
  });

  it('a pause is not counted toward giving up on retry-later refusals', async () => {
    const r = await rig();
    r.connected.fn = () => r.clock.t < T0 + 1_000 || r.clock.t >= T0 + 705_000;
    r.host.refuseNext.push('storage_unavailable', 'storage_unavailable');
    expect((await r.up.upload(r.seg)).ok).toBe(true);
  });
});

describe('fix round: grants the host may still count', () => {
  it('8 abandoned grants, then too_many_uploads: waits for the oldest to lapse, then succeeds', async () => {
    const r = await rig();
    r.host.dropAnswers = 8;
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(Math.max(...r.sleeps)).toBeGreaterThanOrEqual(350_000);
  });

  it('segment_exists asks again under a fresh seq', async () => {
    const r = await rig();
    setSeq(r, 4);
    r.host.existingKeys.add('ws1/datasets/ds1/run1/1/5.jsonl.gz');
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(seqsOf(r)).toEqual([5, 6]);
  });
});

describe('fix round: error frames must be ours', () => {
  it('an error frame with a null runId and the pending seq is ignored', async () => {
    const r = await rig();
    setSeq(r, 4);
    r.host.dropAnswers = 1;
    const p = r.up.upload(r.seg);
    await tick();
    r.up.onFrame({ type: 'error', code: 'storage_limit', runId: null, seq: 5, message: 'x' });
    expect((await p).ok).toBe(true);
    expect(seqsOf(r)).toEqual([5, 6]);
  });
});

describe('fix round: close and storage errors', () => {
  it('close() while a grant is awaited settles closed and sends nothing more', async () => {
    const r = await rig();
    r.host.dropAnswers = 1;
    const p = r.up.upload(r.seg);
    await tick();
    r.up.close();
    expect(await p).toEqual({ ok: false, code: 'closed' });
    expect(r.sent).toHaveLength(1);
  });

  it('close() while disconnected ends the wait', async () => {
    const r = await rig();
    r.connected.fn = () => false;
    const p = r.up.upload(r.seg);
    await tick();
    await tick();
    r.up.close();
    expect(await p).toEqual({ ok: false, code: 'closed' });
    expect(r.sent).toHaveLength(0);
  });

  it('an upload after close, and an aborted signal, settle closed', async () => {
    const r = await rig();
    r.up.close();
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'closed' });
    const ac = new AbortController();
    const r2 = await rig({ deps: { signal: ac.signal } });
    ac.abort();
    expect(await r2.up.upload(r2.seg)).toEqual({ ok: false, code: 'closed' });
  });

  it('a seq store that cannot write is seq_store, not a rejection', async () => {
    const r = await rig();
    r.ops.writeFile = async () => {
      throw new Error('disk full');
    };
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'seq_store' });
    expect(r.sent).toHaveLength(0);
  });
});

describe('fix round: frame size', () => {
  it('a report over the frame cap is frame_too_large and nothing is sent', async () => {
    const r = await rig({ deps: { frameCapBytes: 100 } });
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'frame_too_large' });
    expect(r.sent).toHaveLength(0);
  });
});

describe('fix round 2', () => {
  it('a fresh uploader facing 8 grants it does not know of waits for them, then succeeds after 900 s', async () => {
    const r = await rig();
    const keep = r.host.reply;
    r.host.reply = () => {};
    for (let i = 1; i <= 8; i++)
      r.host.handle({
        type: 'segment_upload',
        runId: 'run1',
        epoch: 1,
        datasetId: 'ds1',
        seq: 1_700_000_000 + i,
        bytes: r.seg.bytes.length,
        sha256: r.seg.sha256,
      });
    r.host.reply = keep;
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(r.clock.t - T0).toBeGreaterThanOrEqual(900_000);
  });

  it('pins an https name to the one address it resolved: one lookup, one connection, name as SNI', async () => {
    let conns = 0;
    let hello = Buffer.alloc(0);
    const srv = createTcp((sock) => {
      conns++;
      sock.on('error', () => {});
      sock.once('data', (d) => {
        hello = d;
        sock.destroy();
      });
    });
    await new Promise<void>((res) => srv.listen(0, '127.0.0.1', res));
    const port = (srv.address() as AddressInfo).port;
    let lookups = 0;
    const out = await putSegment(
      {
        url: `https://pinned.example.com:${port}/x`,
        headers: { 'content-length': '1' },
        body: Buffer.from('x'),
      },
      {
        lookup: async () => {
          lookups++;
          return lookups === 1 ? ['127.0.0.1'] : ['10.0.0.1'];
        },
        isRefused: (ip) => ip !== '127.0.0.1',
        timeoutMs: 3_000,
      }
    );
    await new Promise<void>((res) => srv.close(() => res()));
    expect(out).toEqual({ kind: 'network' });
    expect(lookups).toBe(1);
    expect(conns).toBe(1);
    expect(hello.includes(Buffer.from('pinned.example.com'))).toBe(true);
  });

  it('a hung DNS lookup ends when the signal aborts', async () => {
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    const t0 = Date.now();
    const out = await putSegment(
      {
        url: 'https://slow.example.com/x',
        headers: { 'content-length': '1' },
        body: Buffer.from('x'),
        signal: ac.signal,
      },
      { lookup: () => new Promise(() => {}), dnsTimeoutMs: 5_000 }
    );
    expect(out).toEqual({ kind: 'network' });
    expect(Date.now() - t0).toBeLessThan(1_000);
  });

  it('a grant that arrives 30 s late has its deadline counted from the request', async () => {
    const r = await rig();
    const orig = r.host.reply;
    r.host.reply = (m) => {
      if (m.type === 'segment_upload_url') r.clock.t += 30_000;
      orig(m);
    };
    let n = 0;
    const real = r.putFn.fn;
    r.putFn.fn = async (req) => {
      if (n++ === 0) {
        r.clock.t += 200_000;
        return { kind: 'network' };
      }
      return real(req);
    };
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(r.puts[1].timeoutMs).toBeLessThan(30_000);
  });

  it('a resent report answered segment_conflict is a permanent segment_conflict, no second upload', async () => {
    const r = await rig();
    const orig = r.host.reply;
    let dropped = false;
    r.host.reply = (m) => {
      if (m.type === 'segment_reported' && !dropped) {
        dropped = true;
        r.host.refuseNext.push('segment_conflict');
        return;
      }
      orig(m);
    };
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'segment_conflict' });
    expect(seqsOf(r)).toHaveLength(1);
    expect(seqsOf(r, 'segment_report')).toHaveLength(2);
    expect(r.puts).toHaveLength(1);
  });

  it('a resent report answered segment_reported created:false is stored, with the receipt firstItem', async () => {
    const r = await rig();
    r.putFn.fn = async (req) => {
      const res = await putSegment(req, { allowLoopbackHttp: true });
      r.host.dropAnswers = 1;
      return res;
    };
    const out = await r.up.upload(r.seg);
    expect(out).toMatchObject({ ok: true, created: false, firstItem: 0, itemCount: 2 });
    expect(seqsOf(r)).toHaveLength(1);
  });

  it('a first report answered segment_conflict is the same permanent outcome', async () => {
    const r = await rig();
    r.host.refuseNext.push('', 'segment_conflict');
    const out = await r.up.upload(r.seg);
    expect(out).toEqual({ ok: false, code: 'segment_conflict' });
    expect(seqsOf(r)).toHaveLength(1);
    expect(seqsOf(r, 'segment_report')).toHaveLength(1);
  });

  it('frameCapBytes cannot raise the protocol cap', async () => {
    protoCap.v = 100;
    try {
      const r = await rig({ deps: { frameCapBytes: 10_000_000 } });
      expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'frame_too_large' });
      expect(r.sent).toHaveLength(0);
    } finally {
      protoCap.v = 0;
    }
  });
});

describe('the granted key must be this run own layout', () => {
  it("accepts exactly the protocol's segmentKey for the run", async () => {
    const r = await rig();
    r.host.grantKey = (g) =>
      segmentKey({ workspaceId: 'ws1', datasetId: 'ds1', runId: 'run1', epoch: 1, seq: g.seq });
    expect((await r.up.upload(r.seg)).ok).toBe(true);
  });

  const bad: Array<[string, (g: { seq: number }) => string]> = [
    ['another workspace', (g) => `ws2/datasets/ds1/run1/1/${g.seq}.jsonl.gz`],
    ['another dataset', (g) => `ws1/datasets/ds2/run1/1/${g.seq}.jsonl.gz`],
    ['another run id', (g) => `ws1/datasets/ds1/run2/1/${g.seq}.jsonl.gz`],
    ['the wrong epoch', (g) => `ws1/datasets/ds1/run1/2/${g.seq}.jsonl.gz`],
    ['seq + 1', (g) => `ws1/datasets/ds1/run1/1/${g.seq + 1}.jsonl.gz`],
    ['an older seq', (g) => `ws1/datasets/ds1/run1/1/${g.seq - 1}.jsonl.gz`],
    ['no .jsonl.gz suffix', (g) => `ws1/datasets/ds1/run1/1/${g.seq}`],
    ['an extra trailing segment', (g) => `ws1/datasets/ds1/run1/1/${g.seq}.jsonl.gz/x`],
    [
      'the self-test prefix',
      () => 'ws1/runners/rn1/self-test/0b9f1c1e-2c1d-4c7e-9a43-6a1d2f3e4b5c',
    ],
  ];
  for (const target of ['bucket', 'grant URL'] as const) {
    it.each(bad)(`${target}: %s is refused before any write, nothing reported`, async (_n, mk) => {
      const calls: string[] = [];
      const deps =
        target === 'bucket'
          ? {
              bucket: {
                put: (k: string) => {
                  calls.push(k);
                  return Promise.resolve();
                },
              },
            }
          : {};
      const r = await rig({ deps });
      r.host.grantKey = mk;
      expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'invalid_grant' });
      expect(calls).toEqual([]);
      expect(r.puts).toEqual([]);
      expect(r.host.hits).toEqual([]);
      expect(seqsOf(r, 'segment_report')).toHaveLength(0);
    });
  }
});

describe('bucket target (linked and private runs)', () => {
  interface FakeBucket {
    objects: Map<string, Buffer>;
    calls: Array<{ key: string; type: string }>;
    behave: (n: number) => Error | null;
    permanent: string[];
    target: BucketTarget;
  }
  const fakeBucket = (): FakeBucket => {
    const b: FakeBucket = {
      objects: new Map(),
      calls: [],
      behave: () => null,
      permanent: [],
      target: {
        put: (key, body, type) => {
          b.calls.push({ key, type });
          const e = b.behave(b.calls.length);
          if (e) return Promise.reject(e);
          b.objects.set(key, body);
          return Promise.resolve();
        },
        onPermanent: (c) => b.permanent.push(c),
      },
    };
    return b;
  };
  const err = (code: string, status: number | null = null) =>
    new BucketError(code as never, 'put', status);
  const withBucket = async (b: FakeBucket) => {
    const r = await rig({ deps: { bucket: b.target } });
    r.host.bucketHas = (k) => b.objects.has(k);
    return r;
  };

  it('PUTs the segment to the bucket at the granted key as ndjson, never to the grant URL, and reports', async () => {
    const b = fakeBucket();
    const r = await withBucket(b);
    const out = await r.up.upload(r.seg);
    expect(out).toMatchObject({ ok: true, created: true, itemCount: 2 });
    const key = `ws1/datasets/ds1/run1/1/${seqsOf(r)[0]}.jsonl.gz`;
    expect(b.calls).toEqual([{ key, type: 'application/x-ndjson' }]);
    expect(b.objects.get(key)?.equals(r.seg.bytes)).toBe(true);
    expect(r.host.hits).toEqual([]);
    expect(r.puts).toEqual([]);
    expect(seqsOf(r, 'segment_report')).toHaveLength(1);
  });

  it('503 for 30 s then OK: retried under the same seq and reported', async () => {
    const b = fakeBucket();
    const r = await withBucket(b);
    const start = r.clock.t;
    b.behave = () => (r.clock.t < start + 30_000 ? err('put_failed', 503) : null);
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(b.calls.length).toBeGreaterThan(1);
    expect(new Set(b.calls.map((c) => c.key)).size).toBe(1);
    expect(seqsOf(r)).toHaveLength(1);
    expect(seqsOf(r, 'segment_report')).toHaveLength(1);
  });

  it.each(['timeout', 'network_error'])('%s is retried', async (code) => {
    const b = fakeBucket();
    const r = await withBucket(b);
    b.behave = (n) => (n < 3 ? err(code) : null);
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(b.calls).toHaveLength(3);
  });

  it('an outage past the deadline: a fresh seq is requested and the upload is redone', async () => {
    const b = fakeBucket();
    const r = await withBucket(b);
    const start = r.clock.t;
    // down until well past the grant's 5-minute life
    b.behave = () => (r.clock.t < start + 400_000 ? err('put_failed', 503) : null);
    const out = await r.up.upload(r.seg);
    expect(out.ok).toBe(true);
    expect(seqsOf(r).length).toBeGreaterThanOrEqual(2);
    expect(new Set(b.calls.map((c) => c.key)).size).toBeGreaterThanOrEqual(2);
    expect(seqsOf(r, 'segment_report')).toHaveLength(1);
    expect(r.host.hits).toEqual([]);
  });

  it.each(['access_denied', 'no_such_bucket', 'redirect'])(
    '%s is permanent: no retry, nothing reported, onPermanent called',
    async (code) => {
      const b = fakeBucket();
      const r = await withBucket(b);
      b.behave = () => err(code);
      expect(await r.up.upload(r.seg)).toEqual({ ok: false, code });
      expect(b.calls).toHaveLength(1);
      expect(seqsOf(r, 'segment_report')).toHaveLength(0);
      expect(b.permanent).toEqual([code]);
      expect(r.host.hits).toEqual([]);
    }
  );

  it('a bad key from the bucket client is permanent and never retried', async () => {
    const b = fakeBucket();
    const r = await withBucket(b);
    b.behave = () => err('bad_request');
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'bad_key' });
    expect(b.calls).toHaveLength(1);
    expect(seqsOf(r, 'segment_report')).toHaveLength(0);
  });

  it('a store that answers HTTP 400 failed the write (put_failed), it is not a bad key', async () => {
    const b = fakeBucket();
    const r = await withBucket(b);
    b.behave = () => err('bad_request', 400);
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'put_failed' });
    expect(b.calls).toHaveLength(1);
    expect(seqsOf(r, 'segment_report')).toHaveLength(0);
  });

  it('every bucket write gets the close signal and a time limit that never passes the grant deadline', async () => {
    const b = fakeBucket();
    const opts: Array<{ signal?: AbortSignal; timeoutMs?: number } | undefined> = [];
    const r = await withBucket(b);
    const start = r.clock.t;
    const put = b.target.put;
    b.target.put = (k, body, t, o) => {
      opts.push(o);
      return put(k, body, t, o);
    };
    // down until 20 s before the grant's deadline, then up
    b.behave = () => (r.clock.t < start + 270_000 ? err('put_failed', 503) : null);
    expect((await r.up.upload(r.seg)).ok).toBe(true);
    expect(opts.length).toBeGreaterThan(2);
    for (const o of opts) {
      expect(o?.signal).toBeInstanceOf(AbortSignal);
      expect(o?.timeoutMs).toBeGreaterThanOrEqual(1);
      expect(o?.timeoutMs).toBeLessThanOrEqual(120_000);
    }
    // the first write has the full client time; the last ones only what is left of the grant's life
    expect(opts[0]?.timeoutMs).toBe(120_000);
    expect(opts.at(-1)?.timeoutMs).toBeLessThan(40_000);
  });

  it('close() during a slow bucket write aborts it and settles closed, nothing reported', async () => {
    const b = fakeBucket();
    const r = await withBucket(b);
    let aborted = false;
    b.target.put = (_k, _body, _t, o) =>
      new Promise((_res, rej) => {
        o?.signal?.addEventListener('abort', () => {
          aborted = true;
          rej(err('timeout'));
        });
      });
    const p = r.up.upload(r.seg);
    await tick();
    await tick();
    r.up.close();
    expect(await p).toEqual({ ok: false, code: 'closed' });
    expect(aborted).toBe(true);
    expect(seqsOf(r, 'segment_report')).toHaveLength(0);
  });

  it('a throwing onPermanent does not change the outcome', async () => {
    const b = fakeBucket();
    b.target.onPermanent = () => {
      throw new Error('boom');
    };
    const r = await withBucket(b);
    b.behave = () => err('access_denied');
    expect(await r.up.upload(r.seg)).toEqual({ ok: false, code: 'access_denied' });
  });

  it('the grant URL and its headers are ignored: the bucket write carries neither', async () => {
    const b = fakeBucket();
    const r = await withBucket(b);
    await r.up.upload(r.seg);
    expect(b.calls[0].type).toBe('application/x-ndjson');
    expect(JSON.stringify(b.calls)).not.toContain('/put/');
  });

  it('a lease lost before the report: the object stays in the bucket and nothing is deleted', async () => {
    const b = fakeBucket();
    const r = await withBucket(b);
    const put = b.target.put;
    b.target.put = async (k, body, t) => {
      await put(k, body, t);
      r.host.leaseEpoch = 2; // the epoch changes mid-upload
    };
    const out = await r.up.upload(r.seg);
    expect(out).toMatchObject({ ok: false, leaseLost: true });
    expect(b.objects.size).toBe(1);
    expect(b.calls).toHaveLength(1);
  });
});
