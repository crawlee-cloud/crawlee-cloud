/**
 * A run's default storages under the run's own path, as Apify serves them:
 *
 *   /v2/actor-runs/:runId/dataset/**          → /v2/datasets/<defaultDatasetId>/**
 *   /v2/actor-runs/:runId/key-value-store/**  → /v2/key-value-stores/<defaultKeyValueStoreId>/**
 *   /v2/actor-runs/:runId/request-queue/**    → /v2/request-queues/<defaultRequestQueueId>/**
 *
 * apify-client's `run(id).dataset()` / `.keyValueStore()` / `.requestQueue()`
 * (and the same under `actor(id).lastRun()`) address the storage this way,
 * with every method and query parameter of the storage's own endpoints. The
 * run is looked up for the caller (user-scoped), then the request is
 * forwarded to the storage route (lib/forward-request.ts), which checks
 * authentication, the run-token scope and ownership again and answers as it
 * would directly. A storage route that does not exist answers 404
 * page-not-found, as it would directly.
 *
 * GET /actor-runs/:runId/dataset/items and GET
 * /actor-runs/:runId/key-value-store/records/:key keep their own handlers in
 * runs.ts (the more specific route wins); everything else under the three
 * prefixes lands here.
 */
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import { query } from '../db/index.js';
import { authenticate } from '../auth/middleware.js';
import { forwardRequest, splitRawUrl, useRawBodyParser } from '../lib/forward-request.js';

/** Run path segment → storage collection path and the run column holding its ID. */
const RUN_STORAGES = {
  dataset: { collection: 'datasets', column: 'default_dataset_id', label: 'dataset' },
  'key-value-store': {
    collection: 'key-value-stores',
    column: 'default_key_value_store_id',
    label: 'key-value store',
  },
  'request-queue': {
    collection: 'request-queues',
    column: 'default_request_queue_id',
    label: 'request queue',
  },
} as const;

type RunStorageSegment = keyof typeof RUN_STORAGES;

/** Methods the storage routes use; HEAD follows GET automatically. */
const FORWARDED_METHODS = ['GET', 'POST', 'PUT', 'DELETE'] as const;

export const runStoragesRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);
  useRawBodyParser(fastify);

  for (const segment of Object.keys(RUN_STORAGES) as RunStorageSegment[]) {
    const { collection, column, label } = RUN_STORAGES[segment];

    const handler = async (
      request: FastifyRequest<{ Params: { runId: string } }>,
      reply: FastifyReply
    ) => {
      const result = await query<{ storage_id: string | null }>(
        `SELECT ${column} AS storage_id FROM runs WHERE id = $1 AND user_id = $2`,
        [request.params.runId, request.user!.id]
      );
      const storageId = result.rows[0]?.storage_id;
      if (!storageId) {
        reply.status(404);
        return {
          error: {
            type: 'record-not-found',
            message: result.rows[0] ? `Run has no default ${label}` : 'Run not found',
          },
        };
      }

      // ['', 'v2', 'actor-runs', runId, segment, ...rest]: everything after
      // the storage segment, still percent-encoded.
      const { segments, search } = splitRawUrl(request.url);
      const rest = segments.slice(5).join('/');
      const path = `/v2/${collection}/${encodeURIComponent(storageId)}${rest ? `/${rest}` : ''}`;
      return forwardRequest(fastify, request, reply, path, search);
    };

    fastify.route({
      method: [...FORWARDED_METHODS],
      url: `/actor-runs/:runId/${segment}`,
      handler,
    });
    fastify.route({
      method: [...FORWARDED_METHODS],
      url: `/actor-runs/:runId/${segment}/*`,
      handler,
    });
  }
};
