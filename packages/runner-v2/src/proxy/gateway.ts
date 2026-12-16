/**
 * The per-run proxy gateway: an HTTP proxy (absolute-form forwarding and CONNECT) that only the run's own
 * container may use. See the README, "Proxy gateway", for how it is made reachable by that container alone.
 *
 *  - Clients: a connection from any address but the ones set with `setAllowedClients` (or, for the moments
 *    between container start and inspect, `allowSubnet`) is dropped before a byte is read. Until either is set,
 *    every connection is dropped.
 *  - Auth: Basic, any username, this run's random password (compared in constant time). Failures get 407.
 *  - `proxy-status.invalid` is answered here, for plain requests and for CONNECT, and never forwarded.
 *  - Destinations are resolved here and refused when any address is loopback, private, link-local, ULA, metadata,
 *    multicast or reserved, or is the control plane's. The connection goes to the checked address, never to a name
 *    resolved again (no DNS rebinding window). In upstream mode the upstream proxy's own address is checked too.
 *  - Logs: counts only, at close. Never a URL, a host or a credential.
 */
import { createHash, timingSafeEqual } from 'node:crypto';
import { promises as dns } from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  ipKind,
  isRefusedAddress,
  normalizeHost,
  plainAddress,
} from '@crawlee-cloud/runner-protocol';
import {
  openUpstreamTunnel,
  UpstreamError,
  UpstreamPicker,
  type TunnelTarget,
} from './upstream.js';
import { parseBasicAuth, parseProxyUsername, type ProxyUsername } from './username.js';

export const STATUS_HOST = 'proxy-status.invalid';
export const STATUS_BODY = '{"connected":true,"connectionError":null,"isManInTheMiddle":false}';

export type LookupFn = (host: string) => Promise<string[]>;

export interface GatewayOptions {
  /** The address to listen on. */
  host: string;
  /** 0 (the default) picks a free port. */
  port?: number;
  password: string;
  mode: 'direct' | 'upstream';
  /** Parsed, already accepted by `checkJobSpecProxy`. Required in upstream mode. */
  upstreams?: readonly URL[];
  /** The control plane's host name, refused as a destination along with its addresses. */
  controlPlaneHost?: string;
  /** Concurrent client connections. Default 256. */
  maxConnections?: number;
  /** Default 15 s. */
  connectTimeoutMs?: number;
  /** A tunnel or connection with no traffic for this long is closed. Default 300 s. */
  idleTimeoutMs?: number;
  /** All addresses of a name. Default: the system resolver. */
  lookup?: LookupFn;
  /** Tests only: which addresses are refused. Default `isRefusedAddress`. */
  isRefused?: (ip: string) => boolean;
  log?: (msg: string) => void;
}

export interface GatewayStats {
  requests: number;
  tunnels: number;
  status: number;
  refused: number;
  authFailed: number;
  clientsDropped: number;
  failed: number;
}

const HOP_BY_HOP = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

const defaultLookup: LookupFn = async (host) =>
  (await dns.lookup(host, { all: true, verbatim: true })).map((a) => a.address);

class Refused extends Error {}

export class ProxyGateway {
  readonly stats: GatewayStats = {
    requests: 0,
    tunnels: 0,
    status: 0,
    refused: 0,
    authFailed: 0,
    clientsDropped: 0,
    failed: 0,
  };
  private readonly server: http.Server;
  private readonly statusServer: http.Server;
  private readonly sockets = new Set<Duplex>();
  private allowed: Set<string> | null = null;
  private allowedNet: { list: net.BlockList; except: Set<string> } | null = null;
  private readonly passDigest: Buffer;
  private readonly picker: UpstreamPicker | null;
  private readonly lookup: LookupFn;
  private readonly refused: (ip: string) => boolean;
  private readonly cpHost: string | null;
  private cpIps = new Set<string>();
  private closed = false;
  private addr: { host: string; port: number } | null = null;

