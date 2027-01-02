/**
 * Actor routes - Apify-compatible endpoints for managing Actors.
 */

import type { FastifyPluginAsync } from 'fastify';
import type pg from 'pg';
import { nanoid } from 'nanoid';
import {
  CreateActorSchema,
  UpdateActorSchema,
  DeleteActorQuerySchema,
  type ActorDefinition,
  ListRunsQuerySchema,
} from '@crawlee-cloud/contract';
import { listRuns, loadRun, formatRun, type RunRow } from './runs.js';
import {
  parseRunStartRequest,
  unsupportedRunBodyMessage,
  isNonEmptyFormBody,
} from '../lib/run-body.js';
import {
  waitForTerminal,
  createWaitAbortFactory,
  isTerminalStatus,
  markLongPoll,
} from '../lib/wait-for-terminal.js';
import { query, getClient } from '../db/index.js';
import { encryptProxyPassword } from '../lib/proxy-crypto.js';
import { appendSearchCondition } from '../db/search.js';
import { redis } from '../storage/redis.js';
import { authenticate } from '../auth/middleware.js';
import { resolveActor, ACTOR_NOT_FOUND, type ActorRow } from '../lib/resolve-actor.js';
import { selectRunBuildStamp } from '../lib/builds.js';
import { publicUrls, withPublicUrls } from '../lib/public-urls.js';
import { formatVersion, type VersionRow } from './registry.js';
import { authorizeImageInTransaction } from '../lib/image-ownership.js';
import { parseImageRef } from '../lib/image-policy.js';

/** ActorRow as returned by the queries below, with the owner's username. */
type ActorRowWithUsername = ActorRow & { username: string | null };

/** ActorRow plus the list-only columns of GET /v2/acts. */
type ActorListRow = ActorRowWithUsername & { last_run_started_at: Date | null };

// Appended to RETURNING * so POST/PUT responses carry the owner's username
// without a second round trip (RETURNING can't join).
const RETURNING_WITH_USERNAME = `RETURNING *, (SELECT username FROM users WHERE users.id = actors.user_id) AS username`;

/**
 * Find or create the actor_versions row for a given (actor, version) pair.
 * Apify's data model:
 *   - version (e.g. "0.0", "1.2") = immutable source-version concept,
 *     matching .actor/actor.json `version`
 *   - build_tag (e.g. "latest", "beta") = mutable pointer to a specific
 *     build of that version. Running `actor:latest` resolves through the
 *     tag to the underlying build, so the tag is the "current pointer"
 *     while builds accumulate as immutable history.
 *
 * Default tag is "latest" — same convention Docker uses, and what users
 * implicitly want when they run an actor without specifying a tag.
 */
async function findOrCreateActorVersion(
  db: pg.PoolClient,
  actorId: string,
  versionNumber: string,
  buildTag = 'latest'
): Promise<string | null> {
  // The tag is a single moving pointer per actor. Claiming it must
  // happen for BOTH paths — newly created versions AND existing ones
  // being re-pushed (rollback). Otherwise pushing v1 after v2 leaves
  // current_version_id=v1 but build_tag=latest still on v2 — two
  // sources of truth disagreeing on which build is current. Tests for
  // this in test/integration/runs-list and the codex review on PR #18
  // both flagged it.
  //
  // Clear first, then claim, as two statements. A single statement (the
  // clear in a data-modifying CTE) can't be used here: both UPDATEs run on
  // the same snapshot in an unspecified order, and when the claim runs
  // first it violates the unique (actor_id, build_tag) index, so the
  // rollback re-push silently recorded no build (#117). Runs on the
  // caller's transaction (`db`), which holds the actor row lock, so
  // concurrent pushes of one actor clear+claim one after the other and
  // nobody sees the tag on no version.
  await db.query(
    `UPDATE actor_versions SET build_tag = NULL
     WHERE actor_id = $1 AND build_tag = $3 AND version_number <> $2`,
    [actorId, versionNumber, buildTag]
  );
  const existing = await db.query<{ id: string }>(
    `UPDATE actor_versions SET build_tag = $3
     WHERE actor_id = $1 AND version_number = $2
     RETURNING id`,
    [actorId, versionNumber, buildTag]
  );
  if (existing.rows[0]) return existing.rows[0].id;

  // Version doesn't exist yet — insert claiming the tag (siblings were
  // cleared above).
  const id = nanoid();
  const inserted = await db.query<{ id: string }>(
    `INSERT INTO actor_versions (id, actor_id, version_number, build_tag)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (actor_id, version_number) DO UPDATE SET version_number = EXCLUDED.version_number
     RETURNING id`,
    [id, actorId, versionNumber, buildTag]
  );
  return inserted.rows[0]?.id ?? null;
}

/**
 * Record a SUCCEEDED build row whenever an actor is registered/updated with
 * a new (version, image) combination. This captures the *deploy event* — the
 * CLI built the image locally and is now telling the platform "this image
 * is version X". Populates the dashboard's /builds page.
 *
 * Dedup key: (version_number, image_name). Same version + same image is
 * idempotent (no row); same version + new image is a rebuild (new row under
 * the existing version); new version is its own version row + first build.
 *
 * Falls back to "no version" when the CLI didn't send one — the build still
 * gets recorded, just with `version_id = NULL`. That keeps backward compat
 * for any caller still on the older payload shape.
 *
 * actorDefinition (input schema, README — #112) lives on the build row:
 *   - a new build stores the definition sent with it, or, when none was sent
 *     (older CLI, plain image re-push), carries over a previous build's so
 *     MCP tools generated from it don't disappear;
 *   - a deduped (same image + version) deploy updates the latest build's
 *     definition in place when one was sent, and leaves it alone otherwise;
 *   - a sent definition that lacks `input` or `readme` keeps the stored ones
 *     (see definitionWithInheritedKeysSql).
 * The carry-over source is chosen by carryOverSourceSql. The definition is
 * written in the same statement as the insert/update.
 *
 * Atomic: everything (version clear+claim, dedup select, build insert or
 * update, current_version_id) runs on one transaction that first locks the
 * actor row, so concurrent pushes of one actor serialize instead of
 * interleaving (a push whose tag claim lost the race used to hit the unique
 * (actor_id, build_tag) index and silently record no build). The lock is
 * an UPDATE's FOR NO KEY UPDATE, not FOR UPDATE, so run starts — which insert rows
 * referencing the actor (FK KEY SHARE) — are not blocked. Nothing inside
 * may use the pool `query()`: it would wait on this transaction's own
 * row lock and hang.
 *
 * The image is decided under the same lock: a request that sent
 * `defaultRunOptions` re-writes them on the locked actor row (through
 * runOptionsWriteSql, so one without `image` keeps the row's image and
 * pin), one that didn't uses the row's current image. The route's own actor UPDATE runs
 * before (outside) the lock, so without this two concurrent pushes could
 * leave the actor on one push's image and the newest build on the other's.
 *
 * Not best-effort: the build row is what the default build, runs'
 * buildNumber and MCP tools read, so a failure is rolled back, logged and
 * rethrown (→ 500) rather than answering 200 with no build recorded.
 */
