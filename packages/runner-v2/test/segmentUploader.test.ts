import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { encodeSegment, type EncodedSegment } from '../src/segments/format.js';
import { putSegment, type PutRequest, type PutResult } from '../src/segments/put.js';
import { SeqStore, type SeqStoreOps } from '../src/segments/seqStore.js';
import { SegmentUploader, type UploadOutcome } from '../src/segments/uploader.js';
import { startFakeUploadHost, type FakeUploadHost } from './fakeApi.js';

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
}

let rigs: Rig[] = [];

async function rig(
  o: { ops?: ReturnType<typeof memOps>; runId?: string; seed?: number } = {}
): Promise<Rig> {
  const clock = { t: T0 };
  const host = await startFakeUploadHost(() => clock.t);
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
    store,
    allowLoopbackHttp: true,
    send: (f) => {
      if (!connected.fn()) return false;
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
    const names = r.host.hits[0].rawHeaders.filter((_, i) => i % 2 === 0).map((n) =>
      n.toLowerCase()
    );
    expect(names.sort()).toEqual(['connection', 'content-length', 'host']);
    expect(r.host.stored.get(`segments/run1/${seqsOf(r)[0]}.gz`)?.equals(r.seg.bytes)).toBe(true);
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
    expect(r.ops.log.slice(i - 3, i)).toEqual(['write', 'fsync', 'rename']);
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
    expect((await r.up.upload(r.seg))).toMatchObject({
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
      if (m.type === 'segment_reported') reply({ ...m, key: 'segments/other/1.gz' });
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

    it('is allowed for localhost only with the flag, resolving once and connecting to that address', async () => {
      const r = await put(`http://localhost:${port}/x`, {
        allowLoopbackHttp: true,
        lookup: async () => {
          lookups++;
          return lookups === 1 ? ['127.0.0.1'] : ['10.0.0.1'];
        },
      });
      expect(r).toMatchObject({ kind: 'status', status: 201 });
      expect(lookups).toBe(1);
      expect(hosts[0]).toBe(`localhost:${port}`);
    });

    it('does not allow another name over http even with the flag', async () => {
      expect(
        await put(`http://evil.example.com:${port}/x`, {
          allowLoopbackHttp: true,
          lookup: async () => ['127.0.0.1'],
        })
      ).toEqual({ kind: 'refused' });
    });

    it('a name that answers a public address first and a refused one later is judged on one answer', async () => {
      let n = 0;
      const r = await put('https://cdn.example.com/x', {
        lookup: async () => (++n === 1 ? ['10.0.0.1'] : ['93.184.216.34']),
      });
      expect(r).toEqual({ kind: 'refused' });
      expect(n).toBe(1);
    });
  });
});
