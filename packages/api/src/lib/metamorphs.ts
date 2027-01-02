/**
 * The `runs.metamorphs` column (db/migrate.ts), written by
 * POST /v2/actor-runs/:runId/metamorph (routes/runs.ts).
 *
 * KEEP-IN-SYNC with packages/runner/src/queue.ts (StoredMetamorph,
 * previousActorIds): the runner reads the same entries to start the next
 * container and to match webhooks.
 */

/**
 * One metamorph. The first four fields are Apify's metamorph object;
 * `previousActorId` is the actor the run ran before it. `inputKey` is absent
 * for a metamorph without input: the new container keeps the input key the
 * previous one had.
 */
export interface StoredMetamorph {
  createdAt: string;
  actorId: string;
  buildId: string;
  inputKey?: string;
  previousActorId: string;
}

interface HasMetamorphs {
  actor_id: string | null;
  metamorphs?: StoredMetamorph[] | null;
}

/**
 * The actor a run was started as: before its first metamorph, or its
 * current actor when it never metamorphed.
 */
export function originalActorId(row: HasMetamorphs): string | null {
  return row.metamorphs?.[0]?.previousActorId ?? row.actor_id;
}

/**
 * The actors a metamorphed run ran before its current one (empty for a run
 * that never metamorphed). Their actor-scoped webhooks still fire for it:
 * the metamorph is transparent to whoever watches the actor they started.
 */
export function previousActorIds(row: Pick<HasMetamorphs, 'metamorphs'>): string[] {
  const metamorphs = Array.isArray(row.metamorphs) ? row.metamorphs : [];
  return [...new Set(metamorphs.map((m) => m.previousActorId).filter((id): id is string => !!id))];
}