async function recordBuildIfNew(
  actorId: string,
  requestedRunOptions: Record<string, unknown> | undefined,
  versionNumber: string | undefined,
  log: (msg: string) => void = () => undefined,
  actorDefinition?: ActorDefinition,
  existingClient?: pg.PoolClient
): Promise<void> {
  const definitionJson = actorDefinition === undefined ? null : JSON.stringify(actorDefinition);
  // Nothing to record: no image sent, and no version/definition that would
  // attach to the stored image.
  if (!imageOf(requestedRunOptions) && versionNumber === undefined && definitionJson === null) {
    return;
  }

  let ownedClient: pg.PoolClient | undefined;
  let client: pg.PoolClient;
  try {
    if (existingClient) {
      client = existingClient;
    } else {
      ownedClient = await getClient();
      client = ownedClient;
      await client.query('BEGIN');
    }
    // Locks the actor row (an UPDATE takes FOR NO KEY UPDATE), serializing
    // concurrent recordBuildIfNew calls for this actor (see above), and
    // re-writes the requested defaultRunOptions under that lock.
    const locked = await client.query<{ default_run_options: unknown }>(
      `UPDATE actors SET default_run_options = ${runOptionsWriteSql('$2', 'default_run_options')}
       WHERE id = $1 RETURNING default_run_options`,
      [actorId, requestedRunOptions === undefined ? null : JSON.stringify(requestedRunOptions)]
    );
    const imageName = imageOf(locked.rows[0]?.default_run_options);
    const imageDigest = imageDigestOf(locked.rows[0]?.default_run_options);
    if (!imageName) {
      if (ownedClient) await ownedClient.query('COMMIT');
      return;
    }

    const versionId = versionNumber
      ? await findOrCreateActorVersion(client, actorId, versionNumber)
      : null;

    // Dedup: skip if the most recent deploy build for this actor already
    // matches both image and version. Older builds (different versions) stay
    // on record so the page shows full history. Only SUCCEEDED builds count:
    // POST /v2/acts/:id/builds inserts RUNNING rows with a generated image
    // name, which would otherwise make every later deploy look new.
    const existing = await client.query<{
      id: string;
      image_name: string | null;
      image_digest: string | null;
      version_id: string | null;
    }>(
      `SELECT id, image_name, image_digest, version_id FROM actor_builds
       WHERE actor_id = $1 AND status = 'SUCCEEDED'
       ORDER BY created_at DESC
       LIMIT 1`,
      [actorId]
    );
    const last = existing.rows[0];
    // A definition-only update (no version sent) targets the latest build
    // whatever its version — otherwise a PUT of just { actorDefinition }
    // against a versioned build would mint a duplicate version-less build.
    const versionMatches =
      versionNumber === undefined && definitionJson !== null
        ? true
        : (last?.version_id ?? null) === versionId;
    // A re-push of the same tag with different content (new digest) is a
    // new build. A write that sends the image with no digest (older CLI,
    // or an older dashboard that sends the unchanged image back) can't tell,
    // so it keeps the name-only dedup — otherwise every such save after a
    // pinned push recorded a phantom build. (Only the dedup: that write's
    // pin is still dropped. A write that omits `image` keeps the pin, see
    // runOptionsWriteSql.)
    const digestMatches = imageDigest === null || (last?.image_digest ?? null) === imageDigest;
    if (last && last.image_name === imageName && digestMatches && versionMatches) {
      if (definitionJson !== null) {
        // Keys missing from the request come from the row itself, or, if it
        // has no definition yet, from its carry-over source.
        await client.query(
          `WITH src AS (${carryOverSourceSql('$3', '$4', '$5')})
           UPDATE actor_builds b
              SET actor_definition = ${definitionWithInheritedKeysSql(
                'COALESCE(b.actor_definition, (SELECT actor_definition FROM src))',
                '$2'
              )}
            WHERE b.id = $1`,
          [last.id, definitionJson, actorId, last.version_id, imageName]
        );
      }
      if (ownedClient) await ownedClient.query('COMMIT');
      return;
    }

    // The source subquery runs before the new row exists. Timestamps use
    // clock_timestamp(), not NOW(): NOW() is the transaction start, taken
    // before the actor lock, so a push that waited on the lock could get an
    // older created_at than the build it waited for and sort below it.
    await client.query(
      `WITH src AS (${carryOverSourceSql('$2', '$3', '$4')})
       INSERT INTO actor_builds
         (id, actor_id, version_id, status, image_name, started_at, finished_at, created_at,
          actor_definition, image_digest)
       VALUES ($1, $2::varchar, $3::varchar, 'SUCCEEDED', $4::text, clock_timestamp(), clock_timestamp(),
         clock_timestamp(),
         CASE WHEN $5::jsonb IS NULL THEN (SELECT actor_definition FROM src)
              ELSE ${definitionWithInheritedKeysSql('(SELECT actor_definition FROM src)', '$5')}
         END,
         $6::text)`,
      [nanoid(), actorId, versionId, imageName, definitionJson, imageDigest]
    );

    // Bubble the most-recent version up to the actor row so consumers
    // (dashboard, runner) can find "the current source version" without
    // joining through builds.
    if (versionId) {
      await client.query(
        `UPDATE actors SET current_version_id = $1, modified_at = NOW() WHERE id = $2`,
        [versionId, actorId]
      );
    }
    if (ownedClient) await ownedClient.query('COMMIT');
  } catch (err) {
    // A connection whose ROLLBACK failed is destroyed rather than returned
    // to the pool mid-transaction.
    let rollbackError: Error | undefined;
    if (ownedClient) {
      await ownedClient.query('ROLLBACK').catch((e: unknown) => {
        rollbackError = e as Error;
      });
    }
    log(`recordBuildIfNew failed for ${actorId}: ${(err as Error).message}`);
    ownedClient?.release(rollbackError);
    ownedClient = undefined;
    throw err;
  } finally {
    ownedClient?.release();
  }
}

