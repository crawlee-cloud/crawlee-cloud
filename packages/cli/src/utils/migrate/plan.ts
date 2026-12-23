/**
 * Migration plan: what would move from a source API to a target API.
 *
 * `plan()` only reads (GET). The result is plain data so that a later copy
 * step can reuse it: it lists every item that would be created (`items`) and
 * every name that already exists on the target (`conflicts`).
 */

import type { ApifyApiClient } from './client.js';
import { MigrateApiError, displayUrl } from './client.js';

export type ResourceKey =
  | 'actors'
  | 'versions'
  | 'builds'
  | 'tasks'
  | 'schedules'
  | 'webhooks'
  | 'datasets'
  | 'keyValueStores'
  | 'requestQueues'
  | 'runs'
  | 'unnamedStorages'
  | 'apiKeys'
  | 'users';

export type RowStatus = 'planned' | 'skipped' | 'not-moved';

export interface PlanRow {
  resource: ResourceKey;
  label: string;
  status: RowStatus;
  /** Items found on the source (0 for rows that are not moved). */
  count: number;
  /** Names (or identifying keys) that already exist on the target. */
  conflicts: string[];
  /** Estimated bytes to copy, when the source reports storage stats. */
  estimatedBytes?: number;
  note?: string;
  /** Source items that would be created; input for a later copy step. */
  items: PlanItem[];
}

export interface PlanItem {
  id: string;
  /** Name, or a derived key for resources without one (webhooks). */
  key: string;
  /** Safe to print: never contains a URL path, query or credentials. */
  label: string;
  conflict: boolean;
}

export interface EndpointInfo {
  url: string;
  version?: string;
  user?: string;
  /** Account id the API reports for the token (state-file identity). */
  userId?: string;
}

export interface MigrationPlan {
  source: EndpointInfo;
  target: EndpointInfo;
  rows: PlanRow[];
  estimatedBytes: number;
  /** True when some storages reported no size, so the byte total is a lower bound. */
  bytesIncomplete: boolean;
}

type Obj = Record<string, unknown>;

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);

async function endpointInfo(client: ApifyApiClient): Promise<EndpointInfo & { userId?: string }> {
  // Authenticated call first: it proves both reachability and the token.
  let me: unknown;
  try {
    me = await client.get('/v2/users/me');
  } catch (err) {
    if (err instanceof MigrateApiError && (err.status === 401 || err.status === 403)) {
      throw new MigrateApiError(
        `${displayUrl(client.baseUrl)} rejected the token (HTTP ${err.status})`,
        err.status
      );
    }
    throw err;
  }
  const meData = ((me as { data?: Obj } | null)?.data ?? {}) as Obj;
  const user = str(meData.username);
  const userId = str(meData.id);
  let version: string | undefined;
  try {
    const health = (await client.get('/health', false)) as Obj | null;
    version = str(health?.version);
  } catch {
    // /health is not part of the Apify API; the version is informational.
  }
  return { url: displayUrl(client.baseUrl), version, user, userId };
}

/** GET a list; a 404 means the API doesn't serve it. */
async function listOrMissing(client: ApifyApiClient, path: string): Promise<Obj[] | null> {
  try {
    return await client.listAll<Obj>(path);
  } catch (err) {
    if (err instanceof MigrateApiError && err.status === 404) return null;
    throw err;
  }
}

/** ids of Actors and tasks mapped to their names, for matching webhooks across APIs. */
interface NameMaps {
  actors: Map<string, string>;
  tasks: Map<string, string>;
}

const nameMap = (items: Obj[]): Map<string, string> =>
  new Map(items.map((i) => [String(i.id), str(i.name) ?? String(i.id)]));

/** Ad-hoc webhooks and webhooks bound to one run belong to that run, not to the account. */
function isMovableWebhook(w: Obj): boolean {
  if (w.isAdHoc === true) return false;
  const cond = (w.condition ?? {}) as Obj;
  return !str(cond.actorRunId);
}

