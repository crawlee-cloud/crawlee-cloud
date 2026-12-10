import type { ProtocolState, RunRecord } from './types.js';

/** Shards a new state splits its runs into. Stored in the state, so it never changes for it. */
export const DEFAULT_RUN_SHARD_COUNT = 256;

/**
 * Shard key of a run: FNV-1a (32-bit) over the ID's UTF-16 code units,
 * modulo the state's shard count. Stable across runtimes and versions:
 * a persisted state depends on it.
 */
export function runShardKey(runId: string, shardCount: number): string {
  return String(runShardIndex(runId, shardCount));
}

/** `runShardKey` as a number (an object's integer keys index the same entry). */
export function runShardIndex(runId: string, shardCount: number): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < runId.length; i++) {
    h ^= runId.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return (h >>> 0) % shardCount;
}

const has = (o: object, k: string) => Object.prototype.hasOwnProperty.call(o, k);

/** A run by ID, or undefined. */
export function getRun(state: ProtocolState, runId: string): RunRecord | undefined {
  // Shard keys are integers: no inherited property can answer for one.
  const shard = state.runShards[runShardIndex(runId, state.runShardCount)];
  return shard !== undefined && has(shard, runId) ? shard[runId] : undefined;
}

/** Every run in the state, in no particular order. */
export function listRuns(state: ProtocolState): RunRecord[] {
  const out: RunRecord[] = [];
  // No spread: a shard has no size limit, and spreading a huge one throws.
  for (const shard of Object.values(state.runShards)) {
    for (const run of Object.values(shard)) out.push(run);
  }
  return out;
}

/** IDs of the queued runs, all classes merged, oldest first (queue position). */
export function listQueued(state: ProtocolState): string[] {
  return Object.values(state.queued)
    .flat()
    .map((id) => getRun(state, id)!)
    .sort((a, b) => a.order - b.order)
    .map((r) => r.id);
}
