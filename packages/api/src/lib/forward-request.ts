/**
 * Serve a request by injecting it, unchanged but for its path, into another
 * /v2 route and relaying that route's answer.
 *
 * Used by the routes that are only another name for an existing resource:
 * `/v2/acts/:actorId/runs/last/**` (the actor's last run, then the run's own
 * routes) and `/v2/actor-runs/:runId/{dataset,key-value-store,request-queue}/**`
 * (the run's default storage, then the storage's own routes). Apify serves
 * both families with the same methods, query parameters and answers as the
 * resource they name; forwarding gives exactly that without a second copy of
 * any handler, and without redirects (apify-client does not follow a
 * redirect for every method, and a redirect would drop PUT/POST bodies).
 *
 * The inner request goes through the whole pipeline again: authentication,
 * the run-token route scope (`auth/run-tokens.ts`) against the INNER route,
 * owner scoping, validation and the 404 envelope. The outer route only
 * resolves which resource is meant, so it cannot widen what a token reaches.
 *
 * What is carried over:
 *   - method, query string (`query`, already re-encoded by the caller), the
 *     Authorization, Content-Type and Accept headers;
 *   - the body as raw bytes: the forwarding plugins parse every content type
 *     as a Buffer (`rawBodyParser`), so a record value or an item batch
 *     reaches the inner route byte for byte and is parsed there as if it had
 *     been sent to it directly. A gzip request body was already decoded by
 *     @fastify/compress, so Content-Encoding is not forwarded;
 *   - the outer request's public URL bases (`withPublicUrls`), so `consoleUrl`
 *     and friends name the host the client called, not light-my-request's
 *     localhost.
 *
 * Accept-Encoding is NOT forwarded: the inner answer comes back
 * uncompressed and the outer reply is compressed once, by the outer
 * @fastify/compress, for the client that asked.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { publicUrls, withPublicUrls } from './public-urls.js';

/** Request headers the inner route needs. */
const FORWARDED_REQUEST_HEADERS = ['authorization', 'content-type', 'accept'] as const;

/**
 * Response headers not relayed: hop-by-hop and framing headers (the outer
 * reply sets its own), and CORS headers, which the outer request already
 * got from @fastify/cors (the inner request has no Origin).
 */
function isRelayedResponseHeader(name: string): boolean {
  const n = name.toLowerCase();
  return !(
    n === 'content-length' ||
    n === 'transfer-encoding' ||
    n === 'connection' ||
    n === 'keep-alive' ||
    n === 'date' ||
    n === 'vary' ||
    n.startsWith('access-control-')
  );
}

/**
 * Register on a plugin whose routes forward: keeps every body as the raw
 * bytes it arrived as. Encapsulated, so it changes only that plugin's routes.
 */
export function useRawBodyParser(fastify: FastifyInstance): void {
  fastify.removeAllContentTypeParsers();
  fastify.addContentTypeParser('*', { parseAs: 'buffer' }, (_req, body, done) => {
    done(null, body);
  });
}

/**
 * Split a raw request URL into its path segments (still percent-encoded, so
 * an encoded `/` in a record key stays inside its segment) and its query
 * string (without the `?`).
 */
export function splitRawUrl(url: string): { segments: string[]; search: string } {
  const q = url.indexOf('?');
  const path = q === -1 ? url : url.slice(0, q);
  return { segments: path.split('/'), search: q === -1 ? '' : url.slice(q + 1) };
}

export interface ForwardOptions {
  /**
   * Send the inner request with this method, without the outer body and
   * Content-Type (run-sync-get-dataset-items reads the run's items with a
   * GET whatever it was called with).
   */
  method?: 'GET';
  /** Map the inner status to the outer one (e.g. Apify's 201 for sync results). */
  status?: (innerStatus: number) => number;
}

/**
 * Inject `request` as `method path?query` and send the inner answer
 * (status, headers, raw body) as this request's reply.
 */
export async function forwardRequest(
  fastify: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  path: string,
  query: string,
  options: ForwardOptions = {}
): Promise<FastifyReply> {
  const headers: Record<string, string> = {};
  for (const name of FORWARDED_REQUEST_HEADERS) {
    if (options.method && name === 'content-type') continue;
    const value = request.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }

  const body = request.body;
  const payload = !options.method && Buffer.isBuffer(body) ? body : undefined;

  // Awaited inside the callback: inject dispatches lazily, on then().
  const res = await withPublicUrls(
    publicUrls(request),
    async () =>
      await fastify.inject({
        method: options.method ?? (request.method as 'GET' | 'POST' | 'PUT' | 'DELETE'),
        url: query ? `${path}?${query}` : path,
        headers,
        ...(payload !== undefined ? { payload } : {}),
      })
  );

  reply.status(options.status ? options.status(res.statusCode) : res.statusCode);
  for (const [name, value] of Object.entries(res.headers)) {
    if (value !== undefined && isRelayedResponseHeader(name)) {
      reply.header(name, value);
    }
  }
  return reply.send(res.rawPayload);
}
