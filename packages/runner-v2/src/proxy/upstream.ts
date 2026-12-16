/**
 * Opening a tunnel to a destination through an upstream proxy: HTTP(S) CONNECT or SOCKS5 (RFC 1928, with the
 * user/password method of RFC 1929). The upstream is always the parsed `URL` the spec check accepted; its address
 * is resolved and checked by the caller, which passes the checked IP here.
 */
import { createHash } from 'node:crypto';
import net from 'node:net';
import tls from 'node:tls';
import { expandV6, ipKind, normalizeHost } from '@crawlee-cloud/runner-protocol';
import type { ProxyUsername } from './username.js';

export class UpstreamError extends Error {}

/** `{session}` and `{country}` filled in, from a decoded userinfo part. */
export function fillPlaceholders(raw: string, u: ProxyUsername): string {
  return decodeURIComponent(raw)
    .replaceAll('{session}', u.session ?? '')
    .replaceAll('{country}', u.country ?? '');
}

/** Picks the upstream: a stable hash of the session, or round-robin without one. */
export class UpstreamPicker {
  private next = 0;
  constructor(readonly upstreams: readonly URL[]) {
    if (upstreams.length === 0) throw new Error('no upstreams');
  }
  pick(session: string | undefined): URL {
    const n = this.upstreams.length;
    if (session !== undefined) {
      const h = createHash('sha256').update(session).digest().readUInt32BE(0);
      return this.upstreams[h % n] as URL;
    }
    const u = this.upstreams[this.next % n] as URL;
    this.next = (this.next + 1) % n;
    return u;
  }
}

export function defaultPort(u: URL): number {
  if (u.port) return Number(u.port);
  if (u.protocol === 'https:') return 443;
  if (u.protocol === 'socks5:') return 1080;
  return 80;
}

/** A buffered reader over a socket, for the handshakes. */
class Reader {
  private buf = Buffer.alloc(0);
  private waiter: (() => void) | null = null;
  private failed: Error | null = null;
  private readonly onData = (d: Buffer) => {
    this.buf = Buffer.concat([this.buf, d]);
    this.waiter?.();
  };
  private readonly onEnd = () => {
    this.failed = new UpstreamError('upstream closed');
    this.waiter?.();
  };
  constructor(private readonly sock: net.Socket) {
    sock.on('error', this.onEnd);
    sock.on('data', this.onData);
    sock.on('end', this.onEnd);
    sock.on('close', this.onEnd);
  }
  /** Set by the socket's listeners, behind the narrowing of the checks above. */
  private failure(): Error | null {
    return this.failed;
  }
  private async wait(): Promise<void> {
    if (this.failed) throw this.failed;
    await new Promise<void>((r) => (this.waiter = r));
    this.waiter = null;
    const failed = this.failure();
    if (failed && this.buf.length === 0) throw failed;
  }
  async bytes(n: number): Promise<Buffer> {
    while (this.buf.length < n) await this.wait();
    const out = this.buf.subarray(0, n);
    this.buf = this.buf.subarray(n);
    return out;
  }
  /** Up to and including `\r\n\r\n`, at most `max` bytes. */
  async head(max: number): Promise<string> {
    for (;;) {
      const i = this.buf.indexOf('\r\n\r\n');
      if (i >= 0) {
        const out = this.buf.subarray(0, i + 4).toString('latin1');
        this.buf = this.buf.subarray(i + 4);
        return out;
      }
      if (this.buf.length > max) throw new UpstreamError('upstream header too large');
      await this.wait();
    }
  }
  /** Stops reading and hands back what was read past the handshake. */
  release(): void {
    this.sock.off('data', this.onData);
    this.sock.off('end', this.onEnd);
    this.sock.off('close', this.onEnd);
    this.sock.off('error', this.onEnd);
    this.sock.pause();
    if (this.buf.length) this.sock.unshift(this.buf);
  }
}

export interface TunnelTarget {
  /** A hostname or an IP literal (no brackets). */
  host: string;
  port: number;
}

