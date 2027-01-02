/**
 * Creating a run, shared by `POST /v2/acts/:actorId/runs` and
 * `POST /v2/actor-tasks/:actorTaskId/runs` (#148): both resolve the input and
 * the run options their own way, then create the run and answer through
 * here, so a run started from a task is exactly a run of its actor plus the
 * task's ID.
 *
 * KEEP-IN-SYNC: the rerun endpoint (routes/runs.ts POST
 * /actor-runs/:runId/rerun) clones this creation flow — storage trio, INPUT
 * write, build stamp. Update both together. (Rerun copies the origin's
 * stored INPUT record as-is, so the body/query parsing in lib/run-body.ts
 * has no rerun counterpart.)
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { z } from 'zod';
import { nanoid } from 'nanoid';
import type { RunWebhookSchema } from '@crawlee-cloud/contract';
import { query } from '../db/index.js';
import { redis } from '../storage/redis.js';
import { selectRunBuildStamp } from './builds.js';
import { publicUrls, withPublicUrls } from './public-urls.js';
import { isNonEmptyFormBody } from './run-body.js';
import {
  waitForTerminal,
  isTerminalStatus,
  markLongPoll,
  type WaitAbortHandle,
} from './wait-for-terminal.js';
import { loadRun, formatRun, type RunRow } from '../routes/runs.js';

export interface NewRun {
  userId: string;
  /** A resolved `actors.id`. */
  actorId: string;
  /** The task the run is started from (`runs.actor_task_id`), if any. */
  actorTaskId?: string | null;
  /** Stored as the run's INPUT record (JSON). */
  input: unknown;
  timeoutSecs: number;
  memoryMbytes: number;
  envVars?: Record<string, string>;
  webhooks?: Array<z.infer<typeof RunWebhookSchema>>;
  /** meta.origin: ACTOR when an actor's own run token started it, API otherwise. */
  origin: 'API' | 'ACTOR';
}

/**
 * Create the run's default storages, its INPUT record, the READY run row
 * and its ad-hoc webhooks, and wake the runners. Returns the new row.
 */
export async function createRun(run: NewRun): Promise<RunRow> {
  const datasetId = nanoid();
  const kvStoreId = nanoid();
  const requestQueueId = nanoid();
  const runId = nanoid();

  // Default storages, owned by the run's owner.
  await query('INSERT INTO datasets (id, user_id) VALUES ($1, $2)', [datasetId, run.userId]);
  await query('INSERT INTO key_value_stores (id, user_id) VALUES ($1, $2)', [
    kvStoreId,
    run.userId,
  ]);
  await query('INSERT INTO request_queues (id, user_id) VALUES ($1, $2)', [
    requestQueueId,
    run.userId,
  ]);

  // Always store input in the KV store (the callers turn a missing input
  // into an empty object).
  const { putKVRecord } = await import('../storage/s3.js');
  await putKVRecord(kvStoreId, 'INPUT', JSON.stringify(run.input), 'application/json');

  // Stamp the run with the actor's most recent SUCCEEDED build so the
  // run row (and downstream webhook resource block) carries buildId /
  // buildNumber instead of null. NULL stays valid for actors that have
  // never been pushed — the runs API and webhook payload both tolerate
  // it.
  // buildNumber is the build's own number ("0.1.3"), the same value GET
  // /actor-builds/:id reports, not the bare version ("0.1").
  const buildStamp = await selectRunBuildStamp(run.actorId);
  const buildId = buildStamp?.build_id ?? null;
  const buildNumber = buildStamp?.build_number ?? null;

  // READY so a runner picks it up.
  const result = await query<Omit<RunRow, 'default_dataset_item_count'>>(
    `
      INSERT INTO runs (id, actor_id, user_id, status, default_dataset_id, default_key_value_store_id, default_request_queue_id, timeout_secs, memory_mbytes, build_id, build_number, origin, actor_task_id)
      VALUES ($1, $2, $3, 'READY', $4, $5, $6, $7, $8, $9, $10, $11, $12)
      RETURNING *
    `,
    [
      runId,
      run.actorId,
      run.userId,
      datasetId,
      kvStoreId,
      requestQueueId,
      run.timeoutSecs,
      run.memoryMbytes,
      buildId,
      buildNumber,
      run.origin,
      run.actorTaskId ?? null,
    ]
  );

  // Store runtime env vars in Redis if provided
  if (run.envVars && Object.keys(run.envVars).length > 0) {
    await redis.set(`run:${runId}:envVars`, JSON.stringify(run.envVars), 'EX', 86400);
  }

  // Persist per-run webhooks. Inserted as rows in the existing `webhooks`
  // table with run_id set so the runner's match query unions them in
  // alongside admin-configured (actor-scoped or global) webhooks. Headers
  // arrive Apify-shape as a JSON-string `headersTemplate` and are parsed
  // once at INSERT — Crawlee Cloud doesn't yet run header values through
  // the templating engine. Known SDK clients don't use {{vars}} in headers,
  // so this is non-blocking; full templating is tracked as a TODO in
  // docs/apify-compatibility.md.
  if (Array.isArray(run.webhooks) && run.webhooks.length > 0) {
    const persistedRunId = result.rows[0]!.id;
    for (const wh of run.webhooks) {
      let parsedHeaders: Record<string, string> | null = null;
      if (wh.headersTemplate) {
        try {
          parsedHeaders = JSON.parse(wh.headersTemplate) as Record<string, string>;
        } catch {
          // Malformed headersTemplate — webhook delivers without those headers,
          // operator can inspect via webhook_deliveries.
          parsedHeaders = null;
        }
      }
      await query(
        `INSERT INTO webhooks (id, user_id, event_types, request_url, payload_template, run_id, headers, is_enabled)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true)`,
        [
          nanoid(),
          run.userId,
          wh.eventTypes,
          wh.requestUrl,
          wh.payloadTemplate ?? null,
          persistedRunId,
          parsedHeaders ? JSON.stringify(parsedHeaders) : null,
        ]
      );
    }
  }

  // Notify Runner about new job
  await redis.publish('run:new', runId);

  // Its dataset was created above and is still empty.
  return { ...result.rows[0]!, default_dataset_item_count: 0 };
}

