import type { TimerRef } from './types.js';

/** Stable string key for a timer, for hosts that store timers by key. */
export function timerKey(timer: TimerRef): string {
  return timer.kind === 'offline' ? `offline:${timer.runnerId}` : `${timer.kind}:${timer.runId}`;
}

/** Inverse of `timerKey`. Returns null for anything that isn't a timer key. */
export function parseTimerKey(key: string): TimerRef | null {
  const i = key.indexOf(':');
  if (i <= 0 || i === key.length - 1) return null;
  const kind = key.slice(0, i);
  const id = key.slice(i + 1);
  if (kind === 'offline') return { kind, runnerId: id };
  if (kind === 'offer' || kind === 'lease' || kind === 'grace' || kind === 'run_timeout') {
    return { kind, runId: id };
  }
  return null;
}