function webhookKey(w: Obj, names: NameMaps): string {
  const events = Array.isArray(w.eventTypes) ? [...(w.eventTypes as string[])].sort() : [];
  const cond = (w.condition ?? {}) as Obj;
  const actorId = str(cond.actorId);
  const taskId = str(cond.actorTaskId);
  const scope = taskId
    ? `task:${names.tasks.get(taskId) ?? taskId}`
    : actorId
      ? `actor:${names.actors.get(actorId) ?? actorId}`
      : 'any';
  return `${str(w.requestUrl) ?? '(no url)'} [${events.join(',')}] ${scope}`;
}

/** Webhook id plus the URL's origin only: paths and queries often carry secrets. */
function webhookLabel(w: Obj): string {
  let origin = '(no url)';
  try {
    origin = new URL(str(w.requestUrl) ?? '').origin;
  } catch {
    origin = '(invalid url)';
  }
  return `${String(w.id ?? '?')} (${origin})`;
}

function buildRow(
  resource: ResourceKey,
  label: string,
  sourceItems: Obj[],
  targetKeys: Set<string>,
  keyOf: (o: Obj) => string,
  note?: string,
  labelOf: (o: Obj, key: string) => string = (_o, key) => key
): PlanRow {
  const items: PlanItem[] = sourceItems.map((o) => {
    const key = keyOf(o);
    return { id: String(o.id ?? ''), key, label: labelOf(o, key), conflict: targetKeys.has(key) };
  });
  return {
    resource,
    label,
    status: 'planned',
    count: items.length,
    conflicts: items.filter((i) => i.conflict).map((i) => i.label),
    note,
    items,
  };
}

function sumBytes(items: Obj[]): { bytes: number; unknown: number } {
  let bytes = 0;
  let unknown = 0;
  for (const it of items) {
    const stats = (it.stats ?? {}) as Obj;
    const n = [stats.storageBytes, stats.s3StorageBytes].find(
      (v): v is number => typeof v === 'number' && v > 0
    );
    if (n === undefined) unknown += 1;
    else bytes += n;
  }
  return { bytes, unknown };
}

const NOT_MOVED: Array<[ResourceKey, string, string]> = [
  ['requestQueues', 'Request queues', 'not moved: queue state belongs to a run'],
  ['runs', 'Run history', 'not moved'],
  ['unnamedStorages', 'Unnamed storages', 'not moved: they expire on their own'],
  ['apiKeys', 'API keys', 'not moved: create new keys on the target'],
  ['users', 'Users', 'not moved: accounts are created on the target'],
];

