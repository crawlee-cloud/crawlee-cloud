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
import { has, type StateStore } from './state.js';

type Obj = Record<string, unknown>;

export type CopyStatus = 'created' | 'already-copied' | 'skipped' | 'failed' | 'partial';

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
const data = (body: unknown): Obj => (body as { data?: Obj } | null)?.data ?? {};

/** Runs `fn` over `items` with at most `limit` in flight; the first thrown error wins. */
export async function mapLimit<T>(
  items: T[],
  limit: number,
  fn: (item: T) => Promise<unknown>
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

/** One item or dataset failed for a reason that says nothing about the rest of the run. */
class ItemFailure extends Error {}

/** A dataset item page is POSTed in chunks whose JSON stays under this many bytes. */
/** Safety limits; `maxPages` is only reached by a source that never runs dry. */
export const limits = { maxPages: 100_000 };

export const MAX_POST_BYTES = 5 * 1024 * 1024;

/** Where the source version's code comes from, in the shape the target's version POST takes. */
function versionSource(v: Obj): { body: Obj } | { skip: string } {
  const type = str(v.sourceType);
  const urlKey = (
    { GIT_REPO: 'gitRepoUrl', TARBALL: 'tarballUrl', GITHUB_GIST: 'gitHubGistUrl' } as Obj
  )[type ?? ''] as string | undefined;
  const url = (urlKey ? str(v[urlKey]) : undefined) ?? str(v.sourceUrl);
  const body: Obj = {};
  if (type) body.sourceType = type;
  if (url) body.sourceUrl = url;
  if (url || (type !== 'SOURCE_FILES' && str(v.dockerfile))) return { body };
  return {
    skip:
      type === 'SOURCE_FILES'
        ? 'source files are not accepted by the target; the version was not copied'
        : 'no source the target can take (no URL or Dockerfile); the version was not copied',
  };
}

const CONFLICT_NOTE = 'exists on target, not created by this migration; versions/items not copied';

/** Allows at most `n` calls of `run` at once; slots are handed to waiters in order. */
export function limiter(n: number) {
  let active = 0;
  const waiting: Array<() => void> = [];
  return async <T>(fn: () => Promise<T>): Promise<T> => {
    if (active < n) active += 1;
    else await new Promise<void>((resolve) => waiting.push(resolve));
    try {
      return await fn();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else active -= 1;
    }
  };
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
  const guarded = async (
    resource: ResourceKey,
    key: string,
    work: () => Promise<void>
  ): Promise<boolean> => {
    try {
      await work();
      return true;
    } catch (err) {
      if (!(err instanceof ItemFailure) && isFatal(err)) throw err;
      record(resource, key, 'failed', (err as Error).message);
      return false;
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

  // Source actor id -> name; Actor name -> how the target is addressed
  // (the id of the Actor we created, or the name of one that was already there).
  const actorItems = rowOf(plan, 'actors')?.items ?? [];
  const idToName = new Map(actorItems.map((i) => [i.id, i.key]));
  const onTarget = new Map<string, string>();
  // Actors that are on the target but not ours to attach anything to, with the reason.
  const notOurs = new Map<string, string>();
  /** True (and reported) when the Actor is not one this migration can attach things to. */
  const actorMissing = (resource: ResourceKey, label: string, actor: string): boolean => {
    if (onTarget.has(actor)) return false;
    const why = notOurs.get(actor);
    if (why) record(resource, label, 'skipped', why);
    else record(resource, label, 'failed', 'its Actor is not on the target');
    return true;
  };
  const createdHere = new Map<string, { source: string; target: string }>();
  const owned = (resource: ResourceKey, name: string): string | undefined => {
    const k = `${resource}:${name}`;
    return has(store.state.created, k) ? store.state.created[k] : undefined;
  };
  const own = async (resource: ResourceKey, name: string, id: string) => {
    store.state.created[`${resource}:${name}`] = id;
    await store.save();
  };
  /** The target's id for a create response; the name when it carries none. */
  const idOf = (resp: unknown, name: string) => str(data(resp).id) ?? name;
  /** GET on the target; null when it is not there (404). */
  const lookup = async (path: string): Promise<Obj | null> => {
    try {
      return data(await target.get(path));
    } catch (err) {
      if (err instanceof MigrateApiError && err.status === 404) return null;
      throw err;
    }
  };
  /**
   * POST a create that is not idempotent. On a 429/503 it asks `probe` whether the
   * resource is already on the target (the write may have landed before the
   * answer was lost); if so it is adopted instead of posted again. Returns the
   * target id (or the name when the response carries none) and whether it was
   * found by the probe.
   */
  const create = async (
    path: string,
    body: unknown,
    name: string,
    probe: () => Promise<string | undefined>
  ): Promise<{ ref: string; adopted: boolean }> => {
    let found: string | undefined;
    const resp = await target.post(path, body, async () => {
      found = await probe();
      return found !== undefined;
    });
    return found !== undefined
      ? { ref: found, adopted: true }
      : { ref: idOf(resp, name), adopted: false };
  };
  const refOf = async (path: string, name: string) => {
    const d = await lookup(path);
    return d ? idOf({ data: d }, name) : undefined;
  };
  /** Finds an item of a target list; a missing list endpoint counts as not found. */
  const findIn = async (path: string, pred: (o: Obj) => boolean) => {
    try {
      return (await target.listAll<Obj>(path)).find(pred);
    } catch (err) {
      if (err instanceof MigrateApiError && err.status === 404) return undefined;
      throw err;
    }
  };
  const adoptedNote = (adopted: boolean, extra?: string) =>
    [adopted ? 'found on the target after a retry; not posted again' : undefined, extra]
      .filter(Boolean)
      .join('; ') || undefined;
  let envVarsCopied = false;

  // ---- Actors
  await mapLimit(actorItems, concurrency, (item) =>
    guarded('actors', item.label, async () => {
      const key = `actors:${item.key}`;
      const mine = owned('actors', item.key);
      if (store.isDone(key)) {
        const ref = mine ?? item.key;
        onTarget.set(item.key, ref);
        createdHere.set(item.key, { source: item.id, target: ref });
        record('actors', item.label, 'already-copied');
        return;
      }
      if (mine !== undefined) {
        // Created by an earlier run that stopped before finishing: continue into it.
        if (!(await lookup(`/v2/acts/${enc(mine)}`))) {
          notOurs.set(
            item.key,
            'its Actor was created by this migration and is gone from the target'
          );
          record('actors', item.label, 'skipped', 'the Actor this migration created is gone');
          return;
        }
        onTarget.set(item.key, mine);
        createdHere.set(item.key, { source: item.id, target: mine });
        await done('actors', item.key);
        record('actors', item.label, 'created', 'resumed');
        return;
      }
      if (item.conflict) {
        notOurs.set(
          item.key,
          'its Actor already exists on the target and was not created by this migration'
        );
        record('actors', item.label, 'skipped', CONFLICT_NOTE);
        return;
      }
      const d = data(await source.get(`/v2/acts/${enc(item.id)}`));
      const run = (d.defaultRunOptions ?? {}) as Obj;
      // The image and build belong to the source's registry: they are not copied.
      const defaultRunOptions: Obj = {};
      for (const k of ['timeoutSecs', 'memoryMbytes', 'envVars']) {
        if (run[k] !== undefined && run[k] !== null) defaultRunOptions[k] = run[k];
      }
      if (defaultRunOptions.envVars !== undefined) envVarsCopied = true;
      const body: Obj = { name: item.key };
      for (const k of ['title', 'description', 'maxRetries', 'retryDelaySecs']) {
        if (d[k] !== undefined && d[k] !== null) body[k] = d[k];
      }
      if (Object.keys(defaultRunOptions).length > 0) body.defaultRunOptions = defaultRunOptions;
      const { ref } = await create('/v2/acts', body, item.key, () =>
        refOf(`/v2/acts/${enc(item.key)}`, item.key)
      );
      await own('actors', item.key, ref);
      await done('actors', item.key);
      onTarget.set(item.key, ref);
      createdHere.set(item.key, { source: item.id, target: ref });
      record('actors', item.label, 'created');
    })
  );
  if (envVarsCopied) {
    log('Note: Actor default environment variables are copied as they are (secret values too).');
  }

  // ---- Versions (only of Actors this migration created)
  const versionItems = rowOf(plan, 'versions')?.items ?? [];
  const versionConflict = new Map(versionItems.map((i) => [i.key, i.conflict]));
  for (const item of versionItems) {
    const name = item.key.slice(0, item.key.lastIndexOf('@'));
    if (!createdHere.has(name)) {
      record('versions', item.label, 'skipped', 'the Actor is not created by this migration');
    }
  }
  await mapLimit([...createdHere], concurrency, ([name, ids]) =>
    guarded('versions', name, async () => {
      let failedVersions = 0;
      for (const v of await source.listAll<Obj>(`/v2/acts/${enc(ids.source)}/versions`)) {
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
        const ok = await guarded('versions', key, async () => {
          const src = versionSource(v);
          if ('skip' in src) {
            record('versions', key, 'skipped', src.skip);
            return;
          }
          const body: Obj = { versionNumber: num, ...src.body };
          for (const k of ['dockerfile', 'buildTag']) {
            if (v[k] !== undefined && v[k] !== null) body[k] = v[k];
          }
          if (Array.isArray(v.envVars)) {
            // Secret values cannot be read back, so they are not copied.
            body.envVars = (v.envVars as Obj[]).filter((e) => !e.isSecret);
          } else if (v.envVars && typeof v.envVars === 'object') {
            body.envVars = v.envVars;
          }
          const { adopted } = await create(
            `/v2/acts/${enc(ids.target)}/versions`,
            body,
            num,
            async () =>
              (await findIn(`/v2/acts/${enc(ids.target)}/versions`, (o) => o.versionNumber === num))
                ? num
                : undefined
          );
          await done('versions', key);
          record('versions', key, 'created', adoptedNote(adopted));
        });
        if (!ok) failedVersions += 1;
      }
      if (failedVersions > 0) {
        const note = `${failedVersions} version(s) failed; the rest were copied`;
        const earlier = results.find((r) => r.resource === 'actors' && r.key === name);
        if (earlier) {
          // One result per Actor: the version failure replaces its earlier one.
          earlier.status = 'partial';
          earlier.note = note;
          log(`[actors] ${name}: partial (${note})`);
        } else {
          record('actors', name, 'partial', note);
        }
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
        if (!actor) {
          record('tasks', item.label, 'failed', 'its Actor is not on the target');
          return;
        }
        if (actorMissing('tasks', item.label, actor)) return;
        let input = d.input;
        if (input === undefined) {
          try {
            input = await source.get(`/v2/actor-tasks/${enc(item.id)}/input`);
          } catch (err) {
            if (!(err instanceof MigrateApiError && err.status === 404)) throw err;
          }
        }
        const body: Obj = { actId: onTarget.get(actor), name: item.key };
        if (d.options) body.options = d.options;
        if (input !== undefined) body.input = input;
        const { adopted } = await create('/v2/actor-tasks', body, item.key, async () =>
          (await findIn('/v2/actor-tasks', (o) => o.name === item.key && o.actId === body.actId))
            ? item.key
            : undefined
        );
        await done('tasks', item.key);
        record('tasks', item.label, 'created', adoptedNote(adopted));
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
      // Only Actor actions are copied; a schedule's task actions are not migrated.
      const isTask = (a: Obj) =>
        a.type === 'RUN_ACTOR_TASK' || (!str(a.actorId) && !!a.actorTaskId);
      const action = actions.find((a) => !isTask(a) && str(a.actorId));
      const taskActions = actions.filter(isTask).length;
      const ref = str(d.actorId) ?? str(action?.actorId);
      if (!ref && taskActions > 0) {
        record('schedules', item.label, 'skipped', 'tasks in schedules are not migrated');
        return;
      }
      const actor = ref ? (idToName.get(ref) ?? ref) : undefined;
      if (!actor) {
        record('schedules', item.label, 'failed', 'its Actor is not on the target');
        return;
      }
      if (actorMissing('schedules', item.label, actor)) return;
      const body: Obj = {
        actorId: onTarget.get(actor),
        name: item.key,
        cronExpression: d.cronExpression,
        isEnabled: false,
      };
      if (d.timezone) body.timezone = d.timezone;
      // The input lives in the action's runInput ({ body, contentType }).
      const runInput = (action?.runInput ?? undefined) as Obj | undefined;
      let inputNote: string | undefined;
      if (runInput && typeof runInput.body === 'string') {
        if (runInput.body.trim() !== '') {
          try {
            body.input = JSON.parse(runInput.body);
          } catch {
            inputNote = `input not kept: its body (${str(runInput.contentType) ?? 'unknown type'}) is not JSON`;
          }
        }
      } else if (d.input !== undefined && d.input !== null) {
        body.input = d.input;
      }
      const { adopted } = await create('/v2/schedules', body, item.key, async () =>
        (await findIn('/v2/schedules', (o) => o.name === item.key)) ? item.key : undefined
      );
      await done('schedules', item.key);
      record(
        'schedules',
        item.label,
        'created',
        adoptedNote(
          adopted,
          [
            actions.length > 1
              ? `disabled; only the first of ${actions.length} actions was copied`
              : 'disabled',
            taskActions > 0 ? 'tasks in schedules are not migrated' : undefined,
            inputNote,
          ]
            .filter(Boolean)
            .join('; ')
        )
      );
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
        if (actorMissing('webhooks', item.label, actor)) return;
        body.condition = { actorId: onTarget.get(actor) };
      }
      const sameHook = (o: Obj) =>
        o.requestUrl === body.requestUrl &&
        JSON.stringify([...((o.eventTypes as string[]) ?? [])].sort()) ===
          JSON.stringify([...((body.eventTypes as string[]) ?? [])].sort()) &&
        str(((o.condition ?? {}) as Obj).actorId) === str(((body.condition ?? {}) as Obj).actorId);
      const { adopted } = await create('/v2/webhooks', body, item.id, async () =>
        (await findIn('/v2/webhooks', sameHook)) ? item.id : undefined
      );
      await done('webhooks', item.id);
      record('webhooks', item.label, 'created', adoptedNote(adopted));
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
      let id = owned('datasets', name);
      if (id === undefined) {
        if (item.conflict) {
          record('datasets', name, 'skipped', CONFLICT_NOTE);
          return;
        }
        id = (
          await create(`/v2/datasets?name=${enc(name)}`, {}, name, () =>
            refOf(`/v2/datasets/${enc(name)}`, name)
          )
        ).ref;
        store.state.datasetOffsets[name] = 0;
        await own('datasets', name, id);
      } else if (!(await lookup(`/v2/datasets/${enc(id)}`))) {
        record('datasets', name, 'skipped', 'the dataset this migration created is gone');
        return;
      }
      const targetId = id;
      const targetPath = `/v2/datasets/${enc(targetId)}`;
      /** The target index the next POST will be reserved at: its itemCount. */
      const countOnTarget = async (): Promise<number> => {
        const n = numberOf((await lookup(targetPath))?.itemCount);
        if (n === undefined) {
          throw new MigrateApiError(`dataset "${name}": cannot read the target's item count`);
        }
        return checkBase(n);
      };
      // Every delivered item sits at its own index, so a base below this is suspect.
      let floor = 0;
      const checkBase = (b: number): number => {
        if (b < floor) {
          throw new ItemFailure(
            `dataset "${name}": the target's item count (${b}) is behind the ${floor} indices this ` +
              'migration already used (itemCount lags, or another writer is adding items); stopped'
          );
        }
        return b;
      };
      /**
       * How many items are readable at [start, start+len) on the target. itemCount is
       * no proof of delivery: the core raises it before the items are stored, and a
       * failed POST still moves it, so only items that can be read count.
       */
      const readable = async (start: number, len: number): Promise<number> => {
        try {
          const got = await target.get(
            `${targetPath}/items?offset=${start}&limit=${len}&format=json`
          );
          return Array.isArray(got) ? Math.min(got.length, len) : 0;
        } catch (err) {
          if (err instanceof MigrateApiError && err.status === 404) return 0;
          throw err;
        }
      };
      const total = numberOf(data(await source.get(`/v2/datasets/${enc(item.id)}`)).itemCount);
      let offset = has(store.state.datasetOffsets, name) ? store.state.datasetOffsets[name]! : 0;
      let pushed = 0;
      floor = offset;
      for (let pages = 0; ; pages += 1) {
        if (total !== undefined && offset >= total) break;
        // With no item count, no offset echo and no total, only an empty or short page
        // ends the paging: a source that never runs dry fails the dataset, never done.
        if (total === undefined && pages >= limits.maxPages) {
          throw new ItemFailure(
            `dataset "${name}": the source kept returning pages after ${limits.maxPages} pages; stopped`
          );
        }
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
        // Never judge by page content (identical rows are real data). A source that
        // reports the offset it served must echo the one asked for.
        if (raw.pageOffset !== undefined && raw.pageOffset !== offset) {
          throw new ItemFailure(
            `dataset "${name}": the source ignores offset (asked for ${offset}, it served ` +
              `${raw.pageOffset}); stopped paging`
          );
        }
        const pageStart = offset;
        const len = items.length;
        // Size of each item as it is POSTed, to split the page under the byte budget.
        const sizes = (items as unknown[]).map((it) => Buffer.byteLength(JSON.stringify(it)));
        const chunkEnd = (from: number): number => {
          let bytes = 2 + sizes[from]!;
          if (bytes >= MAX_POST_BYTES) {
            throw new ItemFailure(
              `dataset "${name}": the item at offset ${pageStart + from} is ${sizes[from]} bytes, ` +
                `over the ${MAX_POST_BYTES} byte limit of one request; stopped`
            );
          }
          let end = from + 1;
          while (end < len && bytes + 1 + sizes[end]! < MAX_POST_BYTES) {
            bytes += 1 + sizes[end]!;
            end += 1;
          }
          return end;
        };
        // The in-flight record (written before each POST) says where the page was
        // reserved on the target; the target index is not the source offset.
        const rec = store.state.datasetInflight[name];
        const same = rec !== undefined && rec.offset === pageStart;
        let skip = same ? Math.min(rec.skip, len) : 0;
        let base: number | undefined = same ? rec.base : undefined;
        floor = Math.max(floor, pageStart + skip);
        if (base !== undefined) checkBase(base);
        let uncertain = base !== undefined;
        const remember = async () => {
          store.state.datasetInflight[name] = { offset: pageStart, base: base!, skip };
          await store.save();
        };
        let attempts = 0;
        while (skip < len) {
          if (base === undefined) {
            base = await countOnTarget();
            await remember();
          }
          const rem = (items as unknown[]).slice(skip, chunkEnd(skip));
          if (uncertain) {
            // A previous attempt may have landed in whole or in part: read it back.
            uncertain = false;
            const k = await readable(base, rem.length);
            skip += k;
            floor = Math.max(floor, base + k);
            // The reservation at the old base is spent: take a fresh one.
            base = skip < len ? await countOnTarget() : base;
            await remember();
            continue;
          }
          try {
            await target.post(`${targetPath}/items`, rem, async () => {
              const k = await readable(base!, rem.length);
              if (k === rem.length) return true;
              if (k > 0) throw new PartialPage(k);
              // Nothing stored, but the failed attempt moved the count: re-base.
              base = await countOnTarget();
              await remember();
              return false;
            });
            floor = Math.max(floor, base! + rem.length);
            skip += rem.length;
            base = undefined; // the next chunk is reserved at a fresh count
            attempts = 0;
          } catch (err) {
            if (err instanceof PartialPage) {
              skip += err.stored;
              floor = Math.max(floor, base! + err.stored);
              base = undefined;
              continue;
            }
            // A timeout or 5xx can arrive after (part of) the page landed.
            const unsure =
              err instanceof MigrateApiError && (err.status === undefined || err.status >= 500);
            if (!unsure || (attempts += 1) > 1) throw err;
            uncertain = true;
          }
        }
        delete store.state.datasetInflight[name];
        offset += len;
        pushed += len;
        store.state.datasetOffsets[name] = offset;
        await store.save();
        log(`[datasets] ${name}: ${offset}${total !== undefined ? `/${total}` : ''} items`);
        // Where the end is: the response's own total when it has one; with no offset
        // echo and no total, a short page (only trusted when the item count is unknown,
        // as a source may cap the page below the limit asked for).
        if (raw.pageTotal !== undefined && offset >= raw.pageTotal) break;
        if (
          raw.pageOffset === undefined &&
          raw.pageTotal === undefined &&
          total === undefined &&
          len < pageSize
        ) {
          break;
        }
      }
      await done('datasets', name);
      record('datasets', name, 'created', `${pushed} items copied this run`);
    })
  );

  // ---- Named key-value stores, records with their content type
  const slot = limiter(concurrency); // one budget for all stores' record transfers
  await mapLimit(rowOf(plan, 'keyValueStores')?.items ?? [], concurrency, (item) =>
    guarded('keyValueStores', item.label, async () => {
      const name = item.key;
      if (store.isDone(`keyValueStores:${name}`)) {
        record('keyValueStores', name, 'already-copied');
        return;
      }
      let id = owned('keyValueStores', name);
      if (id === undefined) {
        if (item.conflict) {
          record('keyValueStores', name, 'skipped', CONFLICT_NOTE);
          return;
        }
        id = (
          await create(`/v2/key-value-stores?name=${enc(name)}`, {}, name, () =>
            refOf(`/v2/key-value-stores/${enc(name)}`, name)
          )
        ).ref;
        store.state.storeCursors[name] = '';
        await own('keyValueStores', name, id);
      } else if (!(await lookup(`/v2/key-value-stores/${enc(id)}`))) {
        record('keyValueStores', name, 'skipped', 'the store this migration created is gone');
        return;
      }
      const targetId = id;
      let cursor = has(store.state.storeCursors, name) ? store.state.storeCursors[name]! : '';
      let records = 0;
      // Keys whose copy failed, kept in the state so a re-run tries them again.
      const failKey = `keyValueStores:${name}`;
      const failed = new Set(
        has(store.state.failedKeys, failKey) ? store.state.failedKeys[failKey] : []
      );
      const saveFailed = async () => {
        if (failed.size > 0) store.state.failedKeys[failKey] = [...failed];
        else delete store.state.failedKeys[failKey];
        await store.save();
      };
      const copyRecord = (key: string, retrying = false) =>
        slot(async () => {
          // Each record has its own guard: one bad record does not stop the store.
          let gone = false;
          const ok = await guarded('keyValueStores', `${name}/${key}`, async () => {
            let rec: Awaited<ReturnType<typeof source.getBytes>>;
            try {
              rec = await source.getBytes(
                `/v2/key-value-stores/${enc(item.id)}/records/${enc(key)}`
              );
            } catch (err) {
              if (retrying && err instanceof MigrateApiError && err.status === 404) {
                gone = true;
                return;
              }
              throw err;
            }
            const path = `/v2/key-value-stores/${enc(targetId)}/records/${enc(key)}`;
            const type = rec.contentType ?? 'application/octet-stream';
            try {
              await target.put(path, rec.data, type);
            } catch (err) {
              // A target that refuses the content type still takes the bytes.
              if (
                !(err instanceof MigrateApiError && err.status === 415) ||
                type === 'application/octet-stream'
              ) {
                throw err;
              }
              await target.put(path, rec.data, 'application/octet-stream');
              record('keyValueStores', `${name}/${key}`, 'created', 'content type not kept');
            }
          });
          if (gone) {
            failed.delete(key);
            record('keyValueStores', `${name}/${key}`, 'skipped', 'record no longer on the source');
          } else if (ok) {
            failed.delete(key);
            records += 1;
          } else {
            failed.add(key);
          }
        });
      // Records that failed in an earlier run come first.
      if (failed.size > 0) {
        await mapLimit([...failed], concurrency, (k) => copyRecord(k, true));
        await saveFailed();
      }
      while (!has(store.state.storeListed, name)) {
        const page = data(
          await source.get(
            `/v2/key-value-stores/${enc(item.id)}/keys?limit=${pageSize}` +
              (cursor ? `&exclusiveStartKey=${enc(cursor)}` : '')
          )
        );
        const keys = (Array.isArray(page.items) ? (page.items as Obj[]) : [])
          .map((k) => str(k.key))
          .filter((k): k is string => k !== undefined);
        await mapLimit(keys, concurrency, (k) => copyRecord(k));
        const next =
          str(page.nextExclusiveStartKey) ?? (keys.length > 0 ? keys[keys.length - 1] : undefined);
        if (page.isTruncated !== true || !next || next === cursor) {
          // The whole listing has been seen: a re-run only retries the failed keys.
          store.state.storeListed[name] = true;
          await saveFailed();
          break;
        }
        cursor = next;
        store.state.storeCursors[name] = cursor;
        await saveFailed();
        log(`[keyValueStores] ${name}: ${records} records`);
      }
      if (failed.size === 0) {
        delete store.state.storeListed[name];
        await done('keyValueStores', name);
        record('keyValueStores', name, 'created', `${records} records copied this run`);
      } else {
        record(
          'keyValueStores',
          name,
          'partial',
          `${records} records copied this run, ${failed.size} failed (listed above; a re-run tries them again)`
        );
      }
    })
  );

  return results;
}

function numberOf(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

/** A retry check found only the first `stored` items of a page on the target. */
class PartialPage extends Error {
  constructor(readonly stored: number) {
    super('partial page');
  }
}
