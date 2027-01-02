/**
 * Constants of the API contract that servers use outside validation too (run
 * statuses, webhook events, store page sizes, actor definition caps). Kept
 * free of zod so the `@crawlee-cloud/contract/helpers` entry point can export
 * them; the schemas import them from here.
 */

// Size caps for the build's actorDefinition (#112). Measured in UTF-8 bytes
// of the serialized value so a multi-byte README can't slip past a
// character-count check. The whole definition is capped too, since unknown
// keys pass through and would otherwise only be bounded by the server's
// 10 MB bodyLimit.
export const MAX_ACTOR_INPUT_SCHEMA_BYTES = 500 * 1024;
export const MAX_ACTOR_README_BYTES = 1024 * 1024;
export const MAX_ACTOR_DEFINITION_BYTES = 2 * 1024 * 1024;

/**
 * Every Apify run status — the single source for both the list filter and
 * PUT /v2/actor-runs/:runId, so the read and write paths cannot drift.
 * TIMING-OUT and ABORTING are transitional; the platform does not set them
 * itself today, but they are valid Apify states a client may write or filter.
 */
export const RUN_STATUSES = [
  'READY',
  'RUNNING',
  'SUCCEEDED',
  'FAILED',
  'TIMING-OUT',
  'TIMED-OUT',
  'ABORTING',
  'ABORTED',
] as const;

export type RunStatus = (typeof RUN_STATUSES)[number];

/** Statuses that end a run; PUT stamps finished_at when moving into one. */
export const TERMINAL_RUN_STATUSES: readonly RunStatus[] = [
  'SUCCEEDED',
  'FAILED',
  'TIMED-OUT',
  'ABORTED',
];

// Webhook event types Crawlee Cloud actually fires. Apify defines two more
// (ACTOR.RUN.CREATED, ACTOR.RUN.RESURRECTED) that we don't yet emit; rejecting
// subscriptions to them at submit-time is louder than accepting rows that
// silently never deliver. See docs/apify-compatibility.md for the gap row.
export const SUPPORTED_WEBHOOK_EVENTS = [
  'ACTOR.RUN.SUCCEEDED',
  'ACTOR.RUN.FAILED',
  'ACTOR.RUN.TIMED_OUT',
  'ACTOR.RUN.ABORTED',
] as const;

export const STORE_DEFAULT_LIMIT = 10;
export const STORE_MAX_LIMIT = 100;
// Apify's cap when items carry their input schema (the MCP server's
// MAX_LIMIT_WITH_INPUT_SCHEMA): schemas can be large.
export const STORE_MAX_LIMIT_WITH_INPUT_SCHEMA = 10;
export const STORE_MAX_OFFSET = 1_000_000;