/** Connects to the upstream at `ip` (already checked) and asks it for a tunnel to `target`. */
export async function openUpstreamTunnel(
  upstream: URL,
  ip: string,
  target: TunnelTarget,
  who: ProxyUsername,
  timeoutMs: number,
  /** Credentials to send as they are, with no placeholders filled (the Apify Proxy password may hold braces). */
  creds?: { user: string; pass: string }
): Promise<net.Socket> {
  const port = defaultPort(upstream);
  const hostname = normalizeHost(upstream.hostname);
  const sock: net.Socket =
    upstream.protocol === 'https:'
      ? tls.connect({
          host: ip,
          port,
          servername: ipKind(hostname) === 0 ? hostname : undefined,
          // identity is checked against the name in the URL, not the IP connected to
          checkServerIdentity: (_h, cert) => tls.checkServerIdentity(hostname, cert),
        })
      : net.connect({ host: ip, port });
  const timer = setTimeout(() => sock.destroy(new UpstreamError('upstream timeout')), timeoutMs);
  try {
    await new Promise<void>((resolve, reject) => {
      sock.once(upstream.protocol === 'https:' ? 'secureConnect' : 'connect', () => resolve());
      sock.once('error', reject);
    });
    const user = creds ? creds.user : fillPlaceholders(upstream.username, who);
    const pass = creds ? creds.pass : fillPlaceholders(upstream.password, who);
    const r = new Reader(sock);
    if (upstream.protocol === 'socks5:') await socks5Handshake(sock, r, target, user, pass);
    else await connectHandshake(sock, r, target, user, pass);
    r.release();
    return sock;
  } catch (e) {
    sock.destroy();
    throw e instanceof UpstreamError ? e : new UpstreamError('upstream failed');
  } finally {
    clearTimeout(timer);
  }
}

function authority(t: TunnelTarget): string {
  return `${ipKind(t.host) === 6 ? `[${t.host}]` : t.host}:${t.port}`;
}

async function connectHandshake(
  sock: net.Socket,
  r: Reader,
  t: TunnelTarget,
  user: string,
  pass: string
): Promise<void> {
  const a = authority(t);
  let head = `CONNECT ${a} HTTP/1.1\r\nHost: ${a}\r\n`;
  if (user || pass)
    head += `Proxy-Authorization: Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}\r\n`;
  sock.write(`${head}\r\n`);
  const res = await r.head(16 * 1024);
  if (!/^HTTP\/1\.[01] 2\d\d /.test(res)) throw new UpstreamError('upstream refused the tunnel');
}

async function socks5Handshake(
  sock: net.Socket,
  r: Reader,
  t: TunnelTarget,
  user: string,
  pass: string
): Promise<void> {
  const withAuth = user !== '' || pass !== '';
  sock.write(Buffer.from(withAuth ? [5, 2, 0, 2] : [5, 1, 0]));
  const [ver, method] = await r.bytes(2);
  if (ver !== 5) throw new UpstreamError('not a socks5 upstream');
  if (method === 2 && withAuth) {
    const u = Buffer.from(user);
    const p = Buffer.from(pass);
    if (u.length > 255 || p.length > 255) throw new UpstreamError('socks5 credentials too long');
    sock.write(Buffer.concat([Buffer.from([1, u.length]), u, Buffer.from([p.length]), p]));
    const [, status] = await r.bytes(2);
    if (status !== 0) throw new UpstreamError('socks5 auth failed');
  } else if (method !== 0) {
    throw new UpstreamError('socks5 method refused');
  }
  const kind = ipKind(t.host);
  let addr: Buffer;
  if (kind === 4) addr = Buffer.from([1, ...t.host.split('.').map(Number)]);
  else if (kind === 6) {
    const b = Buffer.alloc(17);
    b[0] = 4;
    const groups = expandV6(t.host) ?? [];
    groups.forEach((g, i) => b.writeUInt16BE(g, 1 + i * 2));
    addr = b;
  } else {
    const h = Buffer.from(t.host);
    if (h.length > 255) throw new UpstreamError('host too long');
    addr = Buffer.concat([Buffer.from([3, h.length]), h]);
  }
  const port = Buffer.alloc(2);
  port.writeUInt16BE(t.port);
  sock.write(Buffer.concat([Buffer.from([5, 1, 0]), addr, port]));
  const [v, rep, , atyp] = await r.bytes(4);
  if (v !== 5 || rep !== 0) throw new UpstreamError('socks5 connect refused');
  const rest = atyp === 1 ? 4 : atyp === 4 ? 16 : atyp === 3 ? ((await r.bytes(1))[0] ?? 0) : -1;
  if (rest < 0) throw new UpstreamError('socks5 bad reply');
  await r.bytes(rest + 2);
}