  constructor(private readonly o: GatewayOptions) {
    // a digest only to compare equal-length buffers in constant time; the password is random and never stored
    this.passDigest = createHash('sha256').update(o.password).digest();
    if (o.mode === 'upstream') {
      if (!o.upstreams?.length) throw new Error('upstream mode needs upstreams');
      this.picker = new UpstreamPicker(o.upstreams);
    } else this.picker = null;
    this.lookup = o.lookup ?? defaultLookup;
    this.refused = o.isRefused ?? isRefusedAddress;
    this.cpHost = o.controlPlaneHost ? normalizeHost(o.controlPlaneHost) : null;
    this.server = http.createServer();
    this.server.maxConnections = o.maxConnections ?? 256;
    this.server.on('connection', (s: net.Socket) => this.onConnection(s));
    this.server.on('request', (req, res) => void this.onRequest(req, res));
    this.server.on('connect', (req, s, head) => void this.onConnect(req, s, head));
    this.server.on('clientError', (_e, s: Duplex) => s.destroy());
    this.statusServer = http.createServer((_req, res) => this.sendStatus(res));
    this.statusServer.on('clientError', (_e, s: Duplex) => s.destroy());
  }

  /** Listens, and resolves the control plane's addresses (best effort: its name is refused anyway). */
  async start(): Promise<{ host: string; port: number }> {
    if (this.cpHost && ipKind(this.cpHost) === 0) {
      try {
        this.cpIps = new Set((await this.lookup(this.cpHost)).map(plainAddress));
      } catch {
        // unresolvable now: the name is still refused
      }
    } else if (this.cpHost) this.cpIps.add(plainAddress(this.cpHost));
    await new Promise<void>((resolve, reject) => {
      this.server.once('error', reject);
      this.server.listen({ host: this.o.host, port: this.o.port ?? 0, exclusive: true }, () => {
        this.server.off('error', reject);
        resolve();
      });
    });
    const a = this.server.address() as net.AddressInfo;
    this.addr = { host: a.address, port: a.port };
    return this.addr;
  }

  get address(): { host: string; port: number } | null {
    return this.addr;
  }

  /** The only source addresses whose connections are served. */
  setAllowedClients(ips: string[]): void {
    this.allowed = new Set(ips.map(plainAddress));
    this.allowedNet = null;
  }

  /**
   * Serves any IPv4 source in `cidr` but the `except` addresses. Used only until the run's container has an
   * address to name with `setAllowedClients` (which replaces this): Docker gives it one when it starts.
   */
  allowSubnet(cidr: string, except: string[]): void {
    const m = /^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/.exec(cidr);
    const prefix = m ? Number(m[2]) : NaN;
    if (!m?.[1] || !net.isIPv4(m[1]) || !(prefix >= 8 && prefix <= 32))
      throw new Error('bad subnet');
    const list = new net.BlockList();
    list.addSubnet(m[1], prefix, 'ipv4');
    this.allowedNet = { list, except: new Set(except.map(plainAddress)) };
    this.allowed = null;
  }

  private isAllowedClient(from: string): boolean {
    if (this.allowed) return this.allowed.has(from);
    const n = this.allowedNet;
    if (!n || !net.isIPv4(from) || n.except.has(from)) return false;
    return n.list.check(from, 'ipv4');
  }

