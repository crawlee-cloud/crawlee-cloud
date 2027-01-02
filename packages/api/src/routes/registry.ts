/**
 * Actor Registry routes for version and build management.
 *
 * GET /v2/acts/:actorId/versions - List versions
 * POST /v2/acts/:actorId/versions - Create version
 * GET /v2/acts/:actorId/versions/:versionId - Get version
 * DELETE /v2/acts/:actorId/versions/:versionId - Delete version
 *
 * GET /v2/acts/:actorId/builds - List builds
 * POST /v2/acts/:actorId/builds - Start build
 * GET /v2/acts/:actorId/builds/default - Get the default build (#117)
 * GET /v2/acts/:actorId/builds/:buildId - Get build
 * POST /v2/acts/:actorId/builds/:buildId/abort - Abort build
 * GET /v2/acts/:actorId/builds/:buildId/logs - Get build logs
 *
 * Every route is also served under /v2/actors/... (see ActorsSegmentOptions).
 *
 * GET /v2/actor-builds/:buildId - Get build by ID (actorBuildsRoutes, #117)
 *
 * Every route resolves `:actorId` (ID, name or username~name) to one of the
 * caller's own actors first and 404s otherwise, so another user's versions
 * and builds can't be read, deleted, started or aborted (#77). Build routes
 * additionally require the build to belong to the resolved actor.
 */

import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from 'fastify';
import type { ActorsSegmentOptions } from './actors.js';
import type pg from 'pg';
import { nanoid } from 'nanoid';
import { query, getClient } from '../db/index.js';
import { authenticate } from '../auth/middleware.js';
import { redis } from '../storage/redis.js';
import { resolveActor, ACTOR_NOT_FOUND, type ResolvedActor } from '../lib/resolve-actor.js';
import { CreateBuildSchema, CreateVersionSchema, isTrueQuery } from '@crawlee-cloud/contract';
import {
  BUILD_COLUMNS,
  BUILD_COLUMNS_B,
  BUILD_NUMBER_WINDOW_SQL,
  buildSelectSql,
  formatBuild,
  loadBuild,
  selectBuildStatus,
  selectDefaultBuild,
  type BuildRow,
} from '../lib/builds.js';
import {
  waitForTerminal,
  parseWaitForFinish,
  createWaitAbortFactory,
  isTerminalStatus,
  markLongPoll,
  type WaitAbortHandle,
} from '../lib/wait-for-terminal.js';
import { parseOffsetQuery } from '../lib/pagination.js';

export interface VersionRow {
  id: string;
  actor_id: string;
  version_number: string;
  source_type: string;
  source_url: string | null;
  dockerfile: string | null;
  build_tag: string | null;
  env_vars: Record<string, string> | null;
  is_deprecated: boolean;
  created_at: Date;
}

/**
 * Resolve the route's `:actorId` to one of the caller's actors. On a miss
 * the 404 is already set on `reply` and the caller returns ACTOR_NOT_FOUND.
 */
async function ownedActor(
  request: FastifyRequest<{ Params: { actorId: string } }>,
  reply: FastifyReply
): Promise<ResolvedActor | null> {
  const actor = await resolveActor(request.params.actorId, request.user!.id);
  if (!actor) reply.status(404);
  return actor;
}

const BUILD_NOT_FOUND = {
  error: { type: 'record-not-found', message: 'Build not found' },
} as const;

/**
 * Wait (`waitForFinish=N`, same semantics as GET /actor-runs/:runId, #111)
 * while the build is non-terminal, polling only the light `status` query,
 * then load the full row once. A missing build (null) ends the wait
 * immediately. Builds from POST /builds stay RUNNING (nothing consumes
 * build_queue), so such a wait always ends at the cap.
 */
async function loadBuildWithWait(
  request: FastifyRequest,
  reply: FastifyReply,
  waitAbortSignal: (reply: FastifyReply) => WaitAbortHandle,
  waitSecs: number,
  status: () => Promise<{ status: string } | null>,
  load: () => Promise<BuildRow | null>
): Promise<BuildRow | null> {
  if (waitSecs <= 0) return load();

  const abort = waitAbortSignal(reply);
  try {
    const last = await waitForTerminal({
      load: status,
      isTerminal: (b) => isTerminalStatus(b.status),
      waitSecs,
      signal: abort.signal,
      // Only a request that actually waits leaves the latency histogram.
      onWait: () => markLongPoll(request),
    });
    return last ? load() : null;
  } finally {
    abort.dispose();
  }
}

