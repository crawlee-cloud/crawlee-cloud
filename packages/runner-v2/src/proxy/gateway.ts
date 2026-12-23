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
 *    multicast or reserved. The control plane is refused by its host name only: it sits behind a CDN, and its
 *    anycast addresses are shared by much of the public web. Given as an IP literal, its address is refused too. The connection goes to the checked address, never to a
 *    name resolved again (no DNS rebinding window). In upstream mode the upstream proxy's own address is checked too.
 *  - Limits: concurrent client connections and, separately, concurrent destination connections (503 past the cap);
 *    an idle timeout on both sides; a lookup (c-ares, never getaddrinfo) that takes over 5 s counts as
 *    unresolvable. The host's own addresses (`localAddresses`) are refused too. A plain-HTTP Upgrade gets 501; a
 *    destination's 1xx or malformed status, 502.
 *  - Logs: counts only, at close. Never a URL, a host or a credential.
 */
import { timingSafeEqual } from 'node:crypto';
import { promises as dns } from 'node:dns';
import http from 'node:http';
import net from 'node:net';
import type { Duplex } from 'node:stream';
import {
  ipKind,
  isRefusedAddress,
  expandV6,
  normalizeHost,
  plainAddress,
} from '@crawlee-cloud/runner-protocol';
import {
  openUpstreamTunnel,
  UpstreamError,
  UpstreamPicker,
  type TunnelTarget,
} from './upstream.js';
import { APIFY_STATUS_DOWN, APIFY_STATUS_HOST, fetchApifyStatus } from './apify.js';
import {
  parseApifyUsername,
  parseBasicAuth,
  parseProxyUsername,
  type ProxyUsername,
} from './username.js';

export const STATUS_HOST = 'proxy-status.invalid';
export const STATUS_BODY = '{"connected":true,"connectionError":null,"isManInTheMiddle":false}';

export type LookupFn = (host: string) => Promise<string[]>;

export interface GatewayOptions {
  /** The address to listen on. */
  host: string;
  /** 0 (the default) picks a free port. */
  port?: number;
  password: string;
  mode: 'direct' | 'upstream' | 'apify';
  /** Parsed, already accepted by `checkJobSpecProxy`. Required in upstream mode. */
  upstreams?: readonly URL[];
  /**
   * Required in apify mode: the customer's own Apify Proxy account. The password stays in this process; it is sent
   * to `hostname:port` only, as Basic credentials next to the Actor's own username, and never logged.
   */
  apify?: {
    password: string;
    hostname: string;
    port: number;
    /** Tests only: the upstream may resolve to an address the destination rules would refuse. */
    allowLocalUpstream?: boolean;
  };
  /** The control plane's host name, refused as a destination (by name only, never by its addresses). */
  controlPlaneHost?: string;
  /** Concurrent client connections, and separately concurrent destination connections. Default 256. */
  maxConnections?: number;
  /** Default 15 s. */
  connectTimeoutMs?: number;
  /** A tunnel or connection with no traffic for this long is closed. Default 300 s. */
  idleTimeoutMs?: number;
  /** All addresses of a name. Default: the system resolver. */
  lookup?: LookupFn;
  /** A lookup that has not answered by then counts as unresolvable. Default 5 s. */
  dnsTimeoutMs?: number;
  /**
   * Addresses of the machine itself (its interfaces, the Docker bridges, the run network's gateway), refused as
   * destinations on top of the fixed ranges. Called on every check; the caller caches.
   */
  localAddresses?: () => Iterable<string>;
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

/** What `resolverLookup` needs of a resolver: a `dns.promises.Resolver`. */
export interface DnsResolver {
  resolve4(host: string): Promise<string[]>;
  resolve6(host: string): Promise<string[]>;
}

/**
 * All A and AAAA addresses of a name, IPv4 first, asked of DNS through c-ares (`dns.Resolver`), never `dns.lookup`.
 * getaddrinfo runs on libuv's shared thread pool (4 threads) and is not cancelled by our timeout: a run asking for
 * names whose servers never answer would hold those threads, stalling every other run's lookups and the runner's own
 * file and DNS work. c-ares holds no thread. It also reads only DNS names: `3405803781` or `0xCB007105` are not
 * taken for an IPv4 address, as getaddrinfo would.
 * @internal exported for tests
 */
export function resolverLookup(r: DnsResolver): LookupFn {
  return async (host) => {
    const [a, aaaa] = await Promise.allSettled([r.resolve4(host), r.resolve6(host)]);
    const ips = [
      ...(a.status === 'fulfilled' ? a.value : []),
      ...(aaaa.status === 'fulfilled' ? aaaa.value : []),
    ];
    if (!ips.length) throw new Error('unresolvable');
    return ips;
  };
}

let sharedLookup: LookupFn | null = null;
/** One resolver for every gateway; it gives up on its own (2 s, 2 tries) as well as at `dnsTimeoutMs`. */
const defaultLookup: LookupFn = (host) =>
  (sharedLookup ??= resolverLookup(new dns.Resolver({ timeout: 2_000, tries: 2 })))(host);

class Refused extends Error {}
class Full extends Error {}

/** A status line the gateway passes on: a final response. 1xx (101 included) and malformed codes get 502. */
const passableStatus = (code: number | undefined): code is number =>
  Number.isInteger(code) && (code as number) >= 200 && (code as number) <= 999;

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
  /** Destination connections open or being opened, capped at maxConnections. */
  private outbound = 0;
  private allowed: Set<string> | null = null;
  private allowedNet: { list: net.BlockList; except: Set<string> } | null = null;
  private readonly passBytes: Buffer;
  private readonly picker: UpstreamPicker | null;
  private readonly lookup: LookupFn;
  private readonly refused: (ip: string) => boolean;
  private readonly cpHost: string | null;
  /** The control plane's address when it is given as an IP literal (no CDN then): refused in any spelling. */
  private readonly cpAddress: string | null;
  private readonly apify: NonNullable<GatewayOptions['apify']> | null;
  /** The Actor's username of a status request that arrived inside a CONNECT (apify mode), by client socket. */
  private readonly statusUsers = new WeakMap<object, string>();
  private closed = false;
  private starting: Promise<void> | null = null;
  private addr: { host: string; port: number } | null = null;

