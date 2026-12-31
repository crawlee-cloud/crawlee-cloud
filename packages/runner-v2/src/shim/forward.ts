/**
 * Forwards one request of the run's container to the enrolled API origin and streams the answer back.
 *
 *  - Bodies are streamed both ways (a large upload is never held in memory).
 *  - The run's own `Authorization` (or `?token=`) goes through as the container sent it; the runner's credentials
 *    are not substituted.
 *  - A `content-encoding: br` request body is decoded here and the header dropped (the API may not read it).
 *  - Hop-by-hop headers are dropped on both legs. The runner's access headers are added to the request (replacing
 *    any header of the same name from the container), and a response header of such a name is dropped.
 *  - A redirect is never followed. One that stays on the enrolled origin is passed back (an absolute Location is
 *    rewritten to the shim's own address); any other is 502.
 *  - Framing is always explicit upstream: a method that carries no body is refused when the container sends one
 *    (400), `Connection` tokens never remove framing or credentials, and the connections to the API belong to this
 *    shim alone (`agent`), so nothing of one run can be read by another.
 *  - Cookies are neither sent nor returned: the API's access cookies are the runner's, not the Actor's.
 *  - `X-Forwarded-*`, `Forwarded`, `X-Real-IP` and every `Cf-*` request header of the container are dropped: every
 *    request carries the runner's own access headers, so nothing the container says about itself may sit beside them.
 */
import http from 'node:http';
import https from 'node:https';
import { pipeline, PassThrough, Transform, type Readable } from 'node:stream';
import { createBrotliDecompress, createGunzip, createInflate } from 'node:zlib';
import { errorBody } from './server.js';

/** Largest decoded brotli body forwarded. */
export const MAX_DECODED_BYTES = 64 * 1024 * 1024;
/** How long a request body may stall before the request is cut. */
export const BODY_IDLE_MS = 60_000;
/** How long the rest of an over-cap body is read and dropped after the 413 went out, before the connection is cut. */
const OVERSIZE_DRAIN_MS = 300;
/** ... or this many more bytes, whichever comes first. */
const OVERSIZE_DRAIN_BYTES = 1024 * 1024;

export interface ForwardOptions {
  /** The enrolled origin. */
  upstream: string;
  /** Header names are matched case-insensitively. */
  extraHeaders: Record<string, string>;
  onFailure?: () => void;
  /** The connections to the API, owned by the shim. */
  agent?: http.Agent;
  /** The path and query to send: the same parse that was authorised. Default: the request's own. */
  path?: string;
  /** `http://host:port` of the shim, for rewriting a Location. */
  selfOrigin?: string;
  maxDecodedBytes?: number;
  bodyIdleMs?: number;
}

/** Methods that carry no body here: one sent anyway could be read as a second request upstream. */
const NO_BODY = new Set(['GET', 'HEAD', 'OPTIONS', 'TRACE', 'DELETE']);
/** Never removable through `Connection`. */
const PROTECTED = new Set(['content-length', 'transfer-encoding', 'authorization', 'host']);
const COOKIES = new Set(['cookie', 'cookie2', 'set-cookie', 'set-cookie2']);
/** Headers that describe the container's side of a proxy or an edge: the API must not take them for the runner's. */
const FORWARDING = new Set([
  'forwarded',
  'x-real-ip',
  'true-client-ip',
  'x-original-url',
  'x-rewrite-url',
  'x-client-ip',
  'x-cluster-client-ip',
]);
const isForwarding = (k: string) =>
  FORWARDING.has(k) || k.startsWith('x-forwarded-') || k.startsWith('cf-');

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
    for (const t of v.split(',')) {
      const n = t.trim().toLowerCase();
      if (n && !PROTECTED.has(n)) out.add(n);
    }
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
    if (HOP_BY_HOP.has(k) || drop.has(k) || mine.has(k) || COOKIES.has(k) || isForwarding(k))
      continue;
    // the Host of the upstream is set by the request itself; Expect is answered by this server, not the API
    if (k === 'host' || k === 'expect') continue;
    // the decoded body has another length and no encoding
    if (decoding && (k === 'content-encoding' || k === 'content-length')) continue;
    out[k] = v;
  }
  // the body is framed here, never left to what the container claimed
  if (decoding) out['transfer-encoding'] = 'chunked';
  else if (incoming['content-length'] === undefined && incoming['transfer-encoding'] !== undefined)
    out['transfer-encoding'] = 'chunked';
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
    if (HOP_BY_HOP.has(k) || drop.has(k) || mine.has(k) || COOKIES.has(k)) continue;
    out[k] = v;
  }
  return out;
}

