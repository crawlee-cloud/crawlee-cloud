/**
 * Apify's synchronous run endpoints, shared by actors and actor tasks
 * (#148):
 *
 *   POST .../run-sync                        start; answers the run object
 *   POST|GET .../run-sync-get-dataset-items  start, wait, answer the run's
 *                                            default dataset items
 *
 * Both start the run by injecting the request into the scope's run-start
 * route (`/v2/acts/<id>/runs` or `/v2/actor-tasks/<id>/runs`), so input,
 * options, scoping and the run-token rules are exactly that route's.
 */
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { publicUrls, withPublicUrls } from './public-urls.js';
import { isNonEmptyFormBody } from './run-body.js';
import { forwardRequest, splitRawUrl } from './forward-request.js';
import {
  waitForTerminal,
  markLongPoll,
  isTerminalStatus,
  type WaitAbortHandle,
} from './wait-for-terminal.js';
import { loadRun } from '../routes/runs.js';

/**
 * How long run-sync-get-dataset-items waits for the run, Apify's
 * MAX_ACTOR_JOB_SYNC_WAIT_SECS. Longer than most reverse proxies' idle
 * timeout (60 s): behind one, the connection can break first, as Apify
 * warns for its own endpoint. Mutable for tests only.
 */
export const runSyncLimits = { waitSecs: 300 };

/**
 * Run options of the start route; not passed on to the dataset items route
 * (which would ignore them anyway), so only dataset parameters reach it.
 */
const RUN_OPTION_PARAMS = new Set([
  'timeout',
  'memory',
  'build',
  'webhooks',
  'envVars',
  'waitForFinish',
  'maxItems',
  'maxTotalChargeUsd',
  'restartOnError',
  'forcePermissionLevel',
]);

/**
 * Inject a run start into `startPath` with this request's query string,
 * Authorization and body. `withBody: false` starts it with no body (the GET
 * variant: the actor's `{}` input, or the task's saved input).
 */
async function injectRunStart(
  fastify: FastifyInstance,
  request: FastifyRequest,
  startPath: string,
  withBody: boolean
) {
  const queryIndex = request.url.indexOf('?');
  const search = queryIndex === -1 ? '' : request.url.slice(queryIndex);
  const headers: Record<string, string> = {};
  if (request.headers.authorization) headers.authorization = request.headers.authorization;

  // Re-serialize the parsed body: injecting a parsed JSON string or number
  // would send it raw. A re-serialized body is sent as JSON, whatever it
  // arrived as — the form parser has already turned an empty
  // form-urlencoded body into `{}`, and re-sending that with the form
  // content type would store INPUT as the string "{}". Bodies the start
  // route refuses keep their raw form and content type so it answers them
  // with the same 415: Buffers (text/plain, octet-stream) and non-empty
  // form-urlencoded strings.
  let payload: string | Buffer | undefined;
  if (withBody) {
    if (request.headers['content-type']) headers['content-type'] = request.headers['content-type'];
    if (
      Buffer.isBuffer(request.body) ||
      isNonEmptyFormBody(request.headers['content-type'], request.body)
    ) {
      payload = request.body as string | Buffer;
    } else if (request.body !== undefined) {
      payload = JSON.stringify(request.body);
      headers['content-type'] = 'application/json';
    }
  }

  // The injected request would otherwise build its URLs (consoleUrl)
  // from light-my-request's localhost authority, not this request's.
  // (Awaited inside the callback: inject dispatches lazily, on then().)
  return withPublicUrls(
    publicUrls(request),
    async () =>
      await fastify.inject({
        method: 'POST',
        url: `${startPath}${search}`,
        headers,
        ...(payload !== undefined ? { payload } : {}),
      })
  );
}

/**
 * `run-sync`: start the run and relay the start route's status and JSON
 * answer: the run object, not the run's OUTPUT as on Apify
 * (docs/apify-compatibility.md). Waits only with `?waitForFinish=N`, like
 * the start route.
 */
export async function forwardRunSync(
  fastify: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  startPath: string
) {
  const res = await injectRunStart(fastify, request, startPath, true);
  reply.status(res.statusCode);
  const contentType = res.headers['content-type'];
  if (contentType) reply.header('content-type', contentType);
  return reply.send(res.payload);
}

/**
 * `run-sync-get-dataset-items`: start the run (POST: the body is the input,
 * as on the start route; GET: no input), wait until it finishes, at most
 * runSyncLimits.waitSecs, then answer its default dataset's items as
 * `GET /v2/datasets/:id/items` answers them for the same query (format,
 * fields, omit, clean, offset, limit, desc, ...), with Apify's 201.
 *
 *   - the start is refused (404, 400, 415, ...): that answer, unchanged;
 *   - the run doesn't finish in time: 408 `run-timeout-exceeded`, the run
 *     keeps going (as on Apify);
 *   - the run finishes but not SUCCEEDED: 400 `run-failed`, naming the run.
 */
export async function runSyncGetDatasetItems(
  fastify: FastifyInstance,
  request: FastifyRequest,
  reply: FastifyReply,
  startPath: string,
  waitAbort: (reply: FastifyReply) => WaitAbortHandle
) {
  const started = await injectRunStart(fastify, request, startPath, request.method === 'POST');
  if (started.statusCode !== 201) {
    reply.status(started.statusCode);
    const contentType = started.headers['content-type'];
    if (contentType) reply.header('content-type', contentType);
    return reply.send(started.payload);
  }
  const runId = started.json<{ data: { id: string } }>().data.id;

  const waitSecs = runSyncLimits.waitSecs;
  const abort = waitAbort(reply);
  let run;
  try {
    run = await waitForTerminal({
      load: () => loadRun(runId, request.user!.id),
      isTerminal: (r) => isTerminalStatus(r.status),
      waitSecs,
      maxWaitMs: waitSecs * 1000,
      signal: abort.signal,
      onWait: () => markLongPoll(request),
      onLoadError: (err) =>
        request.log.warn({ err, runId }, 'run-sync re-poll failed; answering with the last state'),
    });
  } finally {
    abort.dispose();
  }

  if (!run || !isTerminalStatus(run.status)) {
    reply.status(408);
    return {
      error: {
        type: 'run-timeout-exceeded',
        message: `Actor run exceeded the timeout of ${waitSecs} seconds for this API endpoint (run ID: ${runId})`,
      },
    };
  }
  if (run.status !== 'SUCCEEDED') {
    reply.status(400);
    return {
      error: {
        type: 'run-failed',
        message: `Actor run did not succeed (run ID: ${run.id}, status: ${run.status})`,
      },
    };
  }
  if (!run.default_dataset_id) {
    reply.status(404);
    return { error: { type: 'record-not-found', message: 'Dataset not found' } };
  }

  // The dataset parameters, byte for byte; the run options stay behind.
  const datasetQuery = splitRawUrl(request.url)
    .search.split('&')
    .filter((pair) => {
      if (pair === '') return false;
      const rawKey = pair.split('=', 1)[0]!;
      let key: string;
      try {
        key = decodeURIComponent(rawKey.replace(/\+/g, ' '));
      } catch {
        key = rawKey;
      }
      return !RUN_OPTION_PARAMS.has(key);
    })
    .join('&');

  return forwardRequest(
    fastify,
    request,
    reply,
    `/v2/datasets/${encodeURIComponent(run.default_dataset_id)}/items`,
    datasetQuery,
    { method: 'GET', status: (code) => (code === 200 ? 201 : code) }
  );
}
