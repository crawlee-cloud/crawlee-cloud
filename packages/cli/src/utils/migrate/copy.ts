/**
 * Copy step of `crc migrate`: creates on the target what `plan()` found on
 * the source, in dependency order (Actors, versions, tasks, schedules,
 * webhooks, datasets, key-value stores).
 *
 * Rules that hold for every resource:
 * - nothing that already exists on the target is overwritten: a name conflict
 *   is skipped and reported;
 * - progress is recorded in the state file after each unit of work, so an
 *   interrupted run continues where it stopped without duplicating items;
 * - only failures that say something about one item (an HTTP 4xx/5xx) are
 *   recorded for that item; an unreachable API or an API that keeps answering
 *   429/503 stops the whole run, with the state kept.
 */

import type { ApifyApiClient } from './client.js';
import { MigrateApiError } from './client.js';
import type { MigrationPlan, PlanItem, PlanRow, ResourceKey } from './plan.js';
import type { StateStore } from './state.js';

type Obj = Record<string, unknown>;

export type CopyStatus = 'created' | 'already-copied' | 'skipped' | 'failed';

export interface CopyResult {
  resource: ResourceKey;
  /** Name (or source id for webhooks) of the resource. */
  key: string;
  status: CopyStatus;
  note?: string;
}

export interface CopyOptions {
  /** Parallel workers per phase (default 4). */
  concurrency?: number;
  /** Items per dataset page and keys per key-value store page (default 1000). */
  pageSize?: number;
  log: (line: string) => void;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v ? v : undefined);
const enc = encodeURIComponent;
const data = (body: unknown): Obj => ((body as { data?: Obj } | null)?.data ?? {}) as Obj;

/** Runs `fn` over `items` with at most `limit` in flight; the first thrown error wins. */
export async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<void>
): Promise<void> {
  let next = 0;
  let failure: unknown;
  let failed = false;
  const worker = async () => {
    while (!failed && next < items.length) {
      const item = items[next++] as T;
      try {
        await fn(item);
      } catch (err) {
        if (!failed) {
          failed = true;
          failure = err;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(limit, items.length)) }, worker));
  if (failed) throw failure;
}

/** Errors that mean the run cannot go on (not one item's fault). */
function isFatal(err: unknown): boolean {
  if (!(err instanceof MigrateApiError)) return true;
  return err.status === undefined || err.status === 429 || err.status === 503;
}

const rowOf = (plan: MigrationPlan, resource: ResourceKey): PlanRow | undefined =>
  plan.rows.find((r) => r.resource === resource);