  constructor(private readonly o: GatewayOptions) {
    // compared byte for byte in constant time; the password is random and fixed-length, so its length is no secret
    this.passBytes = Buffer.from(o.password, 'utf8');
    if (o.mode === 'upstream') {
      if (!o.upstreams?.length) throw new Error('upstream mode needs upstreams');
      this.picker = new UpstreamPicker(o.upstreams);
    } else this.picker = null;
    if (o.mode === 'apify') {
      if (!o.apify) throw new Error('apify mode needs apify options');
      this.apify = o.apify;
    } else this.apify = null;
    this.lookup = o.lookup ?? defaultLookup;
    this.refused = o.isRefused ?? isRefusedAddress;
    this.cpHost = o.controlPlaneHost ? normalizeHost(o.controlPlaneHost) : null;
    this.cpAddress = this.cpHost && ipKind(this.cpHost) !== 0 ? addressKey(this.cpHost) : null;
    this.server = http.createServer();
    this.server.maxConnections = o.maxConnections ?? 256;
    this.server.on('connection', (s: net.Socket) => this.onConnection(s));
    this.server.on('request', (req: http.IncomingMessage, res: http.ServerResponse) =>
      this.onRequest(req, res).catch(() => {
        this.stats.failed++;
        res.destroy();
      })
    );
    this.server.on('connect', (req: http.IncomingMessage, s: Duplex, head: Buffer) =>
      this.onConnect(req, s, head).catch(() => {
        this.stats.failed++;
        s.destroy();
      })
    );
    this.server.on('clientError', (_e, s: Duplex) => s.destroy());
    // last resort: no gateway error may take the runner down (a listen error still rejects start())
    this.server.on('error', () => this.stats.failed++);
    this.statusServer = http.createServer((req, res) =>
      this.sendStatus(res, this.statusUsers.get(req.socket)).catch(() => {
        this.stats.failed++;
        res.destroy();
      })
    );
    this.statusServer.on('clientError', (_e, s: Duplex) => s.destroy());
    this.statusServer.on('error', () => this.stats.failed++);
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
    // a start() still pending would otherwise leave its listener behind
    await this.starting?.catch(() => undefined);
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
    s.on('timeout', () => s.destroy());
    s.setTimeout(this.idleMs);
    this.track(s);
  }

