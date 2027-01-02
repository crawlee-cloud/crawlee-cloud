/**
 * Run statuses: Apify's, and the mapping from the runner protocol v2
 * lifecycle (`@crawlee-cloud/runner-protocol`) to them. The protocol package
 * has no dependencies, so the list is kept here too; a test checks both
 * packages agree, status for status.
 */
import { RUN_STATUSES, TERMINAL_RUN_STATUSES, type RunStatus } from './constants.js';

/** The statuses that end a run. */
export type TerminalRunStatus = 'SUCCEEDED' | 'FAILED' | 'TIMED-OUT' | 'ABORTED';

/** Statuses a run passes through on its way to a terminal one. */
export const TRANSITIONAL_RUN_STATUSES: readonly RunStatus[] = ['TIMING-OUT', 'ABORTING'];

export function isRunStatus(value: string): value is RunStatus {
  return (RUN_STATUSES as readonly string[]).includes(value);
}

export function isTerminalRunStatus(value: string): value is TerminalRunStatus {
  return (TERMINAL_RUN_STATUSES as readonly string[]).includes(value);
}

/**
 * The runner protocol v2 run lifecycle, the control plane's internal
 * statuses. Same order as the protocol's `RUN_STATUSES`.
 */
export const PROTOCOL_RUN_STATUSES = [
  'QUEUED',
  'LEASED',
  'STARTING',
  'RUNNING',
  'ABORTING',
  'TIMING_OUT',
  'LOST',
  'SUCCEEDED',
  'FAILED',
  'ABORTED',
  'TIMED_OUT',
] as const;

export type ProtocolRunStatus = (typeof PROTOCOL_RUN_STATUSES)[number];

/**
 * Internal status → the status the API returns. A run waiting for or being
 * handed to a runner is READY; a LOST run (its runner stopped answering)
 * still reads as RUNNING inside the grace period, after which the protocol
 * fails it.
 */
export const APIFY_RUN_STATUS: Readonly<Record<ProtocolRunStatus, RunStatus>> = {
  QUEUED: 'READY',
  LEASED: 'READY',
  STARTING: 'READY',
  RUNNING: 'RUNNING',
  LOST: 'RUNNING',
  ABORTING: 'ABORTING',
  TIMING_OUT: 'TIMING-OUT',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  ABORTED: 'ABORTED',
  TIMED_OUT: 'TIMED-OUT',
};

export function toApifyRunStatus(status: ProtocolRunStatus): RunStatus {
  return APIFY_RUN_STATUS[status];
}

/**
 * The internal statuses that read as `status`: what a list filtered by an
 * Apify status has to match. In protocol order.
 */
export function protocolRunStatusesFor(status: RunStatus): ProtocolRunStatus[] {
  return PROTOCOL_RUN_STATUSES.filter((s) => APIFY_RUN_STATUS[s] === status);
}
