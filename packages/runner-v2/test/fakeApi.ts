/** A local stand-in for the API's two runner routes, checking signatures as the real one does. */
import { createPublicKey, verify } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { WebSocketServer, type WebSocket } from 'ws';
import { challengeText } from '../src/identity.js';

export interface FakeApi {
  url: string;
  enrolls: Array<Record<string, string>>;
  sockets: WebSocket[];
  frames: Array<Record<string, unknown>>;
  upgradeStatus: number | null;
  /** Accept the upgrade but never send the challenge. */
  silent: boolean;
  enrollStatus: number;
  /** The refusal's `error` body and Retry-After header when enrollStatus isn't 201. */
  enrollError: { type?: string; message: string };
  enrollRetryAfter: string | null;
  /** Stop answering pings, like a half-open connection whose replies never arrive. */
  mute: boolean;
  /** Tokens work once, as on the real API; a spent one sent again with the same keys gets the same runner. */
  spendTokens: boolean;
  /** How many more enrollments to commit and then answer by dropping the connection (a lost 201). */
  dropAnswers: number;
  /** Raw base64 key the enroll answer pins for job specs (null: an older API that sends none). */
  jobSpecSigningKey: string | null;
  /** The workspace id the enroll answer carries. */
  workspaceId: string;
  /** The `features` field of the next welcomes (anything; undefined: the field is left out). */
  welcomeFeatures?: unknown;
  close(): Promise<void>;
}

