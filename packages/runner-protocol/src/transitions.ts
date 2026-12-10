import type { RunStatus, TerminalRunStatus } from './types.js';

/**
 * Every legal run status change. The machine checks each transition against
 * this table; anything else is rejected as `illegal_transition`.
 */
export const RUN_TRANSITIONS: Readonly<Record<RunStatus, readonly RunStatus[]>> = {
  QUEUED: ['LEASED', 'ABORTED'],
  // Offer expired, declined or withdrawn → QUEUED; accepted → STARTING.
  LEASED: ['QUEUED', 'STARTING', 'ABORTED'],
  // The run timeout starts at accept, so a run can time out while STARTING.
  STARTING: ['RUNNING', 'FAILED', 'ABORTING', 'TIMING_OUT', 'LOST'],
  RUNNING: ['SUCCEEDED', 'FAILED', 'ABORTING', 'TIMING_OUT', 'TIMED_OUT', 'LOST'],
  // The lease lapsing while stopping finalises the stop (no LOST, no retry).
  ABORTING: ['ABORTED'],
  TIMING_OUT: ['TIMED_OUT'],
  // Recovery returns to the status the run had; grace expiry fails it.
  LOST: ['RUNNING', 'STARTING', 'FAILED', 'ABORTED'],
  SUCCEEDED: [],
  FAILED: [],
  ABORTED: [],
  TIMED_OUT: [],
};

export const RUN_STATUSES = Object.keys(RUN_TRANSITIONS) as RunStatus[];

export const TERMINAL_STATUSES: readonly TerminalRunStatus[] = [
  'SUCCEEDED',
  'FAILED',
  'ABORTED',
  'TIMED_OUT',
];

export function isTerminal(status: RunStatus): status is TerminalRunStatus {
  return (TERMINAL_STATUSES as readonly RunStatus[]).includes(status);
}

export function canTransition(from: RunStatus, to: RunStatus): boolean {
  return RUN_TRANSITIONS[from].includes(to);
}

/** Statuses in which a runner holds a lease (a container may exist). */
export const LEASE_HOLDING_STATUSES: readonly RunStatus[] = [
  'STARTING',
  'RUNNING',
  'ABORTING',
  'TIMING_OUT',
  'LOST',
];

/** Statuses that use one of the runner's slots. */
export const SLOT_USING_STATUSES: readonly RunStatus[] = ['LEASED', ...LEASE_HOLDING_STATUSES];