/**
 * SQL selecting the definition a build inherits: from a SUCCEEDED build of
 * the actor that has one (registry-created builds are RUNNING/ABORTED and
 * have none), preferring the newest build of the same version, then the
 * newest of the same image, then the newest overall. So re-pushing an older
 * version, or rolling back to an older image, restores that build's schema
 * rather than the latest one. Params: actor id, version id (nullable), image.
 */
function carryOverSourceSql(actorParam: string, versionParam: string, imageParam: string): string {
  return `SELECT actor_definition FROM actor_builds
           WHERE actor_id = ${actorParam}::varchar AND status = 'SUCCEEDED'
             AND actor_definition IS NOT NULL
           ORDER BY COALESCE(version_id = ${versionParam}::varchar, false) DESC,
                    COALESCE(image_name = ${imageParam}::text, false) DESC,
                    created_at DESC
           LIMIT 1`;
}

/**
 * SQL for a sent definition (`definitionParam`) with `input` and `readme`
 * filled in from `baseExpr` when the request lacks them — the CLI omits an
 * oversize README or a missing input_schema.json rather than sending an
 * empty one, and that must not erase the stored value. Other keys are taken
 * from the request only. jsonb `||` lets the request's keys win.
 */
function definitionWithInheritedKeysSql(baseExpr: string, definitionParam: string): string {
  return `((SELECT COALESCE(jsonb_object_agg(e.key, e.value), '{}'::jsonb)
              FROM jsonb_each(${baseExpr}) AS e(key, value)
             WHERE e.key IN ('input', 'readme')) || ${definitionParam}::jsonb)`;
}

/**
 * SQL for the default_run_options a write stores, from the request's options
 * (`param`, a jsonb parameter; SQL NULL when none were sent) and the stored
 * value (`stored`: the column, or NULL::jsonb for a new actor):
 *   - none sent → the stored value;
 *   - sent with an `image` key → the request as is (a deploy or an image
 *     change: its imageDigest / imageId, or their absence, is the new pin);
 *     `image: null` clears the image and its pin;
 *   - sent without `image` (a dashboard settings save, or an Apify client
 *     setting timeout/memory — Apify has no image option) → the request with
 *     the stored image, imageDigest and imageId, so the pin `crc push`
 *     recorded survives (#170). A pin never travels without its image, so
 *     the request's own imageDigest / imageId are dropped.
 * Evaluated by the UPDATE on the locked row, so what is carried over is the
 * committed image, not a value read before the lock.
 */
function runOptionsWriteSql(param: string, stored: string): string {
  return `CASE
    WHEN ${param}::jsonb IS NULL THEN ${stored}
    WHEN ${param}::jsonb ? 'image' THEN
      CASE WHEN ${param}::jsonb -> 'image' = 'null'::jsonb
           THEN ${param}::jsonb - 'image' - 'imageDigest' - 'imageId'
           ELSE ${param}::jsonb END
    ELSE (${param}::jsonb - 'imageDigest' - 'imageId') || COALESCE(
      (SELECT jsonb_object_agg(e.key, e.value)
         FROM jsonb_each(CASE WHEN jsonb_typeof(${stored}) = 'object' THEN ${stored} END)
              AS e(key, value)
        WHERE e.key IN ('image', 'imageDigest', 'imageId')),
      '{}'::jsonb)
  END`;
}

/**
 * The image an actor has after a write of `requested` defaultRunOptions
 * (undefined: none sent) over `stored` — see runOptionsWriteSql.
 */
function imageAfterWrite(
  requested: Record<string, unknown> | undefined,
  stored: unknown
): string | undefined {
  return requested !== undefined && 'image' in requested ? imageOf(requested) : imageOf(stored);
}

/** The image reference from a default_run_options value, if it has one. */
function imageOf(defaultRunOptions: unknown): string | undefined {
  if (!defaultRunOptions || typeof defaultRunOptions !== 'object') return undefined;
  const image = (defaultRunOptions as { image?: unknown }).image;
  return typeof image === 'string' && image.length > 0 ? image : undefined;
}

/**
 * Enforce image ownership (src/lib/image-policy.ts) inside an open
 * transaction for a write that sets `defaultRunOptions.image`. Returns the
 * error body to send (with the reply status already set) when the caller
 * may not use the image, or null.
 */
async function rejectUnownedImage(
  client: Awaited<ReturnType<typeof getClient>>,
  userId: string,
  defaultRunOptions: unknown,
  reply: { status: (code: number) => unknown }
): Promise<{ error: { type: string; message: string } } | null> {
  const image = imageOf(defaultRunOptions);
  if (!image) return null;
  const result = await authorizeImageInTransaction(client, userId, image);
  if (result.ok) return null;
  reply.status(result.statusCode);
  return result.body;
}

/**
 * The immutable identity of the image, stored as the build's image_digest:
 * the digest in the reference itself (`repo@sha256:…`, which is what the
 * runner pulls), else the reported registry digest, else the local image
 * ID. Null when none is known (older CLI, or a dashboard edit).
 */
function imageDigestOf(defaultRunOptions: unknown): string | null {
  if (!defaultRunOptions || typeof defaultRunOptions !== 'object') return null;
  const { image, imageDigest, imageId } = defaultRunOptions as {
    image?: unknown;
    imageDigest?: unknown;
    imageId?: unknown;
  };
  const pinned = typeof image === 'string' ? parseImageRef(image)?.digest : undefined;
  if (pinned) return pinned;
  if (typeof imageDigest === 'string' && imageDigest) return imageDigest;
  if (typeof imageId === 'string' && imageId) return imageId;
  return null;
}

// actorDefinition is stored on a build row, and builds only exist for actors
// with an image. Reject rather than silently dropping the definition.
const DEFINITION_REQUIRES_IMAGE = {
  error: { type: 'validation_error', message: 'actorDefinition requires an image' },
};

/**
 * Options shared by the actor-scoped plugins (`actorsRoutes`, `registryRoutes`).
 *
 * apify-client >= 2.23.4 addresses actors as `/v2/actors/...`; older clients,
 * the CLI and the dashboard use `/v2/acts/...`. Both plugins are plain
 * encapsulated plugins (no decorators, no module state), so
 * `registerV2Routes` registers each one twice, once per segment, and every
 * route added here is served under both paths without duplicating handlers.
 * Defaults to `acts` (and `opts` to `{}`, for callers that invoke the plugin
 * function directly).
 */
