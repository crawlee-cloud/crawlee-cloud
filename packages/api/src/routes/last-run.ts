/**
 * Apify's "last run" endpoint group:
 *
 *   GET  /v2/acts/:actorId/runs/last                 the run object
 *   *    /v2/acts/:actorId/runs/last/dataset/**      its default dataset
 *   *    /v2/acts/:actorId/runs/last/key-value-store/**
 *   *    /v2/acts/:actorId/runs/last/request-queue/**
 *   GET  /v2/acts/:actorId/runs/last/log             its log
 *   POST /v2/acts/:actorId/runs/last/{abort,reboot,metamorph,resurrect}
 *
 * (and the same under /v2/actors). `?status=` and `?origin=` pick the newest
 * run with that status / origin (lib/last-run.ts); no such run is 404
 * record-not-found, like Apify. Every other query parameter, the method and
 * the body belong to the endpoint that serves the run: the run object is
 * GET /v2/actor-runs/:runId's own answer (sendRun, so `waitForFinish` works
 * the same), and every sub-path is forwarded to /v2/actor-runs/<runId>/<sub>
 * (lib/forward-request.ts), which authenticates, scopes and answers it as if
 * it had been called directly. So a sub-path serves exactly what the run's
 * own path serves: reboot and metamorph answer 404 page-not-found until the
 * run routes implement them (metamorph: #150), and start working here with
 * no change. resurrect is a Crawlee Cloud extension here (Apify lists no
 * runs/last/resurrect); the run's own resurrect route is served.
 *
 * registerLastRunRoutes is the reusable part: actor tasks (#148) mount the
 * same group under /v2/actor-tasks/:actorTaskId/runs/last with their own
 * scope resolver (routes/actor-tasks.ts).
 */
import type { FastifyInstance, FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { LastRunQuerySchema } from '@crawlee-cloud/contract';
import { authenticate } from '../auth/middleware.js';
import { resolveActor, ACTOR_NOT_FOUND } from '../lib/resolve-actor.js';
import { findLastRunId, type LastRunScope } from '../lib/last-run.js';
import { forwardRequest, splitRawUrl, useRawBodyParser } from '../lib/forward-request.js';
import { createWaitAbortFactory } from '../lib/wait-for-terminal.js';
import { sendRun } from './runs.js';
import type { ActorsSegmentOptions } from './actors.js';

/** Sub-paths Apify serves under runs/last: storages (any depth) and single-segment actions. */
const STORAGE_SUBPATHS = new Set(['dataset', 'key-value-store', 'request-queue']);
const ACTION_SUBPATHS = new Set(['log', 'abort', 'reboot', 'metamorph', 'resurrect']);

/** The selectors this group consumes; not forwarded to the run's endpoint. */
const LAST_RUN_SELECTORS = new Set(['status', 'origin']);

const RUN_NOT_FOUND = { error: { type: 'record-not-found', message: 'Run not found' } };

export interface LastRunRoutesOptions<P> {
  /** Path of the scope resource within the plugin prefix, e.g. `/acts/:actorId`. */
  scopePath: string;
  /**
   * The caller's scope for `request`, or the 404 body to answer when the
   * scope resource (actor, task) does not exist for the caller.
   */
  resolveScope: (
    request: FastifyRequest<{ Params: P }>
  ) => Promise<LastRunScope | { notFound: unknown }>;
}

/**
 * Register the runs/last group under `${prefix}${scopePath}/runs/last`.
 * Call on an encapsulated plugin that runs `authenticate`: it switches that
 * plugin's body parsing to raw bytes for forwarding.
 */
export function registerLastRunRoutes<P>(
  fastify: FastifyInstance,
  { scopePath, resolveScope }: LastRunRoutesOptions<P>
): void {
  useRawBodyParser(fastify);
  const waitAbortSignal = createWaitAbortFactory(fastify);
  const base = `${scopePath}/runs/last`;
  // Raw path segments up to and including `last`; the sub-path follows.
  const baseDepth = `${fastify.prefix}${base}`.split('/').length;

  /** The last run's ID, or the 404 already set on `reply` (returned as `{ body }`). */
  async function lastRunId(
    request: FastifyRequest<{ Params: P }>,
    reply: FastifyReply
  ): Promise<{ runId: string } | { body: unknown }> {
    const filter = LastRunQuerySchema.parse(request.query);
    const scope = await resolveScope(request);
    if ('notFound' in scope) {
      reply.status(404);
      return { body: scope.notFound };
    }
    const runId = await findLastRunId(scope, filter);
    if (!runId) {
      reply.status(404);
      return { body: RUN_NOT_FOUND };
    }
    return { runId };
  }

  fastify.get<{ Params: P }>(base, async (request, reply) => {
    const found = await lastRunId(request, reply);
    if ('body' in found) return found.body;
    return sendRun(request, reply, found.runId, waitAbortSignal);
  });

  fastify.route<{ Params: P }>({
    method: ['GET', 'POST', 'PUT', 'DELETE'],
    url: `${base}/*`,
    handler: async (request, reply) => {
      const { segments, search } = splitRawUrl(request.url);
      const sub = segments.slice(baseDepth);
      const head = sub[0] ?? '';
      // Only what Apify serves here; anything else is an unknown route,
      // answered before any lookup with the platform's 404 envelope.
      if (!(STORAGE_SUBPATHS.has(head) || (ACTION_SUBPATHS.has(head) && sub.length === 1))) {
        reply.status(404);
        return {
          error: {
            type: 'page-not-found',
            message: `Route ${request.method} ${request.url.split('?')[0]} not found`,
          },
        };
      }

      const found = await lastRunId(request, reply);
      if ('body' in found) return found.body;

      // Drop the selectors, keep every other parameter byte for byte.
      const forwardedQuery = search
        .split('&')
        .filter((pair) => {
          if (pair === '') return false;
          const rawKey = pair.split('=', 1)[0]!;
          let key: string;
          try {
            key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
          } catch {
            key = rawKey;
          }
          return !LAST_RUN_SELECTORS.has(key);
        })
        .join('&');

      return forwardRequest(
        fastify,
        request,
        reply,
        `/v2/actor-runs/${encodeURIComponent(found.runId)}/${sub.join('/')}`,
        forwardedQuery
      );
    },
  });
}

/** The actor's runs/last group, registered once per actors segment like actorsRoutes. */
export const lastRunRoutes: FastifyPluginAsync<ActorsSegmentOptions> = async (
  fastify,
  opts = {}
) => {
  const segment = opts.actorsSegment ?? 'acts';
  fastify.addHook('preHandler', authenticate);

  registerLastRunRoutes<{ actorId: string }>(fastify, {
    scopePath: `/${segment}/:actorId`,
    resolveScope: async (request) => {
      const actor = await resolveActor(request.params.actorId, request.user!.id);
      return actor
        ? { userId: request.user!.id, actorId: actor.id }
        : { notFound: ACTOR_NOT_FOUND };
    },
  });
};