export const registryRoutes: FastifyPluginAsync<ActorsSegmentOptions> = async (
  fastify,
  opts = {}
) => {
  const segment = opts.actorsSegment ?? 'acts';
  // All routes require authentication
  fastify.addHook('preHandler', authenticate);

  /**
   * GET /v2/acts/:actorId/versions - List all versions
   */
  fastify.get<{ Params: { actorId: string } }>(
    `/${segment}/:actorId/versions`,
    async (request, reply) => {
      const actor = await ownedActor(request, reply);
      if (!actor) return ACTOR_NOT_FOUND;

      const result = await query<VersionRow>(
        `SELECT * FROM actor_versions WHERE actor_id = $1 ORDER BY created_at DESC`,
        [actor.id]
      );

      return {
        data: {
          total: result.rows.length,
          items: result.rows.map(formatVersion),
        },
      };
    }
  );

  /**
   * POST /v2/acts/:actorId/versions - Create new version
   */
  fastify.post<{
    Params: { actorId: string };
    Body: {
      versionNumber: string;
      sourceType?: string;
      sourceUrl?: string;
      dockerfile?: string;
      buildTag?: string;
      envVars?: Record<string, string>;
    };
  }>(`/${segment}/:actorId/versions`, async (request, reply) => {
    // A missing body arrives as undefined: validate it (400) instead of
    // destructuring it (500).
    const { versionNumber, sourceType, sourceUrl, dockerfile, buildTag, envVars } =
      CreateVersionSchema.parse(request.body ?? {});

    const actor = await ownedActor(request, reply);
    if (!actor) return ACTOR_NOT_FOUND;

    // A version number is unique per actor (UNIQUE (actor_id,
    // version_number)), and a build tag may point at one version per actor
    // (partial UNIQUE index idx_actor_versions_actor_tag, see db/migrate.ts).
    // Both used to surface as a 500 from the unique violation. Now, in one
    // transaction holding the actor row lock (so concurrent creates and
    // pushes of this actor go one after the other):
    //   - an existing version number is a 409 version-already-exists;
    //   - a tag another version holds moves to the new version, the
    //     "single pointer per tag" rule of findOrCreateActorVersion in
    //     routes/actors.ts. Clear first, then insert, as two statements: the
    //     clear in a data-modifying CTE ran after the INSERT, whose unique
    //     check then failed on the tag the CTE was meant to free (the same
    //     trap as #117).
    const id = nanoid();
    const client = await getClient();
    let result: pg.QueryResult<VersionRow>;
    try {
      await client.query('BEGIN');
      await client.query(`SELECT 1 FROM actors WHERE id = $1 FOR UPDATE`, [actor.id]);
      const existing = await client.query(
        `SELECT 1 FROM actor_versions WHERE actor_id = $1 AND version_number = $2`,
        [actor.id, versionNumber]
      );
      if (existing.rows[0]) {
        await client.query('ROLLBACK');
        reply.status(409);
        return {
          error: {
            type: 'version-already-exists',
            message: `Version ${versionNumber} of this actor already exists`,
          },
        };
      }
      if (buildTag != null) {
        await client.query(
          `UPDATE actor_versions SET build_tag = NULL WHERE actor_id = $1 AND build_tag = $2`,
          [actor.id, buildTag]
        );
      }
      result = await client.query<VersionRow>(
        `INSERT INTO actor_versions
           (id, actor_id, version_number, source_type, source_url, dockerfile, build_tag, env_vars)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
         RETURNING *`,
        [
          id,
          actor.id,
          versionNumber,
          sourceType || 'GIT_REPO',
          sourceUrl,
          dockerfile,
          buildTag,
          envVars ? JSON.stringify(envVars) : null,
        ]
      );
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      throw err;
    } finally {
      client.release();
    }

    reply.status(201);
    return { data: formatVersion(result.rows[0]!) };
  });

  /**
   * GET /v2/acts/:actorId/versions/:versionId - Get version details
   */
  fastify.get<{ Params: { actorId: string; versionId: string } }>(
    `/${segment}/:actorId/versions/:versionId`,
    async (request, reply) => {
      const { versionId } = request.params;
      const actor = await ownedActor(request, reply);
      if (!actor) return ACTOR_NOT_FOUND;

      const result = await query<VersionRow>(
        `SELECT * FROM actor_versions WHERE id = $1 AND actor_id = $2`,
        [versionId, actor.id]
      );

      if (!result.rows[0]) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Version not found' } };
      }

      return { data: formatVersion(result.rows[0]) };
    }
  );

  /**
   * DELETE /v2/acts/:actorId/versions/:versionId - Delete version
   */
  fastify.delete<{ Params: { actorId: string; versionId: string } }>(
    `/${segment}/:actorId/versions/:versionId`,
    async (request, reply) => {
      const { versionId } = request.params;
      const actor = await ownedActor(request, reply);
      if (!actor) return ACTOR_NOT_FOUND;

      // actors.current_version_id references actor_versions with no ON DELETE
      // action, so deleting the current version used to fail the FK (500).
      // Apify lets any version be deleted: clear the pointer in the same
      // transaction. The actor row is locked first so a concurrent push
      // can't point it back at the version between the two statements.
      const client = await getClient();
      try {
        await client.query('BEGIN');
        await client.query(`SELECT 1 FROM actors WHERE id = $1 FOR UPDATE`, [actor.id]);
        await client.query(
          `UPDATE actors SET current_version_id = NULL, modified_at = NOW()
            WHERE id = $1 AND current_version_id = $2`,
          [actor.id, versionId]
        );
        await client.query(`DELETE FROM actor_versions WHERE id = $1 AND actor_id = $2`, [
          versionId,
          actor.id,
        ]);
        await client.query('COMMIT');
      } catch (err) {
        await client.query('ROLLBACK').catch(() => {});
        throw err;
      } finally {
        client.release();
      }

      reply.status(204);
    }
  );

  /**
   * GET /v2/acts/:actorId/builds - List all builds
   */
  fastify.get<{
    Params: { actorId: string };
    Querystring: { offset?: string; limit?: string; desc?: string };
  }>(`/${segment}/:actorId/builds`, async (request, reply) => {
    // Apify's pagination. Newest first unless `desc=0`/`false` (the
    // dashboard relies on newest first, which predates the parameter).
    const offset = parseOffsetQuery(request.query.offset);
    const limit = Math.min(1000, Math.max(1, parseInt(request.query.limit || '1000', 10) || 1000));
    const desc = request.query.desc === undefined ? true : isTrueQuery(request.query.desc);

    const actor = await ownedActor(request, reply);
    if (!actor) return ACTOR_NOT_FOUND;

    // LEFT JOIN actor_versions so the dashboard can show "0.1 (latest)"
    // alongside the image, without an N+1 lookup per row. LEFT JOIN (not
    // inner) to keep historical builds whose version_id may have been
    // SET NULL when a version was deleted.
    // buildNumber's window covers all of a version's builds, since every
    // build of a version belongs to that version's actor.
    // The window function numbers every build of the actor before
    // LIMIT/OFFSET cut the page, so numbers don't depend on the page.
    const [countResult, result] = await Promise.all([
      query<{ total: string }>(
        `SELECT COUNT(*)::text AS total FROM actor_builds WHERE actor_id = $1`,
        [actor.id]
      ),
      query<BuildRow>(
        `SELECT ${BUILD_COLUMNS_B}, v.version_number, v.build_tag, a.user_id,
                  ${BUILD_NUMBER_WINDOW_SQL} AS build_number
             FROM actor_builds b
             JOIN actors a ON a.id = b.actor_id
             LEFT JOIN actor_versions v ON v.id = b.version_id
            WHERE b.actor_id = $1
            ORDER BY b.created_at ${desc ? 'DESC' : 'ASC'}, b.id ${desc ? 'DESC' : 'ASC'}
            LIMIT $2 OFFSET $3`,
        [actor.id, limit, offset]
      ),
    ]);

    return {
      data: {
        total: parseInt(countResult.rows[0]?.total ?? '0', 10),
        count: result.rows.length,
        offset,
        limit,
        desc,
        items: result.rows.map(formatBuild),
      },
    };
  });

  /**
   * POST /v2/acts/:actorId/builds - Start a new build
   */
  fastify.post<{
    Params: { actorId: string };
    Body: {
      versionId?: string;
      gitBranch?: string;
      gitCommit?: string;
    };
  }>(`/${segment}/:actorId/builds`, async (request, reply) => {
    const { versionId, gitBranch, gitCommit } = CreateBuildSchema.parse(request.body ?? {});

    const actor = await ownedActor(request, reply);
    if (!actor) return ACTOR_NOT_FOUND;
    const actorId = actor.id;

    // The version must belong to this actor: otherwise a caller could attach
    // another user's version to their build (and a made-up id would hit the
    // FK as a 500).
    if (versionId != null) {
      const version = await query(`SELECT 1 FROM actor_versions WHERE id = $1 AND actor_id = $2`, [
        versionId,
        actorId,
      ]);
      if (!version.rows[0]) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Version not found' } };
      }
    }

    const id = nanoid();
    const imageName = `crawlee-cloud/${actor.name}:${id.slice(0, 8)}`;

    const result = await query<BuildRow>(
      `WITH inserted AS (
         INSERT INTO actor_builds
         (id, actor_id, version_id, status, image_name, git_branch, git_commit, started_at)
         VALUES ($1, $2, $3, 'RUNNING', $4, $5, $6, NOW())
         RETURNING ${BUILD_COLUMNS}
       )
       ${buildSelectSql('inserted')}`,
      [id, actorId, versionId, imageName, gitBranch, gitCommit]
    );

    // Queue build job in Redis
    await redis.rpush(
      'build_queue',
      JSON.stringify({
        buildId: id,
        actorId,
        versionId,
        imageName,
        gitBranch,
        gitCommit,
      })
    );

    reply.status(201);
    return { data: formatBuild(result.rows[0]!) };
  });

  /**
   * GET /v2/acts/:actorId/builds/default - Get the actor's default build
   *
   * apify-client `actor.defaultBuild()` calls this, then GET
   * /actor-builds/:id and reads `actorDefinition`. The choice (newest
   * SUCCEEDED build of the `latest` version, else of the actor; never a
   * RUNNING orphan) lives in selectDefaultBuild. The static `default`
   * segment wins over `:buildId` in find-my-way regardless of order.
   */
  fastify.get<{ Params: { actorId: string } }>(
    `/${segment}/:actorId/builds/default`,
    async (request, reply) => {
      // Validated for a 400 on garbage, but never waited on: the default
      // build is always SUCCEEDED (terminal), so there is nothing to wait for.
      parseWaitForFinish(request.query);
      const actor = await ownedActor(request, reply);
      if (!actor) return ACTOR_NOT_FOUND;

      const build = await selectDefaultBuild(actor.id);
      if (!build) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Default build not found' } };
      }

      return { data: formatBuild(build) };
    }
  );

  /**
   * GET /v2/acts/:actorId/builds/:buildId - Get build details
   */
  fastify.get<{ Params: { actorId: string; buildId: string } }>(
    `/${segment}/:actorId/builds/:buildId`,
    async (request, reply) => {
      const { buildId } = request.params;
      const actor = await ownedActor(request, reply);
      if (!actor) return ACTOR_NOT_FOUND;

      const result = await query<BuildRow>(
        `${buildSelectSql()} WHERE b.id = $1 AND b.actor_id = $2`,
        [buildId, actor.id]
      );

      if (!result.rows[0]) {
        reply.status(404);
        return BUILD_NOT_FOUND;
      }

      return { data: formatBuild(result.rows[0]) };
    }
  );

  /**
   * POST /v2/acts/:actorId/builds/:buildId/abort - Abort a running build
   */
  fastify.post<{ Params: { actorId: string; buildId: string } }>(
    `/${segment}/:actorId/builds/:buildId/abort`,
    async (request, reply) => {
      const { buildId } = request.params;
      const actor = await ownedActor(request, reply);
      if (!actor) return ACTOR_NOT_FOUND;

      const result = await query<BuildRow>(
        `WITH aborted AS (
           UPDATE actor_builds
           SET status = 'ABORTED', finished_at = NOW()
           WHERE id = $1 AND actor_id = $2 AND status = 'RUNNING'
           RETURNING ${BUILD_COLUMNS}
         )
         ${buildSelectSql('aborted')}`,
        [buildId, actor.id]
      );

      if (!result.rows[0]) {
        reply.status(404);
        return { error: { type: 'record-not-found', message: 'Build not found or not running' } };
      }

      return { data: formatBuild(result.rows[0]) };
    }
  );

  /**
   * GET /v2/acts/:actorId/builds/:buildId/logs - Get build logs
   */
  fastify.get<{
    Params: { actorId: string; buildId: string };
    Querystring: { offset?: string; limit?: string };
  }>(`/${segment}/:actorId/builds/:buildId/logs`, async (request, reply) => {
    const { buildId } = request.params;
    const actor = await ownedActor(request, reply);
    if (!actor) return ACTOR_NOT_FOUND;

    // Logs are keyed by build ID alone, so check the build is this actor's.
    const build = await query('SELECT 1 FROM actor_builds WHERE id = $1 AND actor_id = $2', [
      buildId,
      actor.id,
    ]);
    if (!build.rows[0]) {
      reply.status(404);
      return BUILD_NOT_FOUND;
    }

    // Clamped like the other list params: Redis refuses an LRANGE bound that
    // is NaN or outside 64-bit integers. 2^32 is far past any build log.
    const offset = parseOffsetQuery(request.query.offset);
    const limit = Math.min(1000, Math.max(1, parseInt(request.query.limit || '100', 10) || 100));

    const logs = await redis.lrange(`build_logs:${buildId}`, offset, offset + limit - 1);

    return {
      data: {
        offset,
        limit,
        count: logs.length,
        items: logs.map((l) => JSON.parse(l)),
      },
    };
  });
};