const hasBody = (h: http.IncomingHttpHeaders) =>
  h['transfer-encoding'] !== undefined ||
  (h['content-length'] ?? '0').trim().replace(/^0+/, '') !== '';

/** Counts bytes and fails the stream past `max` (error code `ERR_DECODED_TOO_LARGE`). */
export function limit(max: number): Transform {
  let n = 0;
  return new Transform({
    transform(chunk: Buffer, _enc, cb) {
      n += chunk.length;
      if (n > max) {
        const e = new Error('decoded body too large') as NodeJS.ErrnoException;
        e.code = 'ERR_DECODED_TOO_LARGE';
        return cb(e);
      }
      cb(null, chunk);
    },
  });
}

function fail(res: http.ServerResponse, status: number, type: string, message: string): void {
  if (res.headersSent) return void res.destroy();
  res.statusCode = status;
  res.setHeader('content-type', 'application/json');
  res.end(errorBody(type, message));
}

/**
 * The decoder for a request's `content-encoding`: `null` when the body is not encoded (none, or `identity`),
 * `undefined` when the encoding is not one this shim reads (`br`, `gzip`, `x-gzip`, `deflate`).
 */
export function bodyDecoder(encoding: string | undefined): Transform | null | undefined {
  switch ((encoding ?? '').trim().toLowerCase()) {
    case '':
    case 'identity':
      return null;
    case 'br':
      return createBrotliDecompress();
    case 'gzip':
    case 'x-gzip':
      return createGunzip();
    case 'deflate':
      return createInflate();
    default:
      return undefined;
  }
}

const isBrotli = (v: string | undefined) => v?.trim().toLowerCase() === 'br';

