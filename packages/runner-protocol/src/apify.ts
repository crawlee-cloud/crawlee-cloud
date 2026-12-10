import type { ApifyRunStatus, RunRecord, RunStatus } from './types.js';

/** Internal status → Apify run status (runner protocol v2, "Run lifecycle"). */
export const APIFY_STATUS: Readonly<Record<RunStatus, ApifyRunStatus>> = {
  QUEUED: 'READY',
  LEASED: 'READY',
  STARTING: 'READY',
  RUNNING: 'RUNNING',
  // Inside the grace period a lost run still reads as running. After it, the
  // run is FAILED in the state itself, with a status message.
  LOST: 'RUNNING',
  ABORTING: 'ABORTING',
  TIMING_OUT: 'TIMING-OUT',
  SUCCEEDED: 'SUCCEEDED',
  FAILED: 'FAILED',
  ABORTED: 'ABORTED',
  TIMED_OUT: 'TIMED-OUT',
};

export function toApifyStatus(status: RunStatus): ApifyRunStatus {
  return APIFY_STATUS[status];
}

/** The `status` and `statusMessage` the API returns for a run. */
export function apifyRunView(run: Pick<RunRecord, 'status' | 'statusMessage'>): {
  status: ApifyRunStatus;
  statusMessage: string | null;
} {
  return { status: APIFY_STATUS[run.status], statusMessage: run.statusMessage };
}

/** Accepts an internal status or an Apify status (`TIMED-OUT`, `READY`, ...). */
export function parseRequestedStatus(value: string): RunStatus | null {
  const normalised = value.toUpperCase().replace(/-/g, '_');
  if (normalised === 'READY') return 'QUEUED';
  return normalised in APIFY_STATUS ? (normalised as RunStatus) : null;
}