export async function plan(source: ApifyApiClient, target: ApifyApiClient): Promise<MigrationPlan> {
  const [sourceMe, targetMe] = [await endpointInfo(source), await endpointInfo(target)];
  const sourceInfo = sourceMe;
  const targetInfo = targetMe;
  const sourceUserId = sourceMe.userId;
  const rows: PlanRow[] = [];
  let estimatedBytes = 0;
  let unknownSizes = 0;

  // Actors, versions and builds.
  // my=1: without it Apify lists Store Actors too. Skip anything not owned by the source user.
  const ownedBySource = (a: Obj): boolean => {
    const username = str(a.username);
    const userId = str(a.userId);
    if (username && sourceInfo.user && username !== sourceInfo.user) return false;
    if (userId && sourceUserId && userId !== sourceUserId) return false;
    return true;
  };
  const srcActors = (await source.listAll<Obj>('/v2/acts?my=1')).filter(ownedBySource);
  const tgtActors = await target.listAll<Obj>('/v2/acts?my=1');
  rows.push(
    buildRow(
      'actors',
      'Actors',
      srcActors,
      new Set(tgtActors.map((a) => str(a.name) ?? '')),
      (a) => str(a.name) ?? String(a.id)
    )
  );

  const versionItems: Obj[] = [];
  const buildItems: Obj[] = [];
  for (const a of srcActors) {
    const id = encodeURIComponent(String(a.id));
    const name = str(a.name) ?? String(a.id);
    for (const v of await source.listAll<Obj>(`/v2/acts/${id}/versions`)) {
      versionItems.push({ id: v.id, name: `${name}@${str(v.versionNumber) ?? '?'}` });
    }
    for (const b of await source.listAll<Obj>(`/v2/acts/${id}/builds`)) {
      buildItems.push({ id: b.id, name: `${name}#${str(b.buildNumber) ?? String(b.id)}` });
    }
  }
  // Versions of an actor that already exists on the target are conflicts too.
  const tgtVersionKeys = new Set<string>();
  for (const a of tgtActors) {
    const id = encodeURIComponent(String(a.id));
    const name = str(a.name) ?? String(a.id);
    for (const v of await target.listAll<Obj>(`/v2/acts/${id}/versions`)) {
      tgtVersionKeys.add(`${name}@${str(v.versionNumber) ?? '?'}`);
    }
  }
  rows.push(
    buildRow('versions', 'Actor versions', versionItems, tgtVersionKeys, (o) => String(o.name))
  );
  const buildRowValue = buildRow(
    'builds',
    'Builds',
    buildItems,
    new Set(),
    (o) => String(o.name),
    'needs a build on the target (images are not copied)'
  );
  rows.push(buildRowValue);

  // Tasks: only when both APIs serve them.
  const [srcTasks, tgtTasks] = [
    await listOrMissing(source, '/v2/actor-tasks'),
    await listOrMissing(target, '/v2/actor-tasks'),
  ];
  if (srcTasks === null || tgtTasks === null) {
    const which =
      srcTasks === null && tgtTasks === null
        ? 'source and target'
        : srcTasks === null
          ? 'source'
          : 'target';
    rows.push({
      resource: 'tasks',
      label: 'Tasks',
      status: 'skipped',
      count: 0,
      conflicts: [],
      note: `skipped: /v2/actor-tasks is not served by the ${which}`,
      items: [],
    });
  } else {
    rows.push(
      buildRow(
        'tasks',
        'Tasks',
        srcTasks,
        new Set(tgtTasks.map((t) => str(t.name) ?? '')),
        (t) => str(t.name) ?? String(t.id)
      )
    );
  }

  // Schedules (would be created disabled).
  const [srcSchedules, tgtSchedules] = [
    await source.listAll<Obj>('/v2/schedules'),
    await target.listAll<Obj>('/v2/schedules'),
  ];
  rows.push(
    buildRow(
      'schedules',
      'Schedules',
      srcSchedules,
      new Set(tgtSchedules.map((s) => str(s.name) ?? '')),
      (s) => str(s.name) ?? String(s.id),
      'would be created disabled'
    )
  );

  // Webhooks have no name: compare by request URL, event types and the Actor or task
  // they are bound to (by name, since ids differ between APIs).
  const [srcHooks, tgtHooks] = [
    (await source.listAll<Obj>('/v2/webhooks')).filter(isMovableWebhook),
    (await target.listAll<Obj>('/v2/webhooks')).filter(isMovableWebhook),
  ];
  const srcNames: NameMaps = { actors: nameMap(srcActors), tasks: nameMap(srcTasks ?? []) };
  const tgtNames: NameMaps = { actors: nameMap(tgtActors), tasks: nameMap(tgtTasks ?? []) };
  rows.push(
    buildRow(
      'webhooks',
      'Webhooks',
      srcHooks,
      new Set(tgtHooks.map((w) => webhookKey(w, tgtNames))),
      (w) => webhookKey(w, srcNames),
      undefined,
      webhookLabel
    )
  );

  // Named storages, with sizes from their stats.
  for (const [resource, label, path] of [
    ['datasets', 'Datasets (named)', '/v2/datasets'],
    ['keyValueStores', 'Key-value stores (named)', '/v2/key-value-stores'],
  ] as const) {
    const [src, tgt] = [await source.listAll<Obj>(path), await target.listAll<Obj>(path)];
    const named = src.filter((s) => str(s.name));
    const row = buildRow(
      resource,
      label,
      named,
      new Set(tgt.map((t) => str(t.name) ?? '').filter(Boolean)),
      (s) => String(s.name)
    );
    const { bytes, unknown } = sumBytes(named);
    row.estimatedBytes = bytes;
    estimatedBytes += bytes;
    unknownSizes += unknown;
    rows.push(row);
  }

  for (const [resource, label, note] of NOT_MOVED) {
    rows.push({ resource, label, status: 'not-moved', count: 0, conflicts: [], note, items: [] });
  }

  return {
    source: sourceInfo,
    target: targetInfo,
    rows,
    estimatedBytes,
    bytesIncomplete: unknownSizes > 0,
  };
}