  /** Stops listening and drops every open connection and tunnel. Idempotent. */
  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const s of this.sockets) s.destroy();
    this.sockets.clear();
    await new Promise<void>((r) => (this.server.listening ? this.server.close(() => r()) : r()));
    const s = this.stats;
    this.o.log?.(
      `proxy gateway closed: requests=${s.requests} tunnels=${s.tunnels} status=${s.status} refused=${s.refused} ` +
        `authFailed=${s.authFailed} clientsDropped=${s.clientsDropped} failed=${s.failed}`
    );
  }

  private track(s: Duplex): void {
    if (this.closed) {
      s.destroy();
      return;
    }
    this.sockets.add(s);
    s.once('close', () => this.sockets.delete(s));
    s.on('error', () => s.destroy());
  }

  private onConnection(s: net.Socket): void {
    const from = s.remoteAddress ? plainAddress(s.remoteAddress) : '';
    if (!this.isAllowedClient(from)) {
      this.stats.clientsDropped++;
      s.destroy();
      return;
    }
    s.setTimeout(this.o.idleTimeoutMs ?? 300_000, () => s.destroy());
    this.track(s);
  }

  private authorized(header: string | undefined): ProxyUsername | 'auth' | 'bad_user' {
    const creds = parseBasicAuth(header);
    if (!creds) return 'auth';
    const d = createHash('sha256').update(creds.pass).digest();
    if (!timingSafeEqual(d, this.passDigest)) return 'auth';
    return parseProxyUsername(creds.user) ?? 'bad_user';
  }

  private sendStatus(res: http.ServerResponse): void {
    this.stats.status++;
    res.writeHead(200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(STATUS_BODY),
    });
    res.end(STATUS_BODY);
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const who = this.authorized(req.headers['proxy-authorization']);
    if (who === 'auth') {
      this.stats.authFailed++;
      res.writeHead(407, { 'proxy-authenticate': 'Basic realm="proxy"', 'content-length': 0 });
      return void res.end();
    }
    let url: URL;
    try {
      url = new URL(req.url ?? '');
    } catch {
      return void this.plain(res, 400);
    }
    if (url.protocol !== 'http:' || url.username || url.password) return void this.plain(res, 400);
    const host = normalizeHost(url.hostname);
    if (host === STATUS_HOST) return void this.sendStatus(res);
    if (who === 'bad_user') return void this.plain(res, 400);
    this.stats.requests++;
    const port = url.port ? Number(url.port) : 80;
    let sock: net.Socket;
    try {
      sock = await this.open({ host, port }, who);
    } catch (e) {
      return void this.fail(res, e);
    }
    this.track(sock);
    const headers: http.OutgoingHttpHeaders = {};
    const named = new Set(
      String(req.headers.connection ?? '')
        .split(',')
        .map((x) => x.trim().toLowerCase())
    );
    for (const [k, v] of Object.entries(req.headers)) {
      if (!HOP_BY_HOP.has(k) && !named.has(k) && v !== undefined) headers[k] = v;
    }
    headers.host = url.host;
    headers.connection = 'close';
    const out = http.request({
      method: req.method,
      path: `${url.pathname}${url.search}`,
      headers,
      setHost: false,
      createConnection: () => sock,
    });
    // a tunnel comes back paused, holding any bytes read past the handshake; let it flow once the parser is on it
    out.once('socket', (s) => setImmediate(() => s.resume()));
    out.on('response', (up) => {
      const h: http.OutgoingHttpHeaders = {};
      for (const [k, v] of Object.entries(up.headers)) {
        if (!HOP_BY_HOP.has(k) && k !== 'connection' && v !== undefined) h[k] = v;
      }
      res.writeHead(up.statusCode ?? 502, h);
      up.pipe(res);
    });
    out.on('error', () => {
      this.stats.failed++;
      if (!res.headersSent) this.plain(res, 502);
      else res.destroy();
    });
    req.pipe(out);
  }

  private async onConnect(req: http.IncomingMessage, client: Duplex, head: Buffer): Promise<void> {
    const reply = (code: number, text: string, extra = ''): void =>
      void client.end(
        `HTTP/1.1 ${code} ${text}\r\n${extra}Content-Length: 0\r\nConnection: close\r\n\r\n`
      );
    const who = this.authorized(req.headers['proxy-authorization']);
    if (who === 'auth') {
      this.stats.authFailed++;
      return reply(
        407,
        'Proxy Authentication Required',
        'Proxy-Authenticate: Basic realm="proxy"\r\n'
      );
    }
    const target = parseAuthority(req.url ?? '');
    if (!target) return reply(400, 'Bad Request');
    if (target.host === STATUS_HOST) {
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) client.unshift(head);
      this.statusServer.emit('connection', client);
      return;
    }
    if (who === 'bad_user') return reply(400, 'Bad Request');
    this.stats.tunnels++;
    let up: net.Socket;
    try {
      up = await this.open(target, who);
    } catch (e) {
      if (e instanceof Refused) {
        this.stats.refused++;
        return reply(403, 'Forbidden');
      }
      this.stats.failed++;
      return reply(502, 'Bad Gateway');
    }
    if (client.destroyed) return void up.destroy();
    this.track(up);
    up.setTimeout(this.o.idleTimeoutMs ?? 300_000, () => up.destroy());
    client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
    if (head.length) up.write(head);
    up.pipe(client);
    client.pipe(up);
    up.once('close', () => client.destroy());
    client.once('close', () => up.destroy());
    up.resume();
  }

  private plain(res: http.ServerResponse, code: number): void {
    if (code === 403) this.stats.refused++;
    res.writeHead(code, { 'content-length': 0, connection: 'close' });
    res.end();
  }

  private fail(res: http.ServerResponse, e: unknown): void {
    if (e instanceof Refused) return this.plain(res, 403);
    this.stats.failed++;
    this.plain(res, 502);
  }

  /** The checked addresses of a destination, or Refused. Empty when it cannot be resolved here. */
  private async resolveChecked(host: string): Promise<string[]> {
    if (host === STATUS_HOST) throw new Refused();
    if (this.cpHost && host === this.cpHost) throw new Refused();
    let ips: string[];
    if (ipKind(host) !== 0) ips = [host];
    else {
      try {
        ips = await this.lookup(host);
      } catch {
        return [];
      }
    }
    if (ips.length === 0) return [];
    for (const ip of ips) {
      if (this.refused(ip) || this.cpIps.has(plainAddress(ip))) throw new Refused();
    }
    return ips;
  }

  /** A connected socket to the destination: direct, or through an upstream. */
  private async open(t: TunnelTarget, who: ProxyUsername): Promise<net.Socket> {
    if (this.closed) throw new UpstreamError('closed');
    const ips = await this.resolveChecked(t.host);
    const timeout = this.o.connectTimeoutMs ?? 15_000;
    if (!this.picker) {
      const ip = ips[0];
      if (!ip) throw new UpstreamError('unresolvable');
      return connectDirect(ip, t.port, timeout);
    }
    // the upstream resolves the destination itself; it was still checked here when it resolved
    const upstream = this.picker.pick(who.session);
    const upHost = normalizeHost(upstream.hostname);
    let upIps: string[];
    try {
      upIps = ipKind(upHost) !== 0 ? [upHost] : await this.lookup(upHost);
    } catch {
      throw new UpstreamError('upstream unresolvable');
    }
    const upIp = upIps[0];
    if (!upIp || upIps.some((ip) => this.refused(ip))) throw new UpstreamError('upstream refused');
    return openUpstreamTunnel(upstream, upIp, t, who, timeout);
  }
}

function connectDirect(ip: string, port: number, timeoutMs: number): Promise<net.Socket> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host: ip, port });
    const timer = setTimeout(() => {
      s.destroy();
      reject(new UpstreamError('connect timeout'));
    }, timeoutMs);
    s.once('connect', () => {
      clearTimeout(timer);
      s.off('error', reject);
      resolve(s);
    });
    s.once('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
  });
}

/** `host:port` of a CONNECT, nothing else; IPv6 in brackets. */
export function parseAuthority(s: string): TunnelTarget | null {
  const m = /^(\[[0-9A-Fa-f:.]+\]|[A-Za-z0-9.-]+):(\d{1,5})$/.exec(s);
  if (!m?.[1] || !m[2]) return null;
  const port = Number(m[2]);
  if (port < 1 || port > 65535) return null;
  const host = normalizeHost(m[1]);
  if (m[1].startsWith('[') && ipKind(host) !== 6) return null;
  if (!host) return null;
  return { host, port };
}