  private get idleMs(): number {
    return this.o.idleTimeoutMs ?? 300_000;
  }

  private authorized(header: string | undefined): ProxyUsername | 'auth' | 'bad_user' {
    const creds = parseBasicAuth(header);
    if (!creds) return 'auth';
    const given = Buffer.from(creds.pass, 'utf8');
    if (given.length !== this.passBytes.length || !timingSafeEqual(given, this.passBytes))
      return 'auth';
    // apify mode: the username goes to the Apify Proxy, so a form it would not understand is refused here
    if (this.apify) {
      const user = parseApifyUsername(creds.user);
      return user === null ? 'auth' : { apify: user };
    }
    return parseProxyUsername(creds.user) ?? 'bad_user';
  }

  private async sendStatus(res: http.ServerResponse, apifyUser?: string): Promise<void> {
    this.stats.status++;
    let code = 200;
    let type = 'application/json';
    let body: Buffer = Buffer.from(STATUS_BODY);
    if (this.apify) {
      try {
        const r = await this.fetchUpstreamStatus(apifyUser ?? 'auto');
        code = r.statusCode;
        type = r.contentType;
        body = r.body;
      } catch {
        // the Actor is told the proxy is not reachable (its SDK then fails with a clear error)
        this.stats.failed++;
        body = Buffer.from(APIFY_STATUS_DOWN);
      }
    }
    if (res.destroyed) return;
    res.writeHead(code, { 'content-type': type, 'content-length': body.length });
    res.end(body);
  }

  /**
   * The Apify Proxy's own status page, fetched through the upstream with the Actor's username. It counts against the
   * same outbound cap as any other connection, and its socket is cut when the gateway closes.
   */
  private async fetchUpstreamStatus(user: string) {
    const a = this.apify;
    if (!a || this.closed) throw new UpstreamError('closed');
    if (this.outbound >= (this.o.maxConnections ?? 256)) throw new Full();
    this.outbound++;
    try {
      const ips = await this.resolve(normalizeHost(a.hostname));
      if (!ips.length) throw new UpstreamError('upstream unresolvable');
      if (!a.allowLocalUpstream && ips.some((ip) => this.blocked(ip)))
        throw new UpstreamError('upstream refused');
      const deadline = Date.now() + (this.o.connectTimeoutMs ?? 15_000);
      return await firstOf(
        ips,
        (ip, ms) => {
          if (this.closed) throw new UpstreamError('closed');
          return fetchApifyStatus(ip, a.port, user, a.password, ms, (s) => this.track(s));
        },
        deadline
      );
    } finally {
      this.outbound--;
    }
  }

