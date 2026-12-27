/**
 * The per-run API shim: an HTTP listener that only the run's own container can use, which forwards every request
 * to the API origin this runner enrolled with. Version 1 changes nothing on the way (see `forward.ts`); later
 * features hook in through `ShimInterceptor`s.
 *
 *  - Who: a connection is served only from an allowed source address (the run's container, see `RunShims`); any
 *    other is closed before a byte is read. Tokens are not judged here: a request with another token, or none, is
 *    forwarded as it is and the API authenticates it (cookies, framing and limits apply to it the same).
 *  - Where to: always `upstream`, the enrolled origin. The request line only contributes a path and a query: a
 *    request naming another host is refused.
 *  - Errors carry fixed texts: they reach the container, so they never hold an address or a credential.
 */
import http from 'node:http';
import net from 'node:net';
import type { Duplex, Readable } from 'node:stream';
import https from 'node:https';
import { forward } from './forward.js';
import { onSocketClose } from './socketClose.js';

/** What an interceptor sees of a request that passed the checks. */
export interface ShimRequest {
  method: string;
  /** Path and query, as sent. */
  url: string;
  headers: http.IncomingHttpHeaders;
  /**
   * The request body as it arrived (not decoded). An interceptor that returns `undefined` must not have read it:
   * the request is then forwarded with whatever is left.
   */
  body: Readable;
}

export interface ShimInterceptor {
  /** A response to answer with instead of forwarding, or `undefined` to let the request through. */
  beforeForward(req: ShimRequest): Response | undefined | Promise<Response | undefined>;
  /** The shim is closing: whatever the interceptor still holds for unfinished answers is given back. */
  close?(): void;
}

export interface ShimOptions {
  /** The address to listen on. */
  host: string;
  /** 0: any free port. */
  port?: number;
  /** The enrolled API origin (`https://api.example.com`), never taken from a request or a job spec. */
  upstream: string;
  /** Added to every upstream request (Cloudflare Access service-token headers), replacing the container's own. */
  extraHeaders?: Record<string, string>;
  interceptors?: ShimInterceptor[];
  /** A request body that stalls this long is cut (default 60 s). */
  bodyIdleMs?: number;
  /** Largest decoded brotli request body (default 64 MiB). */
  maxDecodedBytes?: number;
  log?: (m: string) => void;
}

/** Connections and in-flight forwarded requests one shim serves; a run's container needs few. */
const MAX_CONNECTIONS = 64;
const MAX_IN_FLIGHT = 32;
/** The longest a whole request (headers and body) may take to arrive. */
const REQUEST_TIMEOUT_MS = 15 * 60_000;

/** The text of an error answer; no address, no credential. */
export function errorBody(type: string, message: string): string {
  return JSON.stringify({ error: { type, message } });
}

export class ApiShim {
  private readonly server: http.Server;
  private readonly sockets = new Set<Duplex>();
  private allowed: Set<string> | null = null;
  private allowedNet: { list: net.BlockList; except: Set<string> } | null = null;
  private closed = false;
  private starting: Promise<void> | null = null;
  private addr: { host: string; port: number } | null = null;
  /** The shim's own connections to the API: no other run's request can ride on them. */
  private readonly agent: http.Agent;
  private inFlight = 0;
  readonly stats = { requests: 0, dropped: 0, failed: 0 };

  constructor(private readonly o: ShimOptions) {
    const agentOptions = { keepAlive: true, maxSockets: 16 };
    this.agent =
      new URL(o.upstream).protocol === 'https:'
        ? new https.Agent(agentOptions)
        : new http.Agent(agentOptions);
    this.server = http.createServer((req, res) => {
      this.handle(req, res).catch(() => {
        this.stats.failed++;
        if (!res.headersSent) {
          res.statusCode = 502;
          res.setHeader('content-type', 'application/json');
          res.end(errorBody('bad_gateway', 'the API shim failed'));
        } else res.destroy();
      });
    });
    this.server.on('connection', (s: net.Socket) => {
      if (this.closed || !this.isAllowedClient(plain(s.remoteAddress ?? ''))) {
        this.stats.dropped++;
        s.destroy();
        return;
      }
      this.sockets.add(s);
      s.once('close', () => this.sockets.delete(s));
      s.on('error', () => s.destroy());
    });
    this.server.on('clientError', (_e, s: Duplex) => {
      if (s.writable)
        s.end('HTTP/1.1 400 Bad Request\r\nconnection: close\r\ncontent-length: 0\r\n\r\n');
      else s.destroy();
    });
    // an upgrade or CONNECT is no part of the API
    this.server.on('upgrade', (_r, s: Duplex) => s.destroy());
    this.server.on('connect', (_r, s: Duplex) => s.destroy());
    this.server.on('error', () => this.stats.failed++);
    // an idle kept-alive connection must not hold the run's network for long
    this.server.keepAliveTimeout = 30_000;
    this.server.requestTimeout = REQUEST_TIMEOUT_MS;
    this.server.maxConnections = MAX_CONNECTIONS;
    this.server.headersTimeout = 60_000;
  }

