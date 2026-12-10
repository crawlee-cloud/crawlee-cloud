import type { ProtocolConfig, RunnerRecord } from './types.js';

export type RunnerHealth =
  | 'REVOKED'
  | 'DISCONNECTED'
  | 'OFFLINE'
  | 'UNHEALTHY'
  | 'DRAINING'
  | 'DRAINED'
  | 'ONLINE';

/** Last sign of life: the later of the stored last-seen time and an observed ping. */
export function lastSignOfLife(runner: RunnerRecord, lastPingAt?: number): number | null {
  const seen = runner.lastSeenAt;
  if (lastPingAt === undefined) return seen;
  return seen === null ? lastPingAt : Math.max(seen, lastPingAt);
}

/**
 * Runner status, computed on read (the host calls this when it wakes or when
 * someone asks). `OFFLINE` here is either the stored flag set by the offline
 * timer or a deadline already passed but not yet fired.
 */
export function runnerHealth(
  runner: RunnerRecord,
  now: number,
  config: Pick<ProtocolConfig, 'unhealthyAfterMs' | 'offlineAfterMs'>,
  lastPingAt?: number
): RunnerHealth {
  if (runner.revoked) return 'REVOKED';
  const last = lastSignOfLife(runner, lastPingAt);
  if (runner.offline || last === null || now - last >= config.offlineAfterMs) return 'OFFLINE';
  if (runner.connectionId === null) return 'DISCONNECTED';
  if (now - last >= config.unhealthyAfterMs) return 'UNHEALTHY';
  if (runner.mode === 'draining') return 'DRAINING';
  if (runner.mode === 'drained') return 'DRAINED';
  return 'ONLINE';
}