  private async onRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    // node clears a kept-alive socket's timeout when the next request starts; arm it again for this one
    req.socket.setTimeout(this.idleMs);
    req.on('error', () => res.destroy());
    res.on('error', () => res.destroy());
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
    // apify mode: Apify's own status host is answered here too, filtered, never forwarded with the customer password
    if (host === STATUS_HOST || (this.apify && host === APIFY_STATUS_HOST))
      return void (await this.sendStatus(res, who === 'bad_user' ? undefined : who.apify));
    if (who === 'bad_user') return void this.plain(res, 400);
    // protocol switches are not proxied over plain HTTP (a WebSocket goes through CONNECT)
    if (req.headers.upgrade !== undefined) return void this.plain(res, 501);
    this.stats.requests++;
    const port = url.port ? Number(url.port) : 80;
    let sock: net.Socket;
    try {
      sock = await this.open({ host, port }, who, this.apify !== null);
    } catch (e) {
      return void this.fail(res, e);
    }
    if (res.destroyed) return void sock.destroy();
    this.track(sock);
    sock.on('timeout', () => sock.destroy());
    sock.setTimeout(this.idleMs);
    // the client went away (or the response is done): the destination goes too
    res.once('close', () => sock.destroy());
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
    // apify mode: an ordinary forward-proxy request to the Apify Proxy (absolute URI, its own credentials)
    const a = this.apify;
    if (a && who.apify !== undefined)
      headers['proxy-authorization'] =
        `Basic ${Buffer.from(`${who.apify}:${a.password}`).toString('base64')}`;
    // a chunked body arrives de-chunked: frame it again. Node chunks a body on its own only for methods that
    // usually carry one; a GET, DELETE or OPTIONS body would otherwise go out with no length at all.
    if (
      req.headers['transfer-encoding'] !== undefined &&
      req.headers['content-length'] === undefined
    )
      headers['transfer-encoding'] = 'chunked';
    const out = http.request({
      method: req.method,
      path: a ? `http://${url.host}${url.pathname}${url.search}` : `${url.pathname}${url.search}`,
      headers,
      setHost: false,
      createConnection: () => sock,
    });
    // a tunnel comes back paused, holding any bytes read past the handshake; let it flow once the parser is on it
    out.once('socket', (s) => setImmediate(() => s.resume()));
    out.on('response', (up) => {
      up.on('error', () => res.destroy());
      // the destination closed mid-body: the client must not wait for the rest
      up.once('close', () => {
        if (!up.complete && !res.writableEnded) res.destroy();
      });
      try {
        if (!passableStatus(up.statusCode)) {
          this.stats.failed++;
          sock.destroy();
          return void this.plain(res, 502);
        }
        // the upstream's own refusal (its 407) is not the client's to see as a failed login to this gateway
        if (a && up.statusCode === 407) {
          this.stats.failed++;
          sock.destroy();
          return void this.plain(res, 502);
        }
        const h: http.OutgoingHttpHeaders = {};
        for (const [k, v] of Object.entries(up.headers)) {
          if (!HOP_BY_HOP.has(k) && k !== 'connection' && v !== undefined) h[k] = v;
        }
        res.writeHead(up.statusCode, h);
        up.pipe(res);
      } catch {
        this.stats.failed++;
        sock.destroy();
        res.destroy();
      }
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
      if (who !== 'bad_user' && who.apify !== undefined) this.statusUsers.set(client, who.apify);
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
      if (e instanceof Full) return reply(503, 'Service Unavailable');
      this.stats.failed++;
      return reply(502, 'Bad Gateway');
    }
    if (client.destroyed) return void up.destroy();
    this.track(up);
    up.setTimeout(this.idleMs, () => up.destroy());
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
    if (e instanceof Full) return this.plain(res, 503);
    this.stats.failed++;
    this.plain(res, 502);
  }

  /** Refused by range, the control plane's literal address, or one of this machine's own addresses. */
  private blocked(ip: string): boolean {
    if (this.refused(ip)) return true;
    if (this.cpAddress && addressKey(ip) === this.cpAddress) return true;
    const own = this.o.localAddresses?.();
    if (!own) return false;
    const key = addressKey(ip);
    for (const a of own) if (addressKey(a) === key) return true;
    return false;
  }

  /** All addresses of a name, or [] when it cannot be resolved in time. */
  private async resolve(host: string): Promise<string[]> {
    if (ipKind(host) !== 0) return [host];
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string[]>((resolve) => {
      timer = setTimeout(() => resolve([]), this.o.dnsTimeoutMs ?? 5_000);
    });
    try {
      return await Promise.race([this.lookup(host), late]);
    } catch {
      return [];
    } finally {
      clearTimeout(timer);
    }
  }

  /** The checked addresses of a destination, or Refused. Empty when it cannot be resolved here. */
  private async resolveChecked(host: string): Promise<string[]> {
    if (host === STATUS_HOST) throw new Refused();
    if (this.apify && host === APIFY_STATUS_HOST) throw new Refused();
    if (this.cpHost && host === this.cpHost) throw new Refused();
    const ips = await this.resolve(host);
    for (const ip of ips) {
      if (this.blocked(ip)) throw new Refused();
    }
    return ips;
  }

