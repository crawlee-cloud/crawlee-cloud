/**
 * Shared scenario helpers: fixture Actors and resource factories that clean
 * up after themselves.
 */
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ActorRun, ApifyClient } from 'apify-client';
import { expect } from 'vitest';
import type { Captured, ScenarioContext } from '../src/harness.js';

const FIXTURES = fileURLToPath(new URL('../fixtures/actors', import.meta.url));

export type FixtureActor = 'sdk-basic' | 'crawlee-basic';

interface SourceFile {
  name: string;
  format: 'TEXT';
  content: string;
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const p = join(dir, entry);
    return statSync(p).isDirectory() ? listFiles(p) : [p];
  });
}

/** A fixture Actor's files in the shape of an Apify SOURCE_FILES version. */
export function fixtureSourceFiles(fixture: FixtureActor): SourceFile[] {
  const dir = join(FIXTURES, fixture);
  return listFiles(dir)
    .map((p) => ({
      name: relative(dir, p),
      format: 'TEXT' as const,
      content: readFileSync(p, 'utf8'),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));
}

export function fixtureVersion(fixture: FixtureActor, versionNumber = '0.0') {
  return {
    versionNumber,
    sourceType: 'SOURCE_FILES' as const,
    buildTag: 'latest',
    sourceFiles: fixtureSourceFiles(fixture),
  };
}

/** Create a private Actor from a fixture (not built). Deleted after the scenario. */
export async function createFixtureActor(
  ctx: ScenarioContext,
  suffix: string,
  fixture: FixtureActor = 'sdk-basic'
) {
  const actor = await ctx.client.actors().create({
    name: ctx.name(suffix),
    isPublic: false,
    versions: [fixtureVersion(fixture)],
    defaultRunOptions: { build: 'latest', memoryMbytes: 256, timeoutSecs: 300 },
  } as never);
  ctx.knownId(actor.id);
  ctx.cleanup(() => ctx.client.actor(actor.id).delete());
  return actor;
}

/**
 * Create and build a fixture Actor. Builds are slow on a real platform, so
 * each fixture is built once per suite run and shared between scenarios; the
 * Actor is deleted when the process ends (see `deleteSharedActors`).
 */
const shared = new Map<FixtureActor, Promise<{ id: string; name: string }>>();
const createdShared: string[] = [];

export function builtFixtureActor(ctx: ScenarioContext, fixture: FixtureActor) {
  let p = shared.get(fixture);
  if (!p) {
    p = (async () => {
      const actor = await ctx.client.actors().create({
        name: ctx.name(`built-${fixture}`),
        isPublic: false,
        versions: [fixtureVersion(fixture)],
        defaultRunOptions: { build: 'latest', memoryMbytes: 512, timeoutSecs: 300 },
      } as never);
      // Known before the build, so cleanup removes the Actor even if the build fails.
      createdShared.push(actor.id);
      const build = await ctx.client
        .actor(actor.id)
        .build('0.0', { tag: 'latest', waitForFinish: 60 });
      const done = await ctx.client.build(build.id).waitForFinish({ waitSecs: 600 });
      if (done.status !== 'SUCCEEDED') {
        throw new Error(`Fixture ${fixture} build ended ${done.status}`);
      }
      return { id: actor.id, name: actor.name };
    })();
    shared.set(fixture, p);
  }
  // Shared between scenarios: register the id with each one that uses it.
  return p.then((actor) => {
    ctx.knownId(actor.id);
    return actor;
  });
}

export async function deleteSharedActors(client: ApifyClient): Promise<void> {
  // Settle pending builds first, then delete every Actor created, built or not.
  await Promise.allSettled(shared.values());
  for (const id of createdShared.splice(0)) {
    try {
      await client.actor(id).delete();
    } catch {
      // Already gone.
    }
  }
  shared.clear();
}

/** The run fields every Apify-compatible run must carry (values are checked by the golden). */
export const RUN_FIELDS = [
  'id',
  'actId',
  'userId',
  'startedAt',
  'finishedAt',
  'status',
  'meta',
  'stats',
  'options',
  'buildId',
  'buildNumber',
  'defaultKeyValueStoreId',
  'defaultDatasetId',
  'defaultRequestQueueId',
  'containerUrl',
  'usage',
] as const;

export function pickRun(run: ActorRun): Record<string, unknown> {
  return run as unknown as Record<string, unknown>;
}

export async function createDataset(ctx: ScenarioContext, suffix: string) {
  const ds = await ctx.client.datasets().getOrCreate(ctx.name(suffix));
  ctx.knownId(ds.id);
  ctx.cleanup(() => ctx.client.dataset(ds.id).delete());
  return ds;
}

export async function createKvStore(ctx: ScenarioContext, suffix: string) {
  const kv = await ctx.client.keyValueStores().getOrCreate(ctx.name(suffix));
  ctx.knownId(kv.id);
  ctx.cleanup(() => ctx.client.keyValueStore(kv.id).delete());
  return kv;
}

export async function createQueue(ctx: ScenarioContext, suffix: string) {
  const q = await ctx.client.requestQueues().getOrCreate(ctx.name(suffix));
  ctx.knownId(q.id);
  ctx.cleanup(() => ctx.client.requestQueue(q.id).delete());
  return q;
}

/** A dataset with the given items, waiting until the platform reports them all. */
export async function datasetWithItems(
  ctx: ScenarioContext,
  suffix: string,
  items: Record<string, unknown>[]
) {
  const ds = await createDataset(ctx, suffix);
  await ctx.client.dataset(ds.id).pushItems(items);
  const final = await ctx.eventually(
    () => ctx.client.dataset(ds.id).get(),
    (d) => (d?.itemCount ?? 0) >= items.length
  );
  expect(final?.itemCount ?? 0, `itemCount of dataset ${suffix}`).toBeGreaterThanOrEqual(
    items.length
  );
  return ds;
}

/**
 * A field list observed as an object (`{ name: true }`), not an array, so the
 * matcher's rules apply: every golden key must be there, extra keys are fine.
 */
export function keySet(value: object | null | undefined): Record<string, true> {
  return Object.fromEntries(Object.keys(value ?? {}).map((k) => [k, true] as const));
}

interface QueueCounters {
  totalRequestCount?: number;
  handledRequestCount?: number;
  pendingRequestCount?: number;
}

/**
 * Read a request queue once its counters have settled. Apify updates
 * `totalRequestCount`, `handledRequestCount` and `pendingRequestCount`
 * asynchronously, so a read straight after a write can be stale and a golden
 * would pin the stale values. Polls until `ready` holds and `stableReads`
 * reads in a row agree on the counters (other fields, such as accessedAt,
 * may change). Make `ready` as strict as the scenario's known final state.
 */
export async function settledQueue<T extends QueueCounters | undefined>(
  ctx: ScenarioContext,
  get: () => Promise<T>,
  ready: (q: NonNullable<T>) => boolean,
  stableReads = 3
): Promise<T> {
  const counters = (q: T) =>
    JSON.stringify([q?.totalRequestCount, q?.handledRequestCount, q?.pendingRequestCount]);
  let previous: string | undefined;
  let streak = 0;
  let settled = false;
  const q = await ctx.eventually(get, (v) => {
    const now = counters(v);
    streak = now === previous ? streak + 1 : 1;
    previous = now;
    settled = v !== undefined && v !== null && ready(v) && streak >= stableReads;
    return settled;
  });
  expect(settled, 'request queue counters did not settle').toBe(true);
  return q;
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/**
 * Read the page out of a raw `GET .../requests` response, failing with the
 * status and body when the target did not answer 200 with a `data.items` list.
 */
export function rawRequestsPage(raw: { status: number; body: unknown }): {
  items: { id: string }[];
  limit: number;
} {
  expect(raw.status, `raw exclusiveStartId page: ${JSON.stringify(raw.body)}`).toBe(200);
  const data = (raw.body as { data?: { items?: { id: string }[]; limit: number } } | null)?.data;
  expect(Array.isArray(data?.items), 'raw page has no data.items').toBe(true);
  return data as { items: { id: string }[]; limit: number };
}

/**
 * The cursor from a first page must be a non-empty string, and the page read
 * with it must be the same page the raw `exclusiveStartId` form returned.
 */
export function expectCursorPage(
  page1: { items: { id: string }[]; nextCursor?: string | null },
  cursorPage: { items: { id: string }[] },
  exclusiveStartPage: { items: { id: string }[] }
): void {
  expect(
    typeof page1.nextCursor === 'string' && page1.nextCursor.length > 0,
    `page 1 returned no usable nextCursor (${JSON.stringify(page1.nextCursor)})`
  ).toBe(true);
  const ids = cursorPage.items.map((i) => i.id);
  for (const seen of page1.items) expect(ids).not.toContain(seen.id);
  expect(ids).toEqual(exclusiveStartPage.items.map((i) => i.id));
}

/** Assert a captured call succeeded; the failure message carries the status and error type. */
export function expectOk(c: Captured<unknown>): void {
  expect(c.ok, c.ok ? '' : `expected success, got ${JSON.stringify(c.error)}`).toBe(true);
}

/** Assert a captured call was refused by the target with an API error. */
export function expectRefused(c: Captured<unknown>): void {
  expect(c.ok, 'expected the target to refuse the call').toBe(false);
}

/**
 * A call the target should refuse may still be accepted. When it created
 * something, delete it after the scenario so nothing outlives the run.
 */
export function cleanupIfCreated(
  ctx: ScenarioContext,
  c: Captured<unknown>,
  del: (id: string) => Promise<unknown>
): void {
  const id = c.ok ? (c.value as { id?: unknown } | undefined)?.id : undefined;
  if (typeof id === 'string' && id) ctx.cleanup(() => del(id));
}

/** The same for a raw HTTP answer: `{ data: { id } }` on a 2xx. */
export function cleanupIfCreatedRaw(
  ctx: ScenarioContext,
  r: { status: number; body: unknown },
  del: (id: string) => Promise<unknown>
): void {
  if (r.status < 200 || r.status >= 300) return;
  const id = (r.body as { data?: { id?: unknown } } | null)?.data?.id;
  if (typeof id === 'string' && id) ctx.cleanup(() => del(id));
}