export async function copy(
  plan: MigrationPlan,
  source: ApifyApiClient,
  target: ApifyApiClient,
  store: StateStore,
  opts: CopyOptions
): Promise<CopyResult[]> {
  const concurrency = opts.concurrency ?? 4;
  const pageSize = opts.pageSize ?? 1000;
  const results: CopyResult[] = [];
  const log = opts.log;

  const record = (resource: ResourceKey, key: string, status: CopyStatus, note?: string) => {
    results.push({ resource, key, status, note });
    log(`[${resource}] ${key}: ${status}${note ? ` (${note})` : ''}`);
  };

  /** Runs one item's work, turning an item-level HTTP failure into a failed result. */
  const guarded = async (resource: ResourceKey, key: string, work: () => Promise<void>) => {
    try {
      await work();
    } catch (err) {
      if (isFatal(err)) throw err;
      record(resource, key, 'failed', (err as Error).message);
    }
  };

  /** State/conflict gate shared by the simple resources. True when the item should be created. */
  const gate = (resource: ResourceKey, item: PlanItem, stateKey: string, conflictNote?: string) => {
    if (store.isDone(`${resource}:${stateKey}`)) {
      record(resource, item.label, 'already-copied');
      return false;
    }
    if (item.conflict) {
      record(resource, item.label, 'skipped', conflictNote ?? 'already on the target');
      return false;
    }
    return true;
  };
  const done = (resource: ResourceKey, stateKey: string) =>
    store.markDone(`${resource}:${stateKey}`);

  // Source actor id -> name, and the Actor names that exist on the target
  // once this run has created what it can.
  const actorItems = rowOf(plan, 'actors')?.items ?? [];
  const idToName = new Map(actorItems.map((i) => [i.id, i.key]));
  const onTarget = new Set<string>();
  const createdHere = new Map<string, string>(); // name -> source id, Actors this migration owns

  // ---- Actors
  await mapLimit(actorItems, concurrency, (item) =>
    guarded('actors', item.label, async () => {
      if (store.isDone(`actors:${item.key}`)) {
        onTarget.add(item.key);
        createdHere.set(item.key, item.id);
        record('actors', item.label, 'already-copied');
        return;
      }
      if (item.conflict) {
        onTarget.add(item.key);
        record(
          'actors',
          item.label,
          'skipped',
          'already on the target; its versions are left alone'
        );
        return;
      }
      const d = data(await source.get(`/v2/acts/${enc(item.id)}`));
      const run = (d.defaultRunOptions ?? {}) as Obj;
      // The image and build belong to the source's registry: they are not copied.
      const defaultRunOptions: Obj = {};
      for (const k of ['timeoutSecs', 'memoryMbytes', 'envVars']) {
        if (run[k] !== undefined && run[k] !== null) defaultRunOptions[k] = run[k];
      }
      const body: Obj = { name: item.key };
      for (const k of ['title', 'description', 'maxRetries', 'retryDelaySecs']) {
        if (d[k] !== undefined && d[k] !== null) body[k] = d[k];
      }
      if (Object.keys(defaultRunOptions).length > 0) body.defaultRunOptions = defaultRunOptions;
      await target.post('/v2/acts', body);
      await done('actors', item.key);
      onTarget.add(item.key);
      createdHere.set(item.key, item.id);
      record('actors', item.label, 'created');
    })
  );

  // ---- Versions (only of Actors this migration created)
  const versionItems = rowOf(plan, 'versions')?.items ?? [];
  const versionConflict = new Map(versionItems.map((i) => [i.key, i.conflict]));
  for (const item of versionItems) {
    const name = item.key.slice(0, item.key.lastIndexOf('@'));
    if (!createdHere.has(name)) {
      record('versions', item.label, 'skipped', 'the Actor is not created by this migration');
    }
  }
  await mapLimit([...createdHere], concurrency, ([name, id]) =>
    guarded('versions', name, async () => {
      for (const v of await source.listAll<Obj>(`/v2/acts/${enc(id)}/versions`)) {
        const num = str(v.versionNumber);
        if (!num) continue;
        const key = `${name}@${num}`;
        if (store.isDone(`versions:${key}`)) {
          record('versions', key, 'already-copied');
          continue;
        }
        if (versionConflict.get(key)) {
          record('versions', key, 'skipped', 'already on the target');
          continue;
        }
        const body: Obj = { versionNumber: num };
        for (const k of ['sourceType', 'sourceUrl', 'dockerfile', 'buildTag']) {
          if (v[k] !== undefined && v[k] !== null) body[k] = v[k];
        }
        if (Array.isArray(v.envVars)) {
          // Secret values cannot be read back, so they are not copied.
          body.envVars = (v.envVars as Obj[]).filter((e) => !e.isSecret);
        } else if (v.envVars && typeof v.envVars === 'object') {
          body.envVars = v.envVars;
        }
        await target.post(`/v2/acts/${enc(name)}/versions`, body);
        await done('versions', key);
        record('versions', key, 'created');
      }
    })
  );

  // ---- Builds are not copied
  const builds = new Map<string, number>();
  for (const b of rowOf(plan, 'builds')?.items ?? []) {
    const name = b.key.slice(0, b.key.lastIndexOf('#'));
    builds.set(name, (builds.get(name) ?? 0) + 1);
  }
  for (const [name, n] of builds) {
    record('builds', name, 'skipped', `${n} build(s) not copied: needs a build on the target`);
  }

  // ---- Tasks (the plan lists items only when both sides serve them)
  const taskRow = rowOf(plan, 'tasks');
  if (taskRow?.status === 'planned') {
    await mapLimit(taskRow.items, concurrency, (item) =>
      guarded('tasks', item.label, async () => {
        if (!gate('tasks', item, item.key)) return;
        const d = data(await source.get(`/v2/actor-tasks/${enc(item.id)}`));
        const actor = idToName.get(String(d.actId)) ?? str(d.actId);
        if (!actor || !onTarget.has(actor)) {
          record('tasks', item.label, 'failed', 'its Actor is not on the target');
          return;
        }
        let input = d.input;
        if (input === undefined) {
          try {
            input = await source.get(`/v2/actor-tasks/${enc(item.id)}/input`);
          } catch (err) {
            if (!(err instanceof MigrateApiError && err.status === 404)) throw err;
          }
        }
        const body: Obj = { actId: actor, name: item.key };
        if (d.options) body.options = d.options;
        if (input !== undefined) body.input = input;
        await target.post('/v2/actor-tasks', body);
        await done('tasks', item.key);
        record('tasks', item.label, 'created');
      })
    );
  } else if (taskRow) {
    record('tasks', 'tasks', 'skipped', taskRow.note);
  }

  // ---- Schedules, created disabled so nothing runs twice
  await mapLimit(rowOf(plan, 'schedules')?.items ?? [], concurrency, (item) =>
    guarded('schedules', item.label, async () => {
      if (!gate('schedules', item, item.key)) return;
      const d = data(await source.get(`/v2/schedules/${enc(item.id)}`));
      const actions = Array.isArray(d.actions) ? (d.actions as Obj[]) : [];
      const ref = str(d.actorId) ?? str(actions.find((a) => str(a.actorId))?.actorId);
      const actor = ref ? (idToName.get(ref) ?? ref) : undefined;
      if (!actor || !onTarget.has(actor)) {
        record('schedules', item.label, 'failed', 'its Actor is not on the target');
        return;
      }
      const body: Obj = {
        actorId: actor,
        name: item.key,
        cronExpression: d.cronExpression,
        isEnabled: false,
      };
      if (d.timezone) body.timezone = d.timezone;
      if (d.input !== undefined && d.input !== null) body.input = d.input;
      await target.post('/v2/schedules', body);
      await done('schedules', item.key);
      record('schedules', item.label, 'created', 'disabled');
    })
  );

  // ---- Webhooks, re-created from their definition
  const hooks = rowOf(plan, 'webhooks')?.items ?? [];
  await mapLimit(hooks, concurrency, (item) =>
    guarded('webhooks', item.label, async () => {
      if (!gate('webhooks', item, item.id)) return;
      const d = data(await source.get(`/v2/webhooks/${enc(item.id)}`));
      const body: Obj = {};
      for (const k of [
        'eventTypes',
        'requestUrl',
        'payloadTemplate',
        'headers',
        'headersTemplate',
        'description',
        'isEnabled',
        'ignoreSslErrors',
        'doNotRetry',
        'shouldInterpolateStrings',
      ]) {
        if (d[k] !== undefined && d[k] !== null) body[k] = d[k];
      }
      const cond = (d.condition ?? {}) as Obj;
      if (cond.actorTaskId || cond.actorRunId) {
        record('webhooks', item.label, 'skipped', 'scoped to a task or run; not copied');
        return;
      }
      const scope = str(cond.actorId) ?? str(d.actorId);
      if (scope) {
        const actor = idToName.get(scope) ?? scope;
        if (!onTarget.has(actor)) {
          record('webhooks', item.label, 'failed', 'its Actor is not on the target');
          return;
        }
        body.condition = { actorId: actor };
      }
      await target.post('/v2/webhooks', body);
      await done('webhooks', item.id);
      record('webhooks', item.label, 'created');
    })
  );
  if (hooks.length > 0) {
    log("Note: webhooks were re-created, so their receivers' signing secrets change.");
  }

  // ---- Named datasets, items streamed in pages
  await mapLimit(rowOf(plan, 'datasets')?.items ?? [], concurrency, (item) =>
    guarded('datasets', item.label, async () => {
      const name = item.key;
      if (store.isDone(`datasets:${name}`)) {
        record('datasets', name, 'already-copied');
        return;
      }
      const resuming = name in store.state.datasetOffsets;
      if (item.conflict && !resuming) {
        record('datasets', name, 'skipped', 'already on the target');
        return;
      }
      if (!resuming) {
        // Written before the dataset exists: a crash in between must not turn
        // our own half-copied dataset into a "conflict" on the next run.
        store.state.datasetOffsets[name] = 0;
        await store.save();
      }
      if (!item.conflict) await target.post(`/v2/datasets?name=${enc(name)}`, {});
      const total = numberOf(data(await source.get(`/v2/datasets/${enc(item.id)}`)).itemCount);
      let offset = store.state.datasetOffsets[name] ?? 0;
      // The target is the truth about what already arrived (a crash can fall
      // between a page landing and the state write).
      const there = numberOf(data(await target.get(`/v2/datasets/${enc(name)}`)).itemCount);
      if (there !== undefined && there >= offset && (total === undefined || there <= total)) {
        offset = there;
      }
      let last = '';
      let pushed = 0;
      for (let pages = 0; ; pages += 1) {
        if (total !== undefined && offset >= total) break;
        const raw = await source.getBytes(
          `/v2/datasets/${enc(item.id)}/items?offset=${offset}&limit=${pageSize}&format=json`
        );
        const text = raw.data.toString('utf8');
        let items: unknown;
        try {
          items = JSON.parse(text);
        } catch {
          throw new MigrateApiError(
            `dataset "${name}": the source returned items that are not JSON`
          );
        }
        if (!Array.isArray(items)) {
          throw new MigrateApiError(
            `dataset "${name}": the source returned items in an unknown shape`
          );
        }
        if (items.length === 0) break;
        if (text === last) {
          throw new MigrateApiError(`dataset "${name}": the source ignores offset; stopped paging`);
        }
        last = text;
        await target.post(`/v2/datasets/${enc(name)}/items`, items);
        offset += items.length;
        pushed += items.length;
        store.state.datasetOffsets[name] = offset;
        await store.save();
        log(`[datasets] ${name}: ${offset}${total !== undefined ? `/${total}` : ''} items`);
      }
      await done('datasets', name);
      record('datasets', name, 'created', `${pushed} items copied this run`);
    })
  );

  // ---- Named key-value stores, records with their content type
  await mapLimit(rowOf(plan, 'keyValueStores')?.items ?? [], concurrency, (item) =>
    guarded('keyValueStores', item.label, async () => {
      const name = item.key;
      if (store.isDone(`keyValueStores:${name}`)) {
        record('keyValueStores', name, 'already-copied');
        return;
      }
      const resuming = name in store.state.storeCursors;
      if (item.conflict && !resuming) {
        record('keyValueStores', name, 'skipped', 'already on the target');
        return;
      }
      if (!resuming) {
        store.state.storeCursors[name] = '';
        await store.save();
      }
      if (!item.conflict) await target.post(`/v2/key-value-stores?name=${enc(name)}`, {});
      let cursor = store.state.storeCursors[name] ?? '';
      let records = 0;
      for (;;) {
        const page = data(
          await source.get(
            `/v2/key-value-stores/${enc(item.id)}/keys?limit=${pageSize}` +
              (cursor ? `&exclusiveStartKey=${enc(cursor)}` : '')
          )
        );
        const keys = (Array.isArray(page.items) ? (page.items as Obj[]) : [])
          .map((k) => str(k.key))
          .filter((k): k is string => k !== undefined);
        await mapLimit(keys, concurrency, async (key) => {
          const rec = await source.getBytes(
            `/v2/key-value-stores/${enc(item.id)}/records/${enc(key)}`
          );
          await target.put(
            `/v2/key-value-stores/${enc(name)}/records/${enc(key)}`,
            rec.data,
            rec.contentType ?? 'application/octet-stream'
          );
        });
        records += keys.length;
        const next =
          str(page.nextExclusiveStartKey) ?? (keys.length > 0 ? keys[keys.length - 1] : undefined);
        if (page.isTruncated !== true || !next || next === cursor) break;
        cursor = next;
        store.state.storeCursors[name] = cursor;
        await store.save();
        log(`[keyValueStores] ${name}: ${records} records`);
      }
      await done('keyValueStores', name);
      record('keyValueStores', name, 'created', `${records} records copied this run`);
    })
  );

  return results;
}

function numberOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}
