/** An in-memory path-style S3 endpoint: records every request, with answers that tests can force. */
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface S3Seen {
  method: string;
  /** The object key (the path after the bucket name, decoded). */
  key: string;
  headers: http.IncomingHttpHeaders;
  body: Buffer;
  status: number;
}

export interface FakeS3 {
  endpoint: string;
  seen: S3Seen[];
  objects: Map<string, Buffer>;
  /** The content type each object was stored with. */
  types: Map<string, string>;
  /** Answer every GET, HEAD and list with this status while set. */
  readAlways: number | null;
  /** Forced answers for the next PUTs, in order; a status of 0 destroys the socket. */
  overrides: number[];
  /** Answer every PUT with this status while set. */
  always: number | null;
  /** Send object bodies in pieces of `chunk` bytes, `gapMs` apart (a slow download); `sent` counts the bytes written. */
  slowGet: { chunk: number; gapMs: number } | null;
  sent: number;
  /** Answer every PUT with 503 until this time (epoch ms). */
  downUntil: number;
  puts(): S3Seen[];
  close(): Promise<void>;
}

export async function startFakeS3(bucket: string): Promise<FakeS3> {
  const s3: FakeS3 = {
    endpoint: '',
    seen: [],
    objects: new Map(),
    types: new Map(),
    readAlways: null,
    overrides: [],
    always: null,
    downUntil: 0,
    slowGet: null,
    sent: 0,
    puts: () => s3.seen.filter((s) => s.method === 'PUT'),
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const [rawPath = '', rawQuery = ''] = (req.url ?? '').split('?');
      const path = decodeURIComponent(rawPath);
      const query = new URLSearchParams(rawQuery);
      const key = path.startsWith(`/${bucket}/`) ? path.slice(bucket.length + 2) : path;
      const body = Buffer.concat(chunks);
      const rec: S3Seen = {
        method: req.method ?? '',
        key,
        headers: req.headers,
        body,
        status: 0,
      };
      s3.seen.push(rec);
      const answer = (status: number): void => {
        rec.status = status;
        res.writeHead(status).end();
      };
      if (req.method === 'PUT') {
        const forced = s3.overrides.shift();
        if (forced === 0) {
          rec.status = -1;
          req.socket.destroy();
          return;
        }
        if (forced) return answer(forced);
        if (s3.always) return answer(s3.always);
        if (Date.now() < s3.downUntil) return answer(503);
        s3.objects.set(key, body);
        s3.types.set(key, String(req.headers['content-type'] ?? 'binary/octet-stream'));
        return answer(200);
      }
      if (req.method === 'GET' && query.get('list-type') === '2') {
        if (s3.readAlways) return answer(s3.readAlways);
        const prefix = query.get('prefix') ?? '';
        const after = query.get('start-after') ?? '';
        const max = Number(query.get('max-keys') ?? '1000');
        const all = [...s3.objects.keys()].filter((k) => k.startsWith(prefix) && k > after).sort();
        const page = all.slice(0, max);
        const xml =
          '<?xml version="1.0" encoding="UTF-8"?><ListBucketResult>' +
          `<Name>${bucket}</Name><KeyCount>${page.length}</KeyCount><MaxKeys>${max}</MaxKeys>` +
          `<IsTruncated>${all.length > max}</IsTruncated>` +
          page
            .map(
              (k) =>
                `<Contents><Key>${k.replace(/&/g, '&amp;').replace(/</g, '&lt;')}</Key><Size>${s3.objects.get(k)?.length ?? 0}</Size></Contents>`
            )
            .join('') +
          '</ListBucketResult>';
        rec.status = 200;
        res
          .writeHead(200, {
            'content-type': 'application/xml',
            'content-length': String(Buffer.byteLength(xml)),
          })
          .end(xml);
        return;
      }
      if (req.method === 'GET' || req.method === 'HEAD') {
        if (s3.readAlways) return answer(s3.readAlways);
        const o = s3.objects.get(key);
        if (!o) return answer(404);
        rec.status = 200;
        const h = {
          'content-length': String(o.length),
          'content-type': s3.types.get(key) ?? 'binary/octet-stream',
        };
        if (req.method === 'HEAD') res.writeHead(200, h).end();
        else if (s3.slowGet) {
          const { chunk, gapMs } = s3.slowGet;
          res.writeHead(200, h);
          let at = 0;
          const tick = (): void => {
            if (res.destroyed) return;
            if (at >= o.length) return void res.end();
            const piece = o.subarray(at, at + chunk);
            at += piece.length;
            s3.sent += piece.length;
            res.write(piece);
            setTimeout(tick, gapMs);
          };
          tick();
        } else res.writeHead(200, h).end(o);
        return;
      }
      if (req.method === 'DELETE') {
        s3.objects.delete(key);
        s3.types.delete(key);
        return answer(204);
      }
      answer(200);
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  s3.endpoint = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  s3.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return s3;
}