  async start(): Promise<{ host: string; port: number }> {
    const listening = new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen({ host: this.o.host, port: this.o.port ?? 0, exclusive: true }, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    this.starting = listening;
    await listening;
    const a = this.server.address() as net.AddressInfo;
    this.addr = { host: a.address, port: a.port };
    return this.addr;
  }

  get address(): { host: string; port: number } | null {
    return this.addr;
  }

  /** The only source addresses whose connections are served. */
  setAllowedClients(ips: string[]): void {
    this.allowed = new Set(ips.map(plain));
    this.allowedNet = null;
  }

  /**
   * Serves any IPv4 source in `cidr` but the `except` addresses, until the run's container has an address to name
   * with `setAllowedClients` (which replaces this).
   */
  allowSubnet(cidr: string, except: string[]): void {
    const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr);
    const prefix = m ? Number(m[2]) : NaN;
    if (!m?.[1] || !net.isIPv4(m[1]) || !(prefix >= 8 && prefix <= 32))
      throw new Error('bad subnet');
    const list = new net.BlockList();
    list.addSubnet(m[1], prefix, 'ipv4');
    this.allowedNet = { list, except: new Set(except.map(plain)) };
    this.allowed = null;
  }

  private isAllowedClient(from: string): boolean {
    if (this.allowed) return this.allowed.has(from);
    const n = this.allowedNet;
    if (!n || !net.isIPv4(from) || n.except.has(from)) return false;
    return n.list.check(from, 'ipv4');
  }