  /** A connected socket to the destination: direct, or through an upstream. Counts against the cap until closed. */
  private async open(t: TunnelTarget, who: ProxyUsername, forward = false): Promise<net.Socket> {
    if (this.closed) throw new UpstreamError('closed');
    if (this.outbound >= (this.o.maxConnections ?? 256)) throw new Full();
    this.outbound++;
    let sock: net.Socket;
    try {
      sock = await this.openUncounted(t, who, forward);
    } catch (e) {
      this.outbound--;
      throw e;
    }
    let counted = true;
    const release = () => {
      if (counted) this.outbound--;
      counted = false;
    };
    if (sock.destroyed) release();
    else sock.once('close', release);
    return sock;
  }

  private async openUncounted(
    t: TunnelTarget,
    who: ProxyUsername,
    forward: boolean
  ): Promise<net.Socket> {
    const ips = await this.resolveChecked(t.host);
    const deadline = Date.now() + (this.o.connectTimeoutMs ?? 15_000);
    if (this.apify) {
      const a = this.apify;
      const user = who.apify;
      if (user === undefined) throw new UpstreamError('no username');
      if (!ips.length) throw new UpstreamError('unresolvable');
      const upHost = normalizeHost(a.hostname);
      const upIps = await this.resolve(upHost);
      // Apify's status host under another name or as a bare address: refused like the name itself
      const statusIps =
        upHost === APIFY_STATUS_HOST ? upIps : await this.resolve(APIFY_STATUS_HOST);
      const statusKeys = new Set(statusIps.map(addressKey));
      if (ips.some((ip) => statusKeys.has(addressKey(ip)))) throw new Refused();
      if (!upIps.length) throw new UpstreamError('upstream unresolvable');
      if (!a.allowLocalUpstream && upIps.some((ip) => this.blocked(ip)))
        throw new UpstreamError('upstream refused');
      // plain HTTP is sent to the Apify Proxy as an ordinary forward-proxy request: just a connection to it
      if (forward) return firstOf(upIps, (ip, ms) => connectDirect(ip, a.port, ms), deadline);
      const bare = a.hostname.replace(/^\[|\]$/g, '');
      const upstream = new URL(`http://${bare.includes(':') ? `[${bare}]` : bare}:${a.port}`);
      return firstOf(
        upIps,
        (ip, ms) => openUpstreamTunnel(upstream, ip, t, who, ms, { user, pass: a.password }),
        deadline
      );
    }
    if (!this.picker) {
      if (!ips.length) throw new UpstreamError('unresolvable');
      // every checked address, in order, until one answers
      return firstOf(ips, (ip, ms) => connectDirect(ip, t.port, ms), deadline);
    }
    // the upstream resolves the destination itself; it was still checked here when it resolved
    const upstream = this.picker.pick(who.session);
    const upIps = await this.resolve(normalizeHost(upstream.hostname));
    if (!upIps.length) throw new UpstreamError('upstream unresolvable');
    if (upIps.some((ip) => this.blocked(ip))) throw new UpstreamError('upstream refused');
    return firstOf(upIps, (ip, ms) => openUpstreamTunnel(upstream, ip, t, who, ms), deadline);
  }
}

/** One spelling per address: IPv4-mapped as IPv4, IPv6 fully expanded, no zone. */
function addressKey(ip: string): string {
  const plain = plainAddress(ip);
  if (!plain.includes(':')) return plain;
  const h = expandV6(plain);
  return h ? h.map((x) => x.toString(16)).join(':') : plain;
}

/**
 * The first of `items` for which `f` succeeds, tried in order; the last error when none does.
 * Each attempt gets an equal share of the time left, so one that hangs cannot use up the others'.
 * @internal exported for tests
 */
export async function firstOf<T, R>(
  items: readonly T[],
  f: (x: T, ms: number) => Promise<R>,
  deadline: number
): Promise<R> {
  let last: unknown = new UpstreamError('unresolvable');
  for (let i = 0; i < items.length; i++) {
    const left = deadline - Date.now();
    if (left <= 0) {
      last = new UpstreamError('connect timeout');
      break;
    }
    try {
      return await f(items[i] as T, Math.max(1, Math.floor(left / (items.length - i))));
    } catch (e) {
      last = e;
    }
  }
  throw last;
}

function connectDirect(ip: string, port: number, timeoutMs: number): Promise<net.Socket> {
  if (timeoutMs <= 0) return Promise.reject(new UpstreamError('connect timeout'));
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