/**
 * Answer a run start: 201 with the full run object (apify-client 3
 * validates the start response as a run). `waitForFinish=N` (clamped to 60)
 * holds the response until the run is terminal or N seconds pass, like GET
 * /actor-runs/:runId.
 */
export async function replyWithNewRun(
  request: FastifyRequest,
  reply: FastifyReply,
  row: RunRow,
  waitForFinish: number,
  waitAbortSignal: (reply: FastifyReply) => WaitAbortHandle
) {
  reply.status(201);

  // The run exists from here on: a failure while waiting must not turn
  // into a 5xx, or apify-client retries the POST and starts a duplicate
  // run. Any wait error falls through to the creation response.
  if (waitForFinish > 0) {
    const abort = waitAbortSignal(reply);
    try {
      const run = await waitForTerminal({
        load: () => loadRun(row.id, request.user!.id),
        isTerminal: (r) => isTerminalStatus(r.status),
        waitSecs: waitForFinish,
        signal: abort.signal,
        // Only a request that actually waits leaves the latency histogram.
        onWait: () => markLongPoll(request),
      });
      // Only null if the run was deleted mid-wait; fall through to the
      // creation response below.
      if (run) return { data: formatRun(run, publicUrls(request)) };
    } catch (err) {
      request.log.warn(
        { err, runId: row.id },
        'waitForFinish failed after run start; returning the created run'
      );
    } finally {
      abort.dispose();
    }
  }

  return { data: formatRun(row, publicUrls(request)) };
}

/**
 * `run-sync`: start the run by injecting the request into the run-start
 * route at `startPath` (`/v2/acts/<id>/runs` or `/v2/actor-tasks/<id>/runs`)
 * and relay its status and JSON answer: the run object, not the run's
 * OUTPUT as on Apify (docs/apify-compatibility.md).
 *
 * Forwards body, query string (run options, `?token=`), Authorization and
 * Content-Type so the start route sees the request as sent.
 */
export async function forwardRunSync(
  fastify: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  startPath: string
) {
  const queryIndex = request.url.indexOf('?');
  const search = queryIndex === -1 ? '' : request.url.slice(queryIndex);
  const headers: Record<string, string> = {};
  if (request.headers.authorization) headers.authorization = request.headers.authorization;
  if (request.headers['content-type']) headers['content-type'] = request.headers['content-type'];

  // Re-serialize the parsed body: injecting a parsed JSON string or number
  // would send it raw. A re-serialized body is sent as JSON, whatever it
  // arrived as — the form parser has already turned an empty
  // form-urlencoded body into `{}`, and re-sending that with the form
  // content type would store INPUT as the string "{}". Bodies the start
  // route refuses keep their raw form and content type so it answers them
  // with the same 415: Buffers (text/plain, octet-stream) and non-empty
  // form-urlencoded strings.
  let payload: string | Buffer | undefined;
  if (
    Buffer.isBuffer(request.body) ||
    isNonEmptyFormBody(request.headers['content-type'], request.body)
  ) {
    payload = request.body as string | Buffer;
  } else if (request.body !== undefined) {
    payload = JSON.stringify(request.body);
    headers['content-type'] = 'application/json';
  }

  // The injected request would otherwise build its URLs (consoleUrl)
  // from light-my-request's localhost authority, not this request's.
  // (Awaited inside the callback: inject dispatches lazily, on then().)
  const res = await withPublicUrls(
    publicUrls(request),
    async () =>
      await fastify.inject({
        method: 'POST',
        url: `${startPath}${search}`,
        headers,
        ...(payload !== undefined ? { payload } : {}),
      })
  );
  reply.status(res.statusCode);
  const contentType = res.headers['content-type'];
  if (contentType) reply.header('content-type', contentType);
  return reply.send(res.payload);
}