  /** Stops listening and drops every open connection. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    this.agent.destroy();
    for (const i of this.o.interceptors ?? []) {
      try {
        i.close?.();
      } catch {
        // one interceptor's failure must not keep the others from releasing
      }
    }
    // a start() still pending would otherwise leave its listener behind
    await this.starting?.catch(() => undefined);
    await new Promise<void>((r) => (this.server.listening ? this.server.close(() => r()) : r()));
    const s = this.stats;
    this.o.log?.(`API shim closed: requests=${s.requests} dropped=${s.dropped} failed=${s.failed}`);
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    this.stats.requests++;
    const raw = req.url ?? '';
    // origin-form only, and nothing a second parser could read differently: no fragment, backslash or control
    // character, no authority. What is checked here is exactly what is forwarded.
    let parsed: URL | null = null;
    if (raw.startsWith('/') && !raw.startsWith('//') && !hasForbidden(raw)) {
      try {
        const u = new URL(raw, 'http://shim.invalid');
        if (u.origin === 'http://shim.invalid') parsed = u;
      } catch {
        parsed = null;
      }
    }
    // an encoded separator could be decoded and normalised by an origin or CDN further on, leaving /v2/. The one
    // place it is allowed is the final key segment of a record URL (keys such as `a/b` are legal). Everything is
    // judged on the parsed path (dot segments resolved), and that same path is what is forwarded: WHATWG keeps
    // %2F and %5C encoded, so a key arrives byte for byte.
    // (the target as sent is judged too: a `%2E%2E` key is a dot segment to the parser, so it would vanish from the
    // parsed path)
    if (parsed && !(allowedPath(raw.split('?')[0] ?? '') && allowedPath(parsed.pathname)))
      parsed = null;
    if (!parsed) {
      res.statusCode = 400;
      res.setHeader('content-type', 'application/json');
      res.setHeader('connection', 'close');
      res.end(errorBody('bad_request', 'invalid request target'));
      req.resume();
      return;
    }
    // only the API's own prefix goes through (the pathname is the parsed one: dot segments are resolved)
    if (!parsed.pathname.startsWith('/v2/')) {
      res.statusCode = 404;
      res.setHeader('content-type', 'application/json');
      res.setHeader('connection', 'close');
      res.end(errorBody('not_found', 'only /v2/ is served'));
      req.resume();
      return;
    }
    const target = `${parsed.pathname}${parsed.search}`;
    for (const i of this.o.interceptors ?? []) {
      const answer = await i.beforeForward({
        method: req.method ?? 'GET',
        url: target,
        headers: req.headers,
        body: req,
      });
      if (answer) return void (await sendResponse(res, answer));
    }
    if (this.inFlight >= MAX_IN_FLIGHT) {
      res.statusCode = 503;
      res.setHeader('content-type', 'application/json');
      res.setHeader('retry-after', '1');
      res.end(errorBody('unavailable', 'too many requests in flight'));
      req.resume();
      return;
    }
    this.inFlight++;
    try {
      await forward(req, res, {
        upstream: this.o.upstream,
        extraHeaders: this.o.extraHeaders ?? {},
        onFailure: () => this.stats.failed++,
        agent: this.agent,
        path: target,
        selfOrigin: this.addr
          ? `http://${net.isIPv6(this.addr.host) ? `[${this.addr.host}]` : this.addr.host}:${this.addr.port}`
          : undefined,
        maxDecodedBytes: this.o.maxDecodedBytes,
        bodyIdleMs: this.o.bodyIdleMs,
      });
    } finally {
      this.inFlight--;
    }
  }
}

/**
 * A callback an interceptor attaches to its answer: `sendResponse` runs it once, when the response has been written out
 * (the connection is done with it) or the client is gone, so a held resource outlives the stream that carries it.
 */
export const responseDone = new WeakMap<Response, () => void>();

/** Writes an interceptor's answer; stops (and releases the body) as soon as the client is gone. */
export async function sendResponse(res: http.ServerResponse, r: Response): Promise<void> {
  const done = responseDone.get(r);
  if (done) {
    // the request's own connection: `res.socket` is null while the response is queued behind an unfinished one
    const sock = res.req.socket;
    let ran = false;
    let offSock = () => {};
    const once = () => {
      if (ran) return;
      ran = true;
      res.off('finish', once);
      res.off('close', once);
      offSock();
      try {
        done();
      } catch {
        // a hook of the interceptor must not break the answer
      }
    };
    // the first of the response finishing or closing and the connection closing (a queued, pipelined response may
    // see only the latter)
    if (res.destroyed || res.closed || sock.destroyed) once();
    else {
      res.once('finish', once);
      res.once('close', once);
      offSock = onSocketClose(sock, once);
    }
  }
  await write(res, r);
}

async function write(res: http.ServerResponse, r: Response): Promise<void> {
  if (res.destroyed) return void (await r.body?.cancel().catch(() => {}));
  res.statusCode = r.status;
  for (const [k, v] of r.headers) res.setHeader(k, v);
  if (!r.body) return void res.end();
  const sock = res.req.socket;
  const reader = r.body.getReader();
  try {
    for (;;) {
      if (res.destroyed) return;
      const { done, value } = await reader.read();
      if (done) break;
      if (res.destroyed) return;
      if (!res.write(value))
        await new Promise<void>((ok) => {
          const wake = () => {
            res.off('drain', wake);
            res.off('close', wake);
            sock.off('close', wake);
            ok();
          };
          res.once('drain', wake);
          res.once('close', wake);
          sock.once('close', wake);
        });
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  res.end();
}

/**
 * The record URLs whose final key segment may hold an encoded separator: group 1 is the store's or run's id, group
 * 2 the key, both still encoded.
 */
const RECORD_PATHS = [
  /^\/v2\/key-value-stores\/([^/]+)\/records\/([^/]+)$/,
  /^\/v2\/actor-runs\/([^/]+)\/key-value-store\/records\/([^/]+)$/,
];

/** Whether `path` carries an encoded separator only where a record key may, and then only a safe key and id. */
function allowedPath(path: string): boolean {
  const rec = RECORD_PATHS.map((r) => r.exec(path)).find(Boolean);
  if (rec) return safeKeySegment(rec[2] ?? '') && safeIdSegment(rec[1] ?? '');
  return !/%(2f|5c)/i.test(path);
}

/** An id that is a dot segment once decoded, or holds an encoded separator, is refused. */
function safeIdSegment(seg: string): boolean {
  let d: string;
  try {
    d = decodeURIComponent(seg);
  } catch {
    return false;
  }
  return d !== '.' && d !== '..' && !/%(2f|5c)/i.test(seg);
}

/** A key segment that decodes to, or holds between separators, a dot segment, or holds a NUL (or is not valid percent-encoding) is refused. */
function safeKeySegment(seg: string): boolean {
  let d: string;
  try {
    d = decodeURIComponent(seg);
  } catch {
    return false;
  }
  return !d.includes('\0') && !d.split(/[/\\]/).some((x) => x === '.' || x === '..');
}

/** A fragment, a backslash, a space or a control character: something two parsers may read differently. */
function hasForbidden(t: string): boolean {
  for (let i = 0; i < t.length; i++) {
    const c = t.charCodeAt(i);
    if (c <= 0x20 || c === 0x7f || c === 0x23 || c === 0x5c) return true;
  }
  return false;
}

/** One spelling per address: IPv4-mapped as IPv4, no zone. */
function plain(ip: string): string {
  const s = ip.replace(/%.*$/, '').replace(/^\[|\]$/g, '');
  return s.toLowerCase().startsWith('::ffff:') && net.isIPv4(s.slice(7)) ? s.slice(7) : s;
}