export async function startFakeApi(): Promise<FakeApi> {
  const keys = new Map<string, Buffer>();
  const spent = new Map<string, { runnerId: string; signingKey: string; encryptionKey: string }>();
  const api: FakeApi = {
    url: '',
    enrolls: [],
    sockets: [],
    frames: [],
    upgradeStatus: null,
    silent: false,
    enrollStatus: 201,
    enrollError: { message: 'token used' },
    enrollRetryAfter: null,
    mute: false,
    spendTokens: false,
    dropAnswers: 0,
    jobSpecSigningKey: null,
    workspaceId: 'ws_test',
    close: async () => {},
  };
  const enrollData = (runnerId: string) => ({
    workspaceId: api.workspaceId,
    runnerId,
    ...(api.jobSpecSigningKey ? { jobSpecSigningKey: api.jobSpecSigningKey } : {}),
  });
  const server: Server = createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/runners/enroll') {
      let b = '';
      req.on('data', (d) => (b += d));
      req.on('end', () => {
        const body = JSON.parse(b) as Record<string, string>;
        api.enrolls.push({ ...body, accessId: String(req.headers['cf-access-client-id'] ?? '') });
        if (api.enrollStatus !== 201) {
          res
            .writeHead(api.enrollStatus, {
              'content-type': 'application/json',
              ...(api.enrollRetryAfter ? { 'retry-after': api.enrollRetryAfter } : {}),
            })
            .end(JSON.stringify({ error: api.enrollError }));
          return;
        }
        const used = api.spendTokens ? spent.get(body.token) : undefined;
        if (used) {
          const same =
            used.signingKey === body.signingKey && used.encryptionKey === body.encryptionKey;
          if (same)
            res
              .writeHead(201, { 'content-type': 'application/json' })
              .end(JSON.stringify({ data: enrollData(used.runnerId) }));
          else
            res
              .writeHead(401, { 'content-type': 'application/json' })
              .end(JSON.stringify({ error: { message: 'token used' } }));
          return;
        }
        const runnerId = `r${api.enrolls.length}`;
        keys.set(runnerId, Buffer.from(body.signingKey, 'base64'));
        if (api.spendTokens)
          spent.set(body.token, {
            runnerId,
            signingKey: body.signingKey,
            encryptionKey: body.encryptionKey,
          });
        if (api.dropAnswers > 0) {
          api.dropAnswers -= 1;
          req.socket.destroy(); // committed, but the 201 never reaches the runner
          return;
        }
        res
          .writeHead(201, { 'content-type': 'application/json' })
          .end(JSON.stringify({ data: enrollData(runnerId) }));
      });
      return;
    }
    res.writeHead(404).end();
  });
  const wss = new WebSocketServer({ noServer: true });
  server.on('upgrade', (req, socket, head) => {
    if (api.upgradeStatus) {
      socket.end(
        `HTTP/1.1 ${api.upgradeStatus} X\r\nRetry-After: 1\r\nLocation: https://login.example\r\nContent-Length: 0\r\n\r\n`
      );
      return;
    }
    const u = new URL(req.url, 'http://x');
    const runner = u.searchParams.get('runner');
    const ws = u.searchParams.get('workspace');
    wss.handleUpgrade(req, socket, head, (sock) => {
      api.sockets.push(sock);
      const nonce = `n${api.sockets.length}`;
      if (!api.silent) sock.send(JSON.stringify({ type: 'challenge', nonce }));
      sock.on('message', (d) => {
        const m = JSON.parse(String(d)) as Record<string, unknown>;
        api.frames.push(m);
        // the API answers pings itself (byte-exact pong), like a hibernated server's auto-response
        if (m.type === 'ping') {
          if (!api.mute) sock.send('{"type":"pong"}');
          return;
        }
        if (m.type !== 'hello') return;
        const raw = keys.get(runner);
        const spki = raw
          ? Buffer.concat([Buffer.from('302a300506032b6570032100', 'hex'), raw])
          : null;
        const ok =
          !!spki &&
          verify(
            null,
            Buffer.from(challengeText(ws, runner, nonce)),
            createPublicKey({ key: spki, format: 'der', type: 'spki' }),
            Buffer.from(String(m.signature), 'base64')
          );
        if (!ok) return sock.close(4401, 'authentication failed');
        sock.send(
          JSON.stringify({
            type: 'welcome',
            ...(api.welcomeFeatures !== undefined ? { features: api.welcomeFeatures } : {}),
          })
        );
      });
    });
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  api.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  api.close = async () => {
    for (const s of api.sockets) s.terminate();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return api;
}

// ---- a fake of a host's segment upload rules (control plane frames plus the data host's PUT) ----

interface FakeGrant {
  seq: number;
  key: string;
  bytes: number;
  sha256: string;
  expiresAt: number;
  stored: boolean;
  reported: boolean;
}

export interface FakePutHit {
  path: string;
  /** rawHeaders as received: name, value, name, value... */
  rawHeaders: string[];
  status: number;
}

/** One answer to force on the next PUT instead of the real rules. */
export interface PutOverride {
  status?: number;
  headers?: Record<string, string>;
  /** Destroy the socket. */
  reset?: boolean;
}

export interface FakeUploadHost {
  url: string;
  /** What the control plane sends back for one runner frame; wire it to the uploader's `onFrame`. */
  handle(frame: Record<string, unknown>): void;
  reply: (frame: Record<string, unknown>) => void;
  mark: number;
  leaseEpoch: number;
  datasetId: string;
  storageLimit: boolean;
  /** Drop the answer to the next N frames (the host acts on them). */
  dropAnswers: number;
  /** Refuse the next frame with this code instead. */
  refuseNext: string[];
  putOverrides: PutOverride[];
  /** Keep every PUT open until this resolves. */
  holdPut: Promise<void> | null;
  /** PUTs whose body arrived / PUTs the client gave up on before an answer. */
  putStarted: number;
  putAborted: number;
  /** Count the stale-seq mark per run (two runs on one dataset) instead of once for the whole host. */
  perRunMarks: boolean;
  /** Keys that already exist (reported, compacted or granted): a request for one is refused `segment_exists`. */
  existingKeys: Set<string>;
  workspaceId: string;
  /** Whether the runner's own bucket holds this key (linked and private runs write there, not to the grant URL). */
  bucketHas?: (key: string) => boolean;
  /** Grant this key instead of the usual one (a hostile or broken host). */
  grantKey?:
    | string
    | ((g: { seq: number; datasetId: string; runId: string; epoch: number }) => string);
  hits: FakePutHit[];
  received: Array<Record<string, unknown>>;
  grants: Map<number, FakeGrant>;
  stored: Map<string, Buffer>;
  now: () => number;
  close(): Promise<void>;
}

export async function startFakeUploadHost(now: () => number): Promise<FakeUploadHost> {
  const { createHash } = await import('node:crypto');
  const MAX_OPEN = 8;
  const REPORT_WINDOW = 600_000;
  const marks = new Map<string, number>();
  const host: FakeUploadHost = {
    url: '',
    reply: () => {},
    mark: 0,
    leaseEpoch: 1,
    datasetId: 'ds1',
    storageLimit: false,
    dropAnswers: 0,
    refuseNext: [],
    putOverrides: [],
    holdPut: null,
    putStarted: 0,
    putAborted: 0,
    perRunMarks: false,
    existingKeys: new Set(),
    workspaceId: 'ws1',
    hits: [],
    received: [],
    grants: new Map(),
    stored: new Map(),
    now,
    close: async () => {},
    handle(f) {
      host.received.push(f);
      const out = (m: Record<string, unknown>): void => {
        if (host.dropAnswers > 0) {
          host.dropAnswers--;
          return;
        }
        queueMicrotask(() => host.reply(m));
      };
      const err = (code: string): void =>
        out({ type: 'error', code, runId: f.runId, seq: f.seq, message: code });
      const forced = host.refuseNext.shift();
      if (f.type === 'segment_upload') {
        if (f.epoch !== host.leaseEpoch) return err('not_lease_holder');
        if (forced) return err(forced);
        if (f.datasetId !== host.datasetId) return err('wrong_dataset');
        if (host.storageLimit) return err('storage_limit');
        const seq = f.seq as number;
        const runKey = String(f.runId);
        if (seq <= (host.perRunMarks ? (marks.get(runKey) ?? 0) : host.mark))
          return err('stale_seq');
        const gk =
          typeof host.grantKey === 'function'
            ? host.grantKey({
                seq,
                datasetId: String(f.datasetId),
                runId: String(f.runId),
                epoch: f.epoch,
              })
            : host.grantKey;
        const key =
          gk ??
          `${host.workspaceId}/datasets/${String(f.datasetId)}/${String(f.runId)}/${String(f.epoch)}/${seq}.jsonl.gz`;
        if (host.existingKeys.has(key)) return err('segment_exists');
        // a grant counts as open until its report window has closed (the URL's life plus ten minutes), not until the URL expires
        const open = [...host.grants.values()].filter(
          (g) => !g.reported && g.expiresAt + REPORT_WINDOW > host.now()
        ).length;
        if (open >= MAX_OPEN) return err('too_many_uploads');
        host.mark = seq;
        marks.set(runKey, seq);
        const g: FakeGrant = {
          seq,
          key,
          bytes: f.bytes as number,
          sha256: f.sha256 as string,
          expiresAt: host.now() + 300_000,
          stored: false,
          reported: false,
        };
        host.grants.set(seq, g);
        return out({
          type: 'segment_upload_url',
          runId: f.runId,
          epoch: f.epoch,
          datasetId: f.datasetId,
          seq,
          key,
          url: `${host.url}/put/${seq}`,
          headers: { 'content-length': String(g.bytes) },
          expiresAt: g.expiresAt,
        });
      }
      if (f.type === 'segment_report') {
        if (f.epoch !== host.leaseEpoch) return err('not_lease_holder');
        if (forced) return err(forced);
        const g = host.grants.get(f.seq as number);
        // a report already accepted is answered again whenever it is repeated; only a first report has a window
        if (!g || g.key !== f.key || (!g.reported && host.now() > g.expiresAt + REPORT_WINDOW))
          return err('grant_expired');
        // a segment written to the runner's own bucket is "stored" when that bucket holds the granted key
        if (!g.stored && !host.bucketHas?.(g.key)) return err('segment_conflict');
        const created = !g.reported;
        g.reported = true;
        return out({
          type: 'segment_reported',
          runId: f.runId,
          epoch: f.epoch,
          seq: f.seq,
          key: f.key,
          firstItem: 0,
          itemCount: f.itemCount,
          created,
        });
      }
    },
  };
  const server = createServer((req, res) => {
    const seq = Number((req.url ?? '').split('/').pop());
    const chunks: Buffer[] = [];
    req.on('data', (c: Buffer) => chunks.push(c));
    req.on('end', () => {
      host.putStarted++;
      res.on('close', () => {
        if (!res.writableEnded) host.putAborted++;
      });
      void (host.holdPut ?? Promise.resolve()).then(() => answer());
    });
    const answer = (): void => {
      const hit: FakePutHit = { path: req.url ?? '', rawHeaders: req.rawHeaders, status: 0 };
      host.hits.push(hit);
      const o = host.putOverrides.shift();
      if (o?.reset) {
        hit.status = -1;
        req.socket.destroy();
        return;
      }
      const send = (status: number, headers: Record<string, string> = {}): void => {
        hit.status = status;
        res.writeHead(status, headers);
        res.end();
      };
      if (o?.status) return send(o.status, o.headers);
      const g = host.grants.get(seq);
      if (!g || host.now() > g.expiresAt) return send(403);
      if (req.headers['content-length'] === undefined) return send(411);
      const body = Buffer.concat(chunks);
      if (body.length !== g.bytes || createHash('sha256').update(body).digest('hex') !== g.sha256)
        return send(400);
      if (g.stored) return send(409);
      g.stored = true;
      host.stored.set(g.key, body);
      send(201);
    };
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  host.url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  host.close = async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
  };
  return host;
}