export function forward(
  req: http.IncomingMessage,
  res: http.ServerResponse,
  o: ForwardOptions
): Promise<void> {
  return new Promise<void>((resolve) => {
    const origin = new URL(o.upstream);
    if (NO_BODY.has(req.method ?? '') && hasBody(req.headers)) {
      req.resume();
      res.setHeader('connection', 'close');
      fail(res, 400, 'bad_request', `${req.method} requests carry no body`);
      return resolve();
    }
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
        path: o.path ?? req.url,
        agent: o.agent,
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
        const out = responseHeaders(answer.headers, o.extraHeaders);
        if (REDIRECTS.has(status) && typeof location === 'string' && o.selfOrigin) {
          // an absolute address on the API would send the container around the shim
          if (/^([a-z][a-z0-9+.-]*:|\/\/)/i.test(location.trim())) {
            try {
              const u = new URL(location, origin);
              out.location = `${o.selfOrigin}${u.pathname}${u.search}${u.hash}`;
            } catch {
              /* checked above */
            }
          }
        }
        res.writeHead(status, answer.statusMessage, out);
        pipeline(answer, res, () => end());
      }
    );
    up.on('timeout', () => up.destroy(new Error('timeout')));
    // set when the decompress or limit stage was the first to fail: that is the container's error, not the API's
    let stageFailed = false;
    up.on('error', () => {
      // the stage's error, or the container's own request stream failing, is not the API's
      if (stageFailed || first === 'source') return end();
      o.onFailure?.();
      fail(res, 502, 'bad_gateway', 'the API could not be reached');
      end();
    });
    // the container went away: stop the upstream request too
    res.on('close', () => {
      if (!res.writableFinished) up.destroy();
      end();
    });
    // a body that stalls is cut, whoever is slow
    const idleMs = o.bodyIdleMs ?? BODY_IDLE_MS;
    let idle: NodeJS.Timeout | undefined;
    let overCap = false;
    const arm = () => {
      if (overCap) return;
      clearTimeout(idle);
      idle = setTimeout(() => {
        if (!res.headersSent) {
          res.statusCode = 408;
          res.setHeader('connection', 'close');
          res.end(errorBody('request_timeout', 'the request body stalled'), () => req.destroy());
        } else req.destroy();
        up.destroy();
      }, idleMs);
      idle.unref();
    };
    if (!req.complete) {
      // the timer measures the container being slow: it is paused while the pipe holds the body back (the API is
      // slow to drain) and re-armed when the body flows again
      arm();
      req.on('data', arm);
      req.on('pause', () => clearTimeout(idle));
      req.on('resume', () => {
        if (!req.complete) arm();
      });
      req.once('end', () => clearTimeout(idle));
    }
    res.once('close', () => clearTimeout(idle));
    // the decode path reads through a buffer stream of its own: a stage failing destroys the pipeline's streams, and
    // destroying the request itself would reset the connection before the answer reaches a client that is still sending
    let source: Readable = req;
    if (decoding) {
      const pt = new PassThrough();
      req.on('error', (e) => pt.destroy(e));
      req.once('close', () => {
        if (!req.complete) pt.destroy(new Error('request aborted'));
      });
      req.pipe(pt);
      source = pt;
    }
    let first: 'source' | 'stage' | 'up' | undefined;
    const note = (who: 'source' | 'stage' | 'up') => () => {
      first ??= who;
      if (who === 'stage') stageFailed = true;
    };
    source.once('error', note('source'));
    up.once('error', note('up'));
    const decoder = decoding ? createBrotliDecompress() : undefined;
    const limiter = decoding ? limit(o.maxDecodedBytes ?? MAX_DECODED_BYTES) : undefined;
    decoder?.once('error', note('stage'));
    limiter?.once('error', note('stage'));
    const stages: Array<Readable | Transform | http.ClientRequest> =
      decoder && limiter ? [source, decoder, limiter, up] : [source, up];
    pipeline(stages as [Readable, ...Transform[], http.ClientRequest], (e) => {
      if (!e) return;
      // any failure of the decode or limit stage is the container's (a body that cannot be decoded, or is too
      // large); a failure of the container's own stream or of the API leg is the leg's
      if (first === 'source') {
        // the container's own request stream failed (it went away): nobody is left to answer, and the API is not at fault
        up.destroy();
        res.destroy();
      } else if (first === 'stage' && !res.headersSent) {
        up.destroy();
        if (e.code === 'ERR_DECODED_TOO_LARGE') {
          // Node resets a connection it closes while the container is still sending, and the answer is lost with
          // it: so the answer goes out first and the rest of the body is read and dropped for a short grace
          // a body that has all arrived leaves nothing to reset: close after the answer. Else (still streaming) the
          // answer goes out and the rest is drained for a bounded time.
          const complete = req.complete;
          if (complete) res.setHeader('connection', 'close');
          fail(res, 413, 'payload_too_large', 'the decoded request body is too large');
          if (!complete) {
            // the stall timer is off from here: this window is the only bound
            overCap = true;
            clearTimeout(idle);
            const sock = req.socket;
            const cut = () => {
              clearTimeout(t);
              sock.destroy();
            };
            const t = setTimeout(cut, OVERSIZE_DRAIN_MS);
            t.unref();
            let dropped = 0;
            req.on('data', (c: Buffer) => {
              dropped += c.length;
              if (dropped > OVERSIZE_DRAIN_BYTES) cut();
            });
            req.once('end', () => clearTimeout(t));
            sock.once('close', () => clearTimeout(t));
            req.resume();
          }
        } else {
          res.setHeader('connection', 'close');
          fail(res, 400, 'bad_request', 'the request body is not valid brotli');
        }
      } else if (!res.headersSent) {
        o.onFailure?.();
        fail(res, 502, 'bad_gateway', 'the request could not be forwarded');
      } else res.destroy();
      end();
    });
  });
}
