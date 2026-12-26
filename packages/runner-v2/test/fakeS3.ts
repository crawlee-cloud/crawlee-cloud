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
  /** Forced answers for the next PUTs, in order; a status of 0 destroys the socket. */
  overrides: number[];
  /** Answer every PUT with this status while set. */
  always: number | null;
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
    overrides: [],
    always: null,
    downUntil: 0,
    puts: () => s3.seen.filter((s) => s.method === 'PUT'),
    close: async () => {},
  };
  const server = http.createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      const path = decodeURIComponent((req.url ?? '').split('?')[0]);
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
        return answer(200);
      }
      if (req.method === 'GET') {
        const o = s3.objects.get(key);
        if (!o) return answer(404);
        rec.status = 200;
        res.writeHead(200, { 'content-length': String(o.length) }).end(o);
        return;
      }
      if (req.method === 'DELETE') {
        s3.objects.delete(key);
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
