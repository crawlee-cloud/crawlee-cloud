/**
 * The PUT of one segment to the URL a host granted. It uses `node:https` / `node:http`, not `fetch`, so the request
 * carries exactly the granted headers and the body, nothing else: no run token, no access headers, no cookies. It
 * follows no redirects, and it connects only to an address it resolved and checked itself (pinned; the Host header
 * and TLS server name stay the URL's name).
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import {
  isRefusedAddress,
  ipKind,
  normalizeHost,
  plainAddress,
} from '@crawlee-cloud/runner-protocol';
import { resolverLookup, type LookupFn } from '../proxy/gateway.js';
import { retryAfterMs } from '../retryAfter.js';

export interface PutRequest {
  url: string;
  /** Sent exactly as given. */
  headers: Record<string, string>;
  body: Buffer;
}

export type PutResult =
  | { kind: 'status'; status: number; retryAfterMs: number | null }
  /** The name resolved to (or is) an address a runner never connects to, or the URL is not allowed. */
  | { kind: 'refused' }
  /** No answer: connection error, reset, timeout. */
  | { kind: 'network' };

export interface PutOptions {
  /** All addresses of a name. Default: DNS through c-ares. */
  lookup?: LookupFn;
  /** Default `isRefusedAddress`. */
  isRefused?: (ip: string) => boolean;
  /** From the runner's own config (tests only). Allows http to localhost, 127.0.0.1 and [::1]. Never from a frame. */
  allowLoopbackHttp?: boolean;
  /** One attempt, connect to last byte. Default 120 s. */
  timeoutMs?: number;
  /** A lookup that has not answered by then counts as a network error. Default 5 s. */
  dnsTimeoutMs?: number;
}

let sharedLookup: LookupFn | null = null;
const defaultLookup: LookupFn = (host) =>
  (sharedLookup ??= resolverLookup(new dns.promises.Resolver({ timeout: 2_000, tries: 2 })))(host);

const LOCAL_NAMES = new Set(['localhost', '127.0.0.1', '::1']);

/** The checked address to connect to, 'refused', or null when the name cannot be resolved in time. */
async function pickAddress(
  host: string,
  loopbackOk: boolean,
  o: PutOptions
): Promise<string | 'refused' | null> {
  const refused = o.isRefused ?? isRefusedAddress;
  const blocked = (ip: string): boolean => {
    if (loopbackOk) {
      const p = plainAddress(ip);
      if (p === '::1' || /^127\./.test(p)) return false;
    }
    return refused(ip);
  };
  let ips: string[];
  if (ipKind(host) !== 0) ips = [host];
  else {
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<string[]>((r) => {
      timer = setTimeout(() => r([]), o.dnsTimeoutMs ?? 5_000);
    });
    try {
      ips = await Promise.race([(o.lookup ?? defaultLookup)(host), late]);
    } catch {
      ips = [];
    } finally {
      clearTimeout(timer);
    }
  }
  if (ips.length === 0) return null;
  // One resolution, every address checked, the first connected to: the answer cannot change between check and use.
  for (const ip of ips) if (blocked(ip)) return 'refused';
  return ips[0] as string;
}

export async function putSegment(req: PutRequest, o: PutOptions = {}): Promise<PutResult> {
  let u: URL;
  try {
    u = new URL(req.url);
  } catch {
    return { kind: 'refused' };
  }
  const host = normalizeHost(u.hostname);
  const secure = u.protocol === 'https:';
  if (!secure) {
    if (u.protocol !== 'http:' || !o.allowLoopbackHttp || !LOCAL_NAMES.has(host))
      return { kind: 'refused' };
  }
  if (u.username || u.password) return { kind: 'refused' };
  const loopbackOk = !secure && o.allowLoopbackHttp === true;
  const ip = await pickAddress(host, loopbackOk, o);
  if (ip === 'refused') return { kind: 'refused' };
  if (ip === null) return { kind: 'network' };
  const family = net.isIP(ip) === 6 ? 6 : 4;
  const timeoutMs = o.timeoutMs ?? 120_000;

  return new Promise<PutResult>((resolve) => {
    let done = false;
    const finish = (r: PutResult): void => {
      if (done) return;
      done = true;
      resolve(r);
    };
    const mod = secure ? https : http;
    const r = mod.request(
      {
        method: 'PUT',
        protocol: u.protocol,
        // the name (Host header, SNI, certificate check) stays; the connection goes to the checked address
        hostname: host,
        port: u.port === '' ? undefined : Number(u.port),
        path: `${u.pathname}${u.search}`,
        headers: req.headers,
        agent: false,
        timeout: timeoutMs,
        lookup: ((_h: string, opts: unknown, cb: unknown) => {
          const all = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all;
          const done2 = (typeof opts === 'function' ? opts : cb) as (...a: unknown[]) => void;
          if (all) done2(null, [{ address: ip, family }]);
          else done2(null, ip, family);
        }),
      },
      (res) => {
        const ra = res.headers['retry-after'];
        const status = res.statusCode ?? 0;
        res.resume();
        res.on('error', () => finish({ kind: 'network' }));
        res.on('end', () =>
          finish({
            kind: 'status',
            status,
            retryAfterMs: retryAfterMs(Array.isArray(ra) ? ra[0] : ra),
          })
        );
        res.on('close', () => {
          if (!res.complete) finish({ kind: 'network' });
        });
      }
    );
    r.on('timeout', () => r.destroy(new Error('timeout')));
    r.on('error', () => finish({ kind: 'network' }));
    r.end(req.body);
  });
}
