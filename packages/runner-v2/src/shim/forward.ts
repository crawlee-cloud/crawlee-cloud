/**
 * Forwards one request of the run's container to the enrolled API origin and streams the answer back.
 *
 *  - Bodies are streamed both ways (a large upload is never held in memory).
 *  - The run's own `Authorization` (or `?token=`) goes through as the container sent it; the runner's credentials
 *    are not substituted.
 *  - A `content-encoding: br` request body is decoded here and the header dropped (the API may not read it).
 *  - Hop-by-hop headers are dropped on both legs. The runner's access headers are added to the request (replacing
 *    any header of the same name from the container), and a response header of such a name is dropped.
 *  - A redirect is never followed. One that stays on the enrolled origin is passed back as it is; any other is 502.
 */
import http from 'node:http';
import https from 'node:https';
import { pipeline, type Readable, type Transform } from 'node:stream';
import { createBrotliDecompress } from 'node:zlib';
import { errorBody } from './server.js';

export interface ForwardOptions {
  /** The enrolled origin. */
  upstream: string;
  /** Header names are matched case-insensitively. */
  extraHeaders: Record<string, string>;
  onFailure?: () => void;
}

/** RFC 9110 section 7.6.1, plus `host` and the proxy headers. */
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
/** How long an upstream may stay silent before the request is given up. */
const IDLE_MS = 300_000;
const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/** Names a `Connection` header marks as hop-by-hop for this leg. */
function connectionNames(h: string | string[] | undefined): Set<string> {
  const out = new Set<string>();
  for (const v of Array.isArray(h) ? h : h ? [h] : [])
    for (const t of v.split(',')) if (t.trim()) out.add(t.trim().toLowerCase());
  return out;
}

export function requestHeaders(
  incoming: http.IncomingHttpHeaders,
  extra: Record<string, string>,
  decoding: boolean
): http.OutgoingHttpHeaders {
  const drop = connectionNames(incoming.connection);
  const mine = new Set(Object.keys(extra).map((k) => k.toLowerCase()));
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(incoming)) {
    if (v === undefined) continue;
    if (HOP_BY_HOP.has(k) || drop.has(k) || mine.has(k)) continue;
    // the Host of the upstream is set by the request itself; Expect is answered by this server, not the API
    if (k === 'host' || k === 'expect') continue;
    // the decoded body has another length and no encoding
    if (decoding && (k === 'content-encoding' || k === 'content-length')) continue;
    out[k] = v;
  }
  for (const [k, v] of Object.entries(extra)) out[k.toLowerCase()] = v;
  return out;
}

export function responseHeaders(
  upstream: http.IncomingHttpHeaders,
  extra: Record<string, string>
): http.OutgoingHttpHeaders {
  const drop = connectionNames(upstream.connection);
  const mine = new Set(Object.keys(extra).map((k) => k.toLowerCase()));
  const out: http.OutgoingHttpHeaders = {};
  for (const [k, v] of Object.entries(upstream)) {
    if (v === undefined) continue;
    if (HOP_BY_HOP.has(k) || drop.has(k) || mine.has(k)) continue;
    out[k] = v;
  }
  return out;
}

function fail(res: http.ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) return void res.destroy();
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(errorBody(type, message));
}

const isBrotli = (v: string | undefined) => v?.trim().toLowerCase() === 'br';

export function forward(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  o: ForwardOptions
): Promise<void> {
  return new Promise<void>((resolve) => {
    const origin = new URL(o.upstream);
    const decoding = isBrotli(req.headers['content-encoding']);
    const client = origin.protocol === 'https:' ? https : http;
    let done = false;
    const end = () => {
      if (!done) {
        done = true;
        resolve();
      }
    };
    const up = client.request(
      {
        protocol: origin.protocol,
        hostname: origin.hostname.replace(/^\[|\]$/g, ''),
        port: origin.port || undefined,
        method: req.method,
        // origin-form was checked: only the path and query of the request are used
        path: req.url,
        headers: requestHeaders(req.headers, o.extraHeaders, decoding),
        // a redirect is never followed (node's client never does), and the host is the one the runner enrolled with
        setHost: true,
        timeout: IDLE_MS,
      },
      (answer) => {
        const status = answer.statusCode ?? 502;
        const location = answer.headers.location;
        if (REDIRECTS.has(status) && location !== undefined) {
          let same = false;
          try {
            same = new URL(location, origin).origin === origin.origin;
          } catch {
            same = false;
          }
          if (!same) {
            answer.resume();
            o.onFailure?.();
            fail(res, 502, 'bad_gateway', 'the API answered with a redirect that was not followed');
            return end();
          }
        }
        res.writeHead(
          status,
          answer.statusMessage,
          responseHeaders(answer.headers, o.extraHeaders)
        );
        pipeline(answer, res, () => end());
      }
    );
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', () => {
      o.onFailure?.();
      fail(res, 502, 'bad_gateway', 'the API could not be reached');
      end();
    });
    // the container went away: stop the upstream request too
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
      end();
    });
    const source: Readable = req;
    const stages: Array<Readable | Transform | http.ClientRequest> = decoding
      ? [source, createBrotliDecompress(), up]
      : [source, up];
    pipeline(stages as [Readable, ...Transform[], http.ClientRequest], (e) => {
      if (!e) return;
      // a body that cannot be decoded is the container's error; any other is the leg's
      if (
        !res.headersSent &&
        decoding &&
        (e as NodeJS.ErrnoException).code?.startsWith('ERR_BROTLI')
      ) {
        up.destroy();
        fail(res, 400, 'bad_request', 'the request body is not valid brotli');
      } else if (!res.headersSent) {
        o.onFailure?.();
        fail(res, 502, 'bad_gateway', 'the request could not be forwarded');
      } else res.destroy();
      end();
    });
  });
}
