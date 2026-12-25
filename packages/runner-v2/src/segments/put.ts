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
  /** This attempt's wall-clock limit; overrides the option. */
  timeoutMs?: number;
  /** Aborting it ends the attempt as a network error. */
  signal?: AbortSignal;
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
  /** From the runner's own config (tests only). Allows http to the literal 127.0.0.1 and [::1]. Never from a frame. */
  allowLoopbackHttp?: boolean;
  /** Wall clock of one attempt, connect to response headers. Default 120 s. */
  timeoutMs?: number;
  /** A lookup that has not answered by then counts as a network error. Default 5 s. */
  dnsTimeoutMs?: number;
}

let sharedLookup: LookupFn | null = null;
const defaultLookup: LookupFn = (host) =>
  (sharedLookup ??= resolverLookup(new dns.promises.Resolver({ timeout: 2_000, tries: 2 })))(host);

/** `localhost` is not here: a name is resolved by the system, a literal is not. */
const LOCAL_NAMES = new Set(['127.0.0.1', '::1']);

type Picked = { kind: 'ip'; ip: string } | { kind: 'refused' } | { kind: 'unresolved' };

/** The checked address to connect to, a refusal, or "unresolved" when the name cannot be resolved in time. */
async function pickAddress(
  host: string,
  loopbackOk: boolean,
  o: PutOptions,
  signal?: AbortSignal
): Promise<Picked> {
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
    let onAbort: (() => void) | undefined;
    const late = new Promise<string[]>((r) => {
      timer = setTimeout(() => r([]), o.dnsTimeoutMs ?? 5_000);
      // an abort (close of the run) ends the wait for a hung lookup at once
      onAbort = () => r([]);
      if (signal?.aborted) r([]);
      else signal?.addEventListener('abort', onAbort, { once: true });
    });
    try {
      ips = await Promise.race([(o.lookup ?? defaultLookup)(host), late]);
    } catch {
      ips = [];
    } finally {
      clearTimeout(timer);
      if (onAbort) signal?.removeEventListener('abort', onAbort);
    }
  }
  if (ips.length === 0) return { kind: 'unresolved' };
  // One resolution, every address checked, the first connected to: the answer cannot change between check and use.
  for (const ip of ips) if (blocked(ip)) return { kind: 'refused' };
  return { kind: 'ip', ip: ips[0] as string };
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
  const picked = await pickAddress(host, loopbackOk, o, req.signal);
  if (picked.kind === 'refused') return { kind: 'refused' };
  if (picked.kind === 'unresolved') return { kind: 'network' };
  const ip = picked.ip;
  const family = net.isIP(ip) === 6 ? 6 : 4;
  // the wall clock of this one attempt, connect to headers; a socket-idle timeout would never fire on a host that drips
  const timeoutMs = Math.max(1, req.timeoutMs ?? o.timeoutMs ?? 120_000);

  return new Promise<PutResult>((resolve) => {
    let done = false;
    const onAbort = (): void => {
      finish({ kind: 'network' });
      r.destroy();
    };
    const finish = (res: PutResult): void => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      req.signal?.removeEventListener('abort', onAbort);
      resolve(res);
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
        lookup: (_h: string, opts: unknown, cb: unknown) => {
          const all = typeof opts === 'object' && opts !== null && (opts as { all?: boolean }).all;
          const done2 = (typeof opts === 'function' ? opts : cb) as (...a: unknown[]) => void;
          if (all) done2(null, [{ address: ip, family }]);
          else done2(null, ip, family);
        },
      },
      (res) => {
        const ra = res.headers['retry-after'];
        // the status is the answer; the body is never read, so a host cannot hold the attempt open by dripping it
        finish({
          kind: 'status',
          status: res.statusCode ?? 0,
          retryAfterMs: retryAfterMs(Array.isArray(ra) ? ra[0] : ra),
        });
        res.destroy();
      }
    );
    const timer = setTimeout(() => {
      finish({ kind: 'network' });
      r.destroy();
    }, timeoutMs);
    r.on('upgrade', (_res, socket) => {
      finish({ kind: 'network' });
      socket.destroy();
      r.destroy();
    });
    r.on('error', () => finish({ kind: 'network' }));
    // whatever ends the request without an answer
    r.on('close', () => finish({ kind: 'network' }));
    if (req.signal?.aborted) onAbort();
    else req.signal?.addEventListener('abort', onAbort, { once: true });
    r.end(req.body);
  });
}
