import { z } from 'zod';
import { RUN_STATUSES } from '../constants.js';
import { zBoolQuery, zIsoDatetime } from './common.js';

export const UpdateRunSchema = z.object({
  status: z.enum(RUN_STATUSES).optional(),
  statusMessage: z.string().max(1000).optional(),
});

/**
 * Querystring shape for GET /v2/actor-runs and GET /v2/acts/:actorId/runs.
 * All fields are optional; defaults are applied in the route. limit caps at
 * 200 to bound DB scan + JSON payload size — operators triaging at scale want
 * quick pages, not 1000-row dumps.
 *
 * Non-strict on purpose: unknown Apify params are stripped, not rejected.
 */
export const ListRunsQuerySchema = z.object({
  // ABORTING and TIMING-OUT are included on the read path even though no
  // current code path sets them — the dashboard groups ABORTING with ABORTED,
  // and Apify clients (e.g. the MCP get-actor-run-list tool) may filter by
  // TIMING-OUT. apify-client sends a status array comma-joined
  // (`SUCCEEDED,FAILED`), so a comma-separated list is accepted too; a
  // repeated `?status=` param arrives as an array and is flattened.
  status: z
    .union([z.string(), z.array(z.string())])
    .transform((v) =>
      (Array.isArray(v) ? v : [v])
        .flatMap((s) => s.split(','))
        .map((s) => s.trim())
        .filter((s) => s !== '')
    )
    .pipe(z.array(z.enum(RUN_STATUSES)).min(1))
    .optional(),
  actorId: z.string().min(1).max(21).optional(),
  // Crawlee Cloud extension (dashboard): creation time, since inclusive,
  // until exclusive.
  since: zIsoDatetime.optional(),
  until: zIsoDatetime.optional(),
  // Apify's filters: run START time, both bounds inclusive. READY runs have
  // no started_at yet, so the route falls back to created_at for them.
  // Independent of since/until; when both are sent, all bounds apply.
  startedAfter: zIsoDatetime.optional(),
  startedBefore: zIsoDatetime.optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
  offset: z.coerce.number().int().min(0).max(1_000_000).optional(),
  // apify-client sends 1/0; absent defaults to newest-first.
  desc: zBoolQuery.transform((v) => v ?? true),
});

export type ListRunsQuery = z.infer<typeof ListRunsQuerySchema>;

/**
 * Querystring for GET /v2/actor-runs/histogram. `hours` controls the trailing
 * window AND the bucket count (one bucket per hour). Capped at 168 = 7d so the
 * generate_series spine never produces more than a week of rows.
 */
export const RunsHistogramQuerySchema = z.object({
  hours: z.coerce.number().int().min(1).max(168).optional(),
});

export type RunsHistogramQuery = z.infer<typeof RunsHistogramQuerySchema>;
