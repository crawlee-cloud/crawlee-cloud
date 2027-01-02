/**
 * Webhook delivery from the API: sends the PENDING rows of
 * `webhook_deliveries` that are due, with the same claim, payload, retry
 * schedule and stored fields as the v1 runner's retry processor
 * (packages/runner/src/queue.ts: claimWebhookRetries, attemptWebhookDelivery,
 * scheduleRetry). KEEP-IN-SYNC with it: both write the same rows.
 *
 * It runs only when the API hosts runner protocol v2 (RUNNER_PROTOCOL_V2),
 * so an install with v2 runners only still delivers webhooks. v1 runners
 * can run their own processor at the same time: the claim pushes
 * `next_retry_at` forward in the statement that selects (FOR UPDATE SKIP
 * LOCKED), so a row is sent by one process at a time.
 */
import type pg from 'pg';
import { config } from '../config.js';
import { pool } from '../db/index.js';
import {
  parsePrivateAllowlist,
  publicErrorMessage,
  safeRequest,
  SafeRequestError,
} from '../lib/safe-http.js';
import { buildWebhookPayload, redactSecretsForStorage } from '../routes/webhooks.js';
import { applyWebhookTemplate } from './apply-template.js';

type Db = Pick<pg.Pool, 'query'>;

/** Seconds before attempt n+1 (the runner's RETRY_DELAYS). */
export const RETRY_DELAYS = [10, 30, 60, 300, 900];
const CLAIM_HORIZON_SECS = 600;
const BATCH = 10;
const TIMEOUT_MS = 30_000;

interface WebhookRow {
  id: string;
  request_url: string;
  payload_template: string | null;
  headers: Record<string, string> | null;
}

interface RunRow {
  id: string;
  actor_id: string;
  user_id: string;
  status: string;
  started_at: Date | null;
  finished_at: Date | null;
  default_dataset_id: string | null;
  default_key_value_store_id: string | null;
  default_request_queue_id: string | null;
  timeout_secs: number;
  memory_mbytes: number;
  build_id: string | null;
  build_number: string | null;
  exit_code: number | null;
  stats_json: Record<string, number> | null;
}

/** The claim of the runner's claimWebhookRetries. */
export async function claimDueDeliveries(
  db: Db
): Promise<Array<{ id: string; webhook_id: string; run_id: string; event_type: string }>> {
  const r = await db.query<{ id: string; webhook_id: string; run_id: string; event_type: string }>(
    `UPDATE webhook_deliveries
     SET next_retry_at = NOW() + INTERVAL '1 second' * $1
     WHERE id IN (
       SELECT id FROM webhook_deliveries
       WHERE status = 'PENDING' AND next_retry_at <= NOW()
       ORDER BY next_retry_at ASC
       LIMIT $2
       FOR UPDATE SKIP LOCKED
     ) AND status = 'PENDING'
     RETURNING id, webhook_id, run_id, event_type`,
    [CLAIM_HORIZON_SECS, BATCH]
  );
  return r.rows;
}

/** The runner's default payload (attemptWebhookDelivery), from a run row. */
export function payloadFor(run: RunRow, eventType: string) {
  const s = run.stats_json ?? {};
  const started = run.started_at ? new Date(run.started_at) : null;
  const finished = run.finished_at ? new Date(run.finished_at) : null;
  return buildWebhookPayload(eventType, {
    id: run.id,
    actorId: run.actor_id,
    userId: run.user_id,
    status: run.status,
    startedAt: started?.toISOString() ?? null,
    finishedAt: finished?.toISOString() ?? null,
    defaultDatasetId: run.default_dataset_id,
    defaultKeyValueStoreId: run.default_key_value_store_id,
    defaultRequestQueueId: run.default_request_queue_id,
    timeoutSecs: run.timeout_secs,
    memoryMbytes: run.memory_mbytes,
    buildId: run.build_id ?? null,
    buildNumber: run.build_number ?? null,
    exitCode: run.exit_code ?? null,
    stats: {
      inputBodyLen: s.inputBodyLen ?? 0,
      restartCount: s.restartCount ?? 0,
      resurrectCount: s.resurrectCount ?? 0,
      runTimeSecs:
        s.runTimeSecs ??
        (finished && started ? Math.round((finished.getTime() - started.getTime()) / 1000) : 0),
      computeUnits: s.computeUnits ?? 0,
    },
  });
}

const finalFailure = (db: Db, id: string) =>
  db.query(
    `UPDATE webhook_deliveries SET status = 'FAILED', finished_at = NOW(), next_retry_at = NULL WHERE id = $1`,
    [id]
  );