/**
 * GET /v2/actor-builds/:buildId - Get a build by ID (apify-client
 * `client.build(id)`, `resourcePath: 'actor-builds'`).
 *
 * A separate plugin, registered once: the path has no actor segment, so it
 * must not be part of registryRoutes, which registerV2Routes registers twice
 * (/acts and /actors) — that would be a duplicate-route error. Scoped to the
 * caller through actor_builds.actor_id → actors.user_id; another user's
 * build is a 404. `waitForFinish=N` long-polls like GET /actor-runs/:runId.
 */
export const actorBuildsRoutes: FastifyPluginAsync = async (fastify) => {
  fastify.addHook('preHandler', authenticate);
  const waitAbortSignal = createWaitAbortFactory(fastify);

  fastify.get<{ Params: { buildId: string } }>('/actor-builds/:buildId', async (request, reply) => {
    const { buildId } = request.params;
    const waitSecs = parseWaitForFinish(request.query);

    const userId = request.user!.id;
    const build = await loadBuildWithWait(
      request,
      reply,
      waitAbortSignal,
      waitSecs,
      () => selectBuildStatus(buildId, userId),
      () => loadBuild(buildId, userId)
    );
    if (!build) {
      reply.status(404);
      return BUILD_NOT_FOUND;
    }

    return { data: formatBuild(build) };
  });
};

export function formatVersion(row: VersionRow) {
  return {
    id: row.id,
    actorId: row.actor_id,
    versionNumber: row.version_number,
    sourceType: row.source_type,
    sourceUrl: row.source_url,
    dockerfile: row.dockerfile,
    buildTag: row.build_tag,
    // Apify's shape: a list of { name, value }. Stored as a name → value
    // object (the shape POST /versions accepts).
    envVars: row.env_vars
      ? Object.entries(row.env_vars).map(([name, value]) => ({ name, value: String(value) }))
      : null,
    isDeprecated: row.is_deprecated,
    createdAt: row.created_at,
  };
}