export interface ActorsSegmentOptions {
  actorsSegment?: 'acts' | 'actors';
}

export const actorsRoutes: FastifyPluginAsync<ActorsSegmentOptions> = async (
  fastify,
  opts = {}
) => {
  const segment = opts.actorsSegment ?? 'acts';
  fastify.addHook('preHandler', authenticate);
  const waitAbortSignal = createWaitAbortFactory(fastify);

  /**
   * GET /v2/acts - List actors (filtered by user)
   *
   * Apify-shaped pagination: { data: { total, count, offset, limit, items } }
   * where `total` is the real row count from a parallel COUNT(*) query and
   * `count` is the length of the returned page. The previous version
   * hardcoded LIMIT 100 in SQL, ignored the ?limit/?offset query params,
   * and returned `total = result.rows.length` (always ≤ 100). Consumers
   * trusting `total` concluded there were exactly 100 actors no matter
   * how many actually existed.
   *
   * Mirrors the pattern in runs.ts and datasets.ts.
   */
  fastify.get<{
    // `my=1` (sent by the Apify MCP get-actor-list) is accepted and ignored:
    // lists are always the caller's own actors.
    Querystring: { offset?: string; limit?: string; q?: string; my?: string };
  }>(`/${segment}`, async (request) => {
    const offset = Math.max(0, parseInt(request.query.offset || '0', 10) || 0);
    const limit = Math.min(1000, Math.max(1, parseInt(request.query.limit || '100', 10) || 100));

    const params: unknown[] = [request.user!.id];
    const where = appendSearchCondition('a.user_id = $1', params, request.query.q || '', [
      'a.id',
      'a.name',
      'a.title',
      'a.description',
    ]);

    // COUNT and SELECT run in parallel. Stable tiebreaker on `id` so
    // LIMIT/OFFSET paging doesn't drop or duplicate rows when two actors
    // share the same created_at (ms-precision ties happen on bulk imports).
    //
    // `stats.lastRunStartedAt` is the newest run per actor. The lateral
    // subquery filters on user_id as well as actor_id so it walks
    // idx_runs_user_actor_created (user_id, actor_id, created_at DESC) —
    // there's no index on runs.actor_id alone.
    const [countResult, pageResult] = await Promise.all([
      query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM actors a WHERE ${where}`,
        params
      ),
      query<ActorListRow>(
        `SELECT a.*, u.username, lr.created_at AS last_run_started_at
           FROM actors a
           LEFT JOIN users u ON u.id = a.user_id
           LEFT JOIN LATERAL (
             SELECT r.created_at FROM runs r
              WHERE r.user_id = a.user_id AND r.actor_id = a.id
              ORDER BY r.created_at DESC
              LIMIT 1
           ) lr ON true
          WHERE ${where}
          ORDER BY a.created_at DESC, a.id DESC
          LIMIT $${params.length + 1} OFFSET $${params.length + 2}`,
        [...params, limit, offset]
      ),
    ]);

    const total = parseInt(countResult.rows[0]?.total ?? '0', 10);

    return {
      data: {
        total,
        count: pageResult.rows.length,
        offset,
        limit,
        // Newest first, always (see ORDER BY above).
        desc: true,
        items: pageResult.rows.map((row) => ({
          ...formatActor(row),
          // A list item's title is typed as a string, so no null.
          title: row.title ?? undefined,
          // Likewise a date: omitted for an actor that never ran.
          stats: row.last_run_started_at ? { lastRunStartedAt: row.last_run_started_at } : {},
        })),
      },
    };
  });

  /**
   * POST /v2/acts - Create or update actor (upsert by name)
   */
  fastify.post<{
    Body: {
      name: string;
      title?: string;
      description?: string;
      defaultRunOptions?: Record<string, unknown>;
      maxRetries?: number;
      retryDelaySecs?: number;
      proxyPassword?: string | null;
    };
  }>(`/${segment}`, async (request, reply) => {
    const {
      name,
      title,
      description,
      defaultRunOptions,
      maxRetries,
      retryDelaySecs,
      version,
      proxyPassword,
      actorDefinition,
    } = CreateActorSchema.parse(request.body);

    // Three-state proxyPassword semantics matching PUT /v2/acts/:id:
    //   undefined → preserve existing (update) / null on insert
    //   null      → explicit clear
    //   string    → encrypt + store
    const encryptIfSet = (v: string | null | undefined): string | null | undefined =>
      v === undefined ? undefined : v === null ? null : encryptProxyPassword(v);

    const client = await getClient();
    let releaseError: Error | undefined;
    let committedActor: { id: string; row: ActorRowWithUsername; created: boolean } | undefined;
    try {
      await client.query('BEGIN');

      const imageDenied = await rejectUnownedImage(
        client,
        request.user!.id,
        defaultRunOptions,
        reply
      );
      if (imageDenied) {
        await client.query('ROLLBACK');
        return imageDenied;
      }

      // Check if actor with this name already exists for this user
      const existing = await client.query<ActorRow>(
        'SELECT * FROM actors WHERE name = $1 AND user_id = $2',
        [name, request.user!.id]
      );

      if (
        actorDefinition !== undefined &&
        !imageAfterWrite(defaultRunOptions, existing.rows[0]?.default_run_options)
      ) {
        await client.query('ROLLBACK');
        reply.status(400);
        return DEFINITION_REQUIRES_IMAGE;
      }

      if (existing.rows[0]) {
        // Update existing actor (user_id already verified in SELECT)
        const proxyParam = encryptIfSet(proxyPassword);
        const result = await client.query<ActorRowWithUsername>(
          `
        UPDATE actors
        SET title = $1, description = $2,
            default_run_options = ${runOptionsWriteSql('$3', 'default_run_options')},
            max_retries = $4, retry_delay_secs = $5,
            proxy_password_encrypted = $6, modified_at = NOW()
        WHERE name = $7 AND user_id = $8
        ${RETURNING_WITH_USERNAME}
      `,
          [
            title ?? existing.rows[0].title,
            description ?? existing.rows[0].description,
            defaultRunOptions ? JSON.stringify(defaultRunOptions) : null,
            maxRetries ?? existing.rows[0].max_retries,
            retryDelaySecs ?? existing.rows[0].retry_delay_secs,
            proxyParam === undefined ? existing.rows[0].proxy_password_encrypted : proxyParam,
            name,
            request.user!.id,
          ]
        );
        // Record the deploy if the CLI sent a new image reference.
        await recordBuildIfNew(
          result.rows[0]!.id,
          defaultRunOptions,
          version,
          (m) => fastify.log.warn(m),
          actorDefinition,
          client
        );
        await client.query('COMMIT');
        committedActor = { id: result.rows[0]!.id, row: result.rows[0]!, created: false };
      } else {
        // Create new actor with user ownership
        const id = nanoid();
        const result = await client.query<ActorRowWithUsername>(
          `
      INSERT INTO actors (id, name, user_id, title, description, default_run_options, max_retries, retry_delay_secs, proxy_password_encrypted)
      VALUES ($1, $2, $3, $4, $5, ${runOptionsWriteSql('$6', 'NULL::jsonb')}, $7, $8, $9)
      ${RETURNING_WITH_USERNAME}
    `,
          [
            id,
            name,
            request.user!.id,
            title ?? null,
            description ?? null,
            defaultRunOptions ? JSON.stringify(defaultRunOptions) : null,
            maxRetries ?? 0,
            retryDelaySecs ?? 60,
            encryptIfSet(proxyPassword) ?? null,
          ]
        );
        await recordBuildIfNew(
          id,
          defaultRunOptions,
          version,
          (m) => fastify.log.warn(m),
          actorDefinition,
          client
        );
        await client.query('COMMIT');
        committedActor = { id, row: result.rows[0]!, created: true };
      }
    } catch (err) {
      await client.query('ROLLBACK').catch((e: unknown) => {
        releaseError = e as Error;
      });
      throw err;
    } finally {
      client.release(releaseError);
    }

    if (committedActor.created) reply.status(201);
    return {
      data: formatActor(
        committedActor.row,
        await loadActorDetails(committedActor.row.id, committedActor.row.user_id)
      ),
    };
  });

  /**
   * GET /v2/acts/:actorId - Get actor (user-scoped)
   */
  fastify.get<{ Params: { actorId: string } }>(`/${segment}/:actorId`, async (request, reply) => {
    const { actorId } = request.params;

    // Get actor by ID, name or username~name, scoped to user
    const actor = await resolveActor(actorId, request.user!.id);

    if (!actor) {
      reply.status(404);
      return ACTOR_NOT_FOUND;
    }

    return { data: formatActor(actor, await loadActorDetails(actor.id, actor.user_id)) };
  });

  /**
   * PUT /v2/acts/:actorId - Update actor
   */
  fastify.put<{
    Params: { actorId: string };
    Body: {
      name?: string;
      title?: string;
      description?: string;
      defaultRunOptions?: Record<string, unknown>;
      maxRetries?: number;
      retryDelaySecs?: number;
      proxyPassword?: string | null;
    };
  }>(`/${segment}/:actorId`, async (request, reply) => {
    const { actorId } = request.params;
    const updates = UpdateActorSchema.parse(request.body);

    const current = await resolveActor(actorId, request.user!.id);
    if (!current) {
      reply.status(404);
      return ACTOR_NOT_FOUND;
    }

    const client = await getClient();
    let releaseError: Error | undefined;
    let updatedActor: ActorRow;
    try {
      await client.query('BEGIN');

      const imageDenied = await rejectUnownedImage(
        client,
        request.user!.id,
        updates.defaultRunOptions,
        reply
      );
      if (imageDenied) {
        await client.query('ROLLBACK');
        return imageDenied;
      }

      if (updates.actorDefinition !== undefined) {
        // A defaultRunOptions with an `image` key replaces the stored image
        // (null clears it); one without keeps it (runOptionsWriteSql).
        const image = imageAfterWrite(updates.defaultRunOptions, current.default_run_options);
        if (!image) {
          await client.query('ROLLBACK');
          reply.status(400);
          return DEFINITION_REQUIRES_IMAGE;
        }
      }

      const setClauses: string[] = ['modified_at = clock_timestamp()'];
      const values: unknown[] = [];
      let paramIndex = 1;

      if (updates.name !== undefined) {
        setClauses.push(`name = $${paramIndex++}`);
        values.push(updates.name);
      }
      if (updates.title !== undefined) {
        setClauses.push(`title = $${paramIndex++}`);
        values.push(updates.title);
      }
      if (updates.description !== undefined) {
        setClauses.push(`description = $${paramIndex++}`);
        values.push(updates.description);
      }
      if (updates.defaultRunOptions !== undefined) {
        setClauses.push(
          `default_run_options = ${runOptionsWriteSql(`$${paramIndex++}`, 'default_run_options')}`
        );
        values.push(JSON.stringify(updates.defaultRunOptions));
      }
      if (updates.maxRetries !== undefined) {
        setClauses.push(`max_retries = $${paramIndex++}`);
        values.push(updates.maxRetries);
      }
      if (updates.retryDelaySecs !== undefined) {
        setClauses.push(`retry_delay_secs = $${paramIndex++}`);
        values.push(updates.retryDelaySecs);
      }
      if (updates.proxyPassword !== undefined) {
        setClauses.push(`proxy_password_encrypted = $${paramIndex++}`);
        values.push(
          updates.proxyPassword === null ? null : encryptProxyPassword(updates.proxyPassword)
        );
      }

      values.push(current.id);
      const actorIdParam = paramIndex++;
      values.push(request.user!.id);
      const userIdParam = paramIndex++;

      const result = await client.query<ActorRow>(
        `
      UPDATE actors SET ${setClauses.join(', ')}
      WHERE id = $${actorIdParam} AND user_id = $${userIdParam}
      RETURNING *
    `,
        values
      );

      // Deleted between the lookup and the update.
      if (!result.rows[0]) {
        await client.query('ROLLBACK');
        reply.status(404);
        return ACTOR_NOT_FOUND;
      }

      if (
        updates.defaultRunOptions !== undefined ||
        updates.version !== undefined ||
        updates.actorDefinition !== undefined
      ) {
        await recordBuildIfNew(
          result.rows[0].id,
          updates.defaultRunOptions,
          updates.version,
          (m) => fastify.log.warn(m),
          updates.actorDefinition,
          client
        );
      }

      await client.query('COMMIT');
      updatedActor = result.rows[0];
    } catch (err) {
      await client.query('ROLLBACK').catch((e: unknown) => {
        releaseError = e as Error;
      });
      throw err;
    } finally {
      client.release(releaseError);
    }

    return {
      data: formatActor(
        { ...updatedActor, username: current.username },
        await loadActorDetails(updatedActor.id, updatedActor.user_id)
      ),
    };
  });

  /**
   * DELETE /v2/acts/:actorId - Delete actor (user-scoped)
   */
  fastify.delete<{
    Params: { actorId: string };
  }>(`/${segment}/:actorId`, async (request, reply) => {
    const { actorId } = request.params;
    const { force } = DeleteActorQuerySchema.parse(request.query);

    const client = await getClient();
    try {
      await client.query('BEGIN');

      // Resolve actor to concrete ID once at the top so sub-queries stay clean,
      // unknown actors 404 early, and operations have a stable key.
      const resolved = await resolveActor(actorId, request.user!.id, client);
      if (!resolved) {
        await client.query('ROLLBACK');
        reply.status(404);
        return ACTOR_NOT_FOUND;
      }
      const targetActorId = resolved.id;

      // Keep the default delete safe: callers must explicitly opt in before
      // removing the actor's execution history. The count is scoped by user so
      // a guessed actor id/name cannot reveal another tenant's runs.
      if (!force) {
        const runs = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM runs WHERE user_id = $2 AND actor_id = $1`,
          [targetActorId, request.user!.id]
        );
        if (Number(runs.rows[0]?.count ?? 0) > 0) {
          await client.query('ROLLBACK');
          reply.status(409);
          return {
            error: {
              type: 'actor-has-runs',
              message: 'Actor has runs. Set force=true to delete the actor and its runs.',
            },
          };
        }
      } else {
        // The schema deliberately keeps the default FK behaviour. Force delete
        // performs the cascade explicitly in the route, scoped to the actor and
        // tenant, so existing installations do not need a destructive migration.
        const activeRuns = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM runs
           WHERE user_id = $2 AND actor_id = $1 AND status IN ('READY', 'RUNNING', 'ABORTING')`,
          [targetActorId, request.user!.id]
        );
        if (Number(activeRuns.rows[0]?.count ?? 0) > 0) {
          await client.query('ROLLBACK');
          reply.status(409);
          return {
            error: {
              type: 'actor-has-active-runs',
              message:
                'Actor has active runs. Abort them and wait for termination before force deleting.',
            },
          };
        }
        // Delete runs and their deliveries in one statement so the cleanup
        // targets exactly the deleted rows — a subquery evaluated in a
        // separate statement could miss runs that turn terminal in between,
        // orphaning their deliveries (webhook_deliveries.run_id has no FK to
        // runs). The CTE keeps the id set server-side regardless of how large
        // the run history is.
        await client.query(
          `WITH deleted_runs AS (
             DELETE FROM runs
             WHERE user_id = $2 AND actor_id = $1 AND status NOT IN ('READY', 'RUNNING', 'ABORTING')
             RETURNING id
           )
           DELETE FROM webhook_deliveries wd
           USING deleted_runs d
           WHERE wd.run_id = d.id`,
          [targetActorId, request.user!.id]
        );
        const remainingRuns = await client.query<{ count: string }>(
          `SELECT COUNT(*)::text AS count FROM runs WHERE user_id = $2 AND actor_id = $1`,
          [targetActorId, request.user!.id]
        );
        if (Number(remainingRuns.rows[0]?.count ?? 0) > 0) {
          await client.query('ROLLBACK');
          reply.status(409);
          return {
            error: {
              type: 'actor-has-active-runs',
              message:
                'Actor has active runs. Abort them and wait for termination before force deleting.',
            },
          };
        }
      }

      await client.query(`DELETE FROM actors WHERE id = $1 AND user_id = $2`, [
        targetActorId,
        request.user!.id,
      ]);
      await client.query('COMMIT');
      reply.status(204);
    } catch (err) {
      try {
        await client.query('ROLLBACK');
      } catch {
        // Ignore rollback errors if transaction was already aborted or connection closed
      }
      if ((err as { code?: string }).code === '23503') {
        reply.status(409);
        return {
          error: {
            type: 'actor-has-runs',
            message: force
              ? 'A run was created while the actor was being deleted. Retry the force deletion.'
              : 'Actor has runs. Set force=true to delete the actor and its runs.',
          },
        };
      }
      throw err;
    } finally {
      client.release();
    }
  });

  /**
   * GET /v2/acts/:actorId/runs - List one actor's runs (user-scoped).
   *
   * Same query params, response shape and ordering as GET /v2/actor-runs —
   * both go through `listRuns`. The actor is resolved by ID or name with the
   * same user-scoped resolveActor lookup as GET /acts/:actorId, and runs are filtered by
   * the resolved `actors.id` (the path param may be a name).
   */
  fastify.get<{ Params: { actorId: string } }>(
    `/${segment}/:actorId/runs`,
    async (request, reply) => {
      const { actorId } = request.params;
      const q = ListRunsQuerySchema.parse(request.query);

      const actor = await resolveActor(actorId, request.user!.id);

      if (!actor) {
        reply.status(404);
        return ACTOR_NOT_FOUND;
      }

      return {
        data: await listRuns(request.user!.id, { ...q, actorId: actor.id }, publicUrls(request)),
      };
    }
  );

  /**
   * POST /v2/acts/:actorId/runs - Start actor run
   *
   * Apify contract: the body is the actor input and run options come from
   * the query string (`timeout`, `memory`, `waitForFinish`, base64
   * `webhooks` / `envVars`). The legacy wrapper body `{ input, timeout,
   * memory, envVars, webhooks }` is also accepted, as a documented
   * extension — see lib/run-body.ts. `waitForFinish=N` (clamped to 60) holds the response
   * until the new run is terminal or N seconds pass, like GET
   * /actor-runs/:runId, and then returns the full run object.
   */
  fastify.post<{
    Params: { actorId: string };
    Body: unknown;
  }>(`/${segment}/:actorId/runs`, async (request, reply) => {
    const { actorId } = request.params;
    const unsupported = unsupportedRunBodyMessage(request.headers['content-type'], request.body);
    if (unsupported) {
      reply.status(415);
      return { error: { type: 'unsupported-media-type', message: unsupported } };
    }
    const parsed = parseRunStartRequest(request.body, request.query);
    const { input, envVars, webhooks } = parsed;
    if (parsed.legacy) {
      request.log.info({ actorId }, 'run-body: legacy');
    }

    // Get actor by ID, name or username~name, scoped to user. We need the actor's
    // default_run_options before we can resolve the run's timeout/memory.
    // Kept in the `{ rows }` shape the rest of this handler reads.
    const resolved = await resolveActor(actorId, request.user!.id);
    const actor = { rows: resolved ? [resolved] : [] };

    if (!actor.rows[0]) {
      reply.status(404);
      return { error: { type: 'record-not-found', message: 'Actor not found' } };
    }

    // Resolution order for timeout/memory: request override (query string,
    // or the legacy wrapper body) → actor's
    // default_run_options (set via `crc push` or PUT /v2/acts/:id) → the
    // platform fallback (3600s / 1024 MB). Previously the handler ignored
    // the actor's defaults and always fell back to 3600/1024 when the
    // request body omitted them, so actors configured with e.g.
    // timeoutSecs=7200 were silently killed at 3600s.
    const actorDefaults = (actor.rows[0].default_run_options ?? null) as {
      timeoutSecs?: number;
      memoryMbytes?: number;
    } | null;
    const timeout = parsed.timeout ?? actorDefaults?.timeoutSecs ?? 3600;
    const memory = parsed.memory ?? actorDefaults?.memoryMbytes ?? 1024;

    // Create default storages for this run
    const datasetId = nanoid();
    const kvStoreId = nanoid();
    const requestQueueId = nanoid();
    const runId = nanoid();

    // Create storages with user ownership.
    // KEEP-IN-SYNC: the rerun endpoint (routes/runs.ts POST
    // /actor-runs/:runId/rerun) clones this creation flow — storage trio,
    // INPUT write, build stamp. Update both together. (Rerun copies the
    // origin's stored INPUT record as-is, so the body/query parsing in
    // lib/run-body.ts has no rerun counterpart.)
    await query('INSERT INTO datasets (id, user_id) VALUES ($1, $2)', [
      datasetId,
      request.user!.id,
    ]);
    await query('INSERT INTO key_value_stores (id, user_id) VALUES ($1, $2)', [
      kvStoreId,
      request.user!.id,
    ]);
    await query('INSERT INTO request_queues (id, user_id) VALUES ($1, $2)', [
      requestQueueId,
      request.user!.id,
    ]);

    // Always store input in the KV store (parseRunStartRequest turns a
    // missing input into an empty object)
    const { putKVRecord } = await import('../storage/s3.js');
    await putKVRecord(kvStoreId, 'INPUT', JSON.stringify(input), 'application/json');

    // Stamp the run with the actor's most recent SUCCEEDED build so the
    // run row (and downstream webhook resource block) carries buildId /
    // buildNumber instead of null. NULL stays valid for actors that have
    // never been pushed — the runs API and webhook payload both tolerate
    // it.
    // buildNumber is the build's own number ("0.1.3"), the same value GET
    // /actor-builds/:id reports, not the bare version ("0.1").
    const buildStamp = await selectRunBuildStamp(actor.rows[0].id);
    const buildId = buildStamp?.build_id ?? null;
    const buildNumber = buildStamp?.build_number ?? null;

    // Create run record with READY status so Runner picks it up (with user ownership)
    // meta.origin: ACTOR when an actor's own run token started it
    // (Actor.call / Actor.start), API for every other caller.
    const origin = request.user!.runId ? 'ACTOR' : 'API';
    const result = await query<Omit<RunRow, 'default_dataset_item_count'>>(
      `
      INSERT INTO runs (id, actor_id, user_id, status, default_dataset_id, default_key_value_store_id, default_request_queue_id, timeout_secs, memory_mbytes, build_id, build_number, origin)
      VALUES ($1, $2, $3, 'READY', $4, $5, $6, $7, $8, $9, $10, $11)
      RETURNING *
    `,
      [
        runId,
        actor.rows[0].id,
        request.user!.id,
        datasetId,
        kvStoreId,
        requestQueueId,
        timeout,
        memory,
        buildId,
        buildNumber,
        origin,
      ]
    );

    // Store runtime env vars in Redis if provided
    if (envVars && Object.keys(envVars).length > 0) {
      await redis.set(`run:${runId}:envVars`, JSON.stringify(envVars), 'EX', 86400);
    }

    // Persist per-run webhooks. Inserted as rows in the existing `webhooks`
    // table with run_id set so the runner's match query unions them in
    // alongside admin-configured (actor-scoped or global) webhooks. Headers
    // arrive Apify-shape as a JSON-string `headersTemplate` and are parsed
    // once at INSERT — Crawlee Cloud doesn't yet run header values through
    // the templating engine. Known SDK clients don't use {{vars}} in headers,
    // so this is non-blocking; full templating is tracked as a TODO in
    // docs/apify-compatibility.md.
    if (Array.isArray(webhooks) && webhooks.length > 0) {
      const persistedRunId = result.rows[0]!.id;
      for (const wh of webhooks) {
        let parsedHeaders: Record<string, string> | null = null;
        if (wh.headersTemplate) {
          try {
            parsedHeaders = JSON.parse(wh.headersTemplate) as Record<string, string>;
          } catch {
            // Malformed headersTemplate — webhook delivers without those headers,
            // operator can inspect via webhook_deliveries.
            parsedHeaders = null;
          }
        }
        await query(
          `INSERT INTO webhooks (id, user_id, event_types, request_url, payload_template, run_id, headers, is_enabled)
           VALUES ($1, $2, $3, $4, $5, $6, $7, true)`,
          [
            nanoid(),
            request.user!.id,
            wh.eventTypes,
            wh.requestUrl,
            wh.payloadTemplate ?? null,
            persistedRunId,
            parsedHeaders ? JSON.stringify(parsedHeaders) : null,
          ]
        );
      }
    }

    // Notify Runner about new job
    await redis.publish('run:new', runId);

    reply.status(201);

    // The run exists from here on: a failure while waiting must not turn
    // into a 5xx, or apify-client retries the POST and starts a duplicate
    // run. Any wait error falls through to the creation response.
    if (parsed.waitForFinish > 0) {
      const abort = waitAbortSignal(reply);
      try {
        const run = await waitForTerminal({
          load: () => loadRun(runId, request.user!.id),
          isTerminal: (r) => isTerminalStatus(r.status),
          waitSecs: parsed.waitForFinish,
          signal: abort.signal,
          // Only a request that actually waits leaves the latency histogram.
          onWait: () => markLongPoll(request),
        });
        // Only null if the run was deleted mid-wait; fall through to the
        // creation response below.
        if (run) return { data: formatRun(run, publicUrls(request)) };
      } catch (err) {
        request.log.warn(
          { err, runId },
          'waitForFinish failed after run start; returning the created run'
        );
      } finally {
        abort.dispose();
      }
    }

    // The full run object, like every other run endpoint (apify-client 3
    // validates the start response as a run). Its dataset was created above
    // and is still empty.
    return {
      data: formatRun({ ...result.rows[0]!, default_dataset_item_count: 0 }, publicUrls(request)),
    };
  });

  /**
   * POST /v2/acts/:actorId/run-sync - Run actor and wait for finish
   * (Simplified version - in production would need actual container execution)
   */
  fastify.post<{
    Params: { actorId: string };
    Body: unknown;
  }>(`/${segment}/:actorId/run-sync`, async (request, reply) => {
    // For now, just create the run - it does not wait for the run to finish.
    // Forwards body, query string (run options, `?token=`), Authorization
    // and Content-Type so the start route sees the request as sent.
    // Always targets /acts, which stays registered alongside the /actors alias.
    const queryIndex = request.url.indexOf('?');
    const search = queryIndex === -1 ? '' : request.url.slice(queryIndex);
    const headers: Record<string, string> = {};
    if (request.headers.authorization) headers.authorization = request.headers.authorization;
    if (request.headers['content-type']) headers['content-type'] = request.headers['content-type'];

    // Re-serialize the parsed body: injecting a parsed JSON string or number
    // would send it raw. A re-serialized body is sent as JSON, whatever it
    // arrived as — the form parser has already turned an empty
    // form-urlencoded body into `{}`, and re-sending that with the form
    // content type would store INPUT as the string "{}". Bodies the start
    // route refuses keep their raw form and content type so it answers them
    // with the same 415: Buffers (text/plain, octet-stream) and non-empty
    // form-urlencoded strings.
    let payload: string | Buffer | undefined;
    if (
      Buffer.isBuffer(request.body) ||
      isNonEmptyFormBody(request.headers['content-type'], request.body)
    ) {
      payload = request.body as string | Buffer;
    } else if (request.body !== undefined) {
      payload = JSON.stringify(request.body);
      headers['content-type'] = 'application/json';
    }

    // The injected request would otherwise build its URLs (consoleUrl)
    // from light-my-request's localhost authority, not this request's.
    // (Awaited inside the callback: inject dispatches lazily, on then().)
    const res = await withPublicUrls(
      publicUrls(request),
      async () =>
        await fastify.inject({
          method: 'POST',
          url: `/v2/acts/${encodeURIComponent(request.params.actorId)}/runs${search}`,
          headers,
          ...(payload !== undefined ? { payload } : {}),
        })
    );
    reply.status(res.statusCode);
    const contentType = res.headers['content-type'];
    if (contentType) reply.header('content-type', contentType);
    return reply.send(res.payload);
  });
};

/**
 * default_run_options as returned to clients: without the image pin
 * (imageDigest / imageId). Write-only on purpose — clients (pre-digest
 * `crc push`, the dashboard) send the fetched options back as the base of
 * their next write, and an echoed pin would keep runs on the previous build
 * after the tag moved. The pin is shown on the build (imageDigest) instead.
 */
function publicRunOptions(options: unknown): unknown {
  if (!options || typeof options !== 'object') return options;
  const { imageDigest: _digest, imageId: _id, ...rest } = options as Record<string, unknown>;
  return rest;
}

/** What a single-actor response adds to the row: its versions and stats. */
interface ActorDetails {
  versions: VersionRow[];
  totalBuilds: number;
  totalRuns: number;
  lastRunStartedAt: Date | null;
}

/**
 * The versions and stats of one of `userId`'s actors, for the Apify actor
 * object (apify-client 3 requires `versions` and `stats`). Runs are counted
 * through `user_id` so the query walks idx_runs_user_actor_created.
 */
async function loadActorDetails(actorId: string, userId: string | null): Promise<ActorDetails> {
  const [versions, stats] = await Promise.all([
    query<VersionRow>(
      `/* actor-details */ SELECT * FROM actor_versions WHERE actor_id = $1 ORDER BY created_at, id`,
      [actorId]
    ),
    query<{ total_builds: number; total_runs: number; last_run_started_at: Date | null }>(
      `/* actor-details */ SELECT
         (SELECT COUNT(*) FROM actor_builds WHERE actor_id = $1)::int AS total_builds,
         (SELECT COUNT(*) FROM runs WHERE user_id = $2 AND actor_id = $1)::int AS total_runs,
         (SELECT MAX(created_at) FROM runs WHERE user_id = $2 AND actor_id = $1)
           AS last_run_started_at`,
      [actorId, userId]
    ),
  ]);
  const row = stats.rows[0];
  return {
    versions: versions.rows,
    totalBuilds: row?.total_builds ?? 0,
    totalRuns: row?.total_runs ?? 0,
    lastRunStartedAt: row?.last_run_started_at ?? null,
  };
}

/**
 * The actor object: the dashboard's fields plus Apify's (apify-client 3
 * validates single-actor responses against the spec). `details` is given
 * for single-actor responses; list items carry no versions.
 */
function formatActor(row: ActorRowWithUsername, details?: ActorDetails) {
  return {
    id: row.id,
    name: row.name,
    // apify-client / the Apify MCP server address actors as `username/name`.
    username: row.username,
    userId: row.user_id,
    title: row.title,
    description: row.description,
    // Required to be an object: `{}` when the actor has no defaults.
    defaultRunOptions: publicRunOptions(row.default_run_options) ?? {},
    maxRetries: row.max_retries,
    retryDelaySecs: row.retry_delay_secs,
    hasProxyOverride: row.proxy_password_encrypted !== null,
    // Actors are only ever visible to their owner here.
    isPublic: false,
    createdAt: row.created_at,
    modifiedAt: row.modified_at,
    ...(details
      ? {
          versions: details.versions.map(formatVersion),
          stats: {
            totalBuilds: details.totalBuilds,
            totalRuns: details.totalRuns,
            // Omitted, not null, for an actor that never ran: the spec
            // types it as a date.
            ...(details.lastRunStartedAt ? { lastRunStartedAt: details.lastRunStartedAt } : {}),
          },
        }
      : {}),
  };
}
