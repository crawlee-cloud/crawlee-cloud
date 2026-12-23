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
    close: async () => {},
  };
  const enrollData = (runnerId: string) => ({
    workspaceId: 'ws_test',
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