/** One attempt of one delivery (the runner's attemptWebhookDelivery). */
export async function attemptDelivery(
  db: Db,
  deliveryId: string,
  webhook: WebhookRow,
  run: RunRow,
  eventType: string,
  send: typeof safeRequest = safeRequest
): Promise<void> {
  let stored: string | null = null;
  try {
    const rawBody = JSON.stringify(
      applyWebhookTemplate(webhook.payload_template, { ...payloadFor(run, eventType) })
    );
    stored = redactSecretsForStorage(rawBody);
    const response = await send(webhook.request_url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', ...(webhook.headers ?? {}) },
      body: rawBody,
      timeoutMs: TIMEOUT_MS,
      allowPrivate: parsePrivateAllowlist(config.webhookAllowPrivateCidrs),
    });
    // receivers reachable only through the private allowlist are internal: keep their body out
    const body = response.privateTarget ? '' : response.body;
    if (response.ok) {
      await db.query(
        `UPDATE webhook_deliveries
         SET status = 'DELIVERED', attempt_count = attempt_count + 1,
             request_body = $1, response_status = $2, response_body = $3,
             finished_at = NOW(), next_retry_at = NULL
         WHERE id = $4`,
        [stored, response.status, body, deliveryId]
      );
    } else {
      await scheduleRetry(db, deliveryId, response.status, body, stored);
    }
  } catch (err) {
    const message = publicErrorMessage(err);
    if (err instanceof SafeRequestError && err.permanent) {
      await db.query(
        `UPDATE webhook_deliveries
         SET status = 'FAILED', attempt_count = attempt_count + 1,
             request_body = $1, response_status = NULL, response_body = $2,
             finished_at = NOW(), next_retry_at = NULL
         WHERE id = $3`,
        [stored, message, deliveryId]
      );
      return;
    }
    await scheduleRetry(db, deliveryId, null, message, stored);
  }
}

/** The runner's scheduleRetry: back off, or FAILED once max_attempts is reached. */
export async function scheduleRetry(
  db: Db,
  deliveryId: string,
  responseStatus: number | null,
  responseBody: string,
  requestBody: string | null
): Promise<void> {
  const d = await db.query<{ attempt_count: number; max_attempts: number }>(
    'SELECT attempt_count, max_attempts FROM webhook_deliveries WHERE id = $1',
    [deliveryId]
  );
  const row = d.rows[0];
  if (!row) return;
  const attempt = row.attempt_count + 1;
  if (attempt >= row.max_attempts) {
    await db.query(
      `UPDATE webhook_deliveries
       SET status = 'FAILED', attempt_count = $1, request_body = $2,
           response_status = $3, response_body = $4, finished_at = NOW(), next_retry_at = NULL
       WHERE id = $5`,
      [attempt, requestBody, responseStatus, responseBody, deliveryId]
    );
    return;
  }
  const delay = RETRY_DELAYS[attempt - 1] ?? RETRY_DELAYS[RETRY_DELAYS.length - 1]!;
  await db.query(
    `UPDATE webhook_deliveries
     SET attempt_count = $1, request_body = $2, response_status = $3, response_body = $4,
         next_retry_at = NOW() + INTERVAL '1 second' * $5
     WHERE id = $6`,
    [attempt, requestBody, responseStatus, responseBody, delay, deliveryId]
  );
}

/** Claims and sends what is due; returns how many rows it claimed. */
export async function processDueDeliveries(
  db: Db = pool,
  send: typeof safeRequest = safeRequest
): Promise<number> {
  const due = await claimDueDeliveries(db);
  for (const d of due) {
    const hook = await db.query<WebhookRow>('SELECT * FROM webhooks WHERE id = $1', [d.webhook_id]);
    if (!hook.rows[0]) {
      await finalFailure(db, d.id);
      continue;
    }
    const run = await db.query<RunRow>('SELECT * FROM runs WHERE id = $1', [d.run_id]);
    if (!run.rows[0]) {
      await finalFailure(db, d.id);
      continue;
    }
    await attemptDelivery(db, d.id, hook.rows[0], run.rows[0], d.event_type, send);
  }
  return due.length;
}

let timer: NodeJS.Timeout | null = null;
let running: Promise<void> | null = null;

/** Sends due deliveries now (coalesced with a pass already running). */
export function kickWebhookDelivery(): Promise<void> {
  running ??= (async () => {
    try {
      while ((await processDueDeliveries()) === BATCH) {
        /* a full batch: more may be due */
      }
    } catch (err) {
      console.error(`[webhooks] delivery pass failed: ${(err as Error).message}`);
    } finally {
      running = null;
    }
  })();
  return running;
}

/** Starts the 10-second delivery loop (the v1 runner's interval). */
export function startWebhookDelivery(intervalMs = 10_000): void {
  if (timer) return;
  timer = setInterval(() => void kickWebhookDelivery(), intervalMs);
  timer.unref();
}

export async function stopWebhookDelivery(): Promise<void> {
  if (timer) clearInterval(timer);
  timer = null;
  await running;
}
