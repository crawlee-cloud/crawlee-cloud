/**
 * Permission matrix: every route of the real app, called as every kind of
 * caller, checked against permissions.table.ts.
 *
 * Routes come from Fastify's onRoute hook on the same app production builds
 * (registerV2Routes + authRoutes), so a route missing from the table fails
 * here and has to declare its access. Every seeded resource belongs to
 * `owner`; the table says, per caller, whether a call is allowed (2xx),
 * 401, 403 or 404. Calls that consume or destroy a resource get a fresh one
 * per call (the table's `request` builders), so the order of calls doesn't
 * matter.
 *
 * Besides the status, a 2xx answer to anyone but the owner (and the owner's
 * run token) must not contain any of the owner's resource ids: a list or
 * lookup that answers 200 with another tenant's data is a leak even when
 * the status looks right.
 *
 * All mismatches are collected and reported together.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance, InjectOptions } from 'fastify';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
} from './setup.js';
import {
  CALLERS,
  ROUTE_TABLE,
  type Caller,
  type Ctx,
  type Fresh,
  type RouteCase,
  type SeedIds,
} from './permissions.table.js';

describe('Route permissions (integration)', () => {
  let app: FastifyInstance;
  const routes = new Set<string>();

  let ids: SeedIds;
  let tokens: Record<Caller, string | null>;
  let ownerToken: string;
  let ctx: Ctx;

  beforeAll(async () => {
    app = await createTestApp({
      onRoute: (route) => {
        const methods = Array.isArray(route.method) ? route.method : [route.method];
        for (const method of methods) routes.add(`${method} ${route.url}`);
      },
    });
    await runMigrations();
    await ensureS3Bucket();
    await cleanDatabase();
    await seed();
  });

  afterAll(async () => {
    await cleanDatabase();
    await app.close();
  });

  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  let counter = 0;
  const unique = () => `${Date.now().toString(36)}${(counter++).toString(36)}`;

  /** A call as the owner that must succeed; returns `data`. */
  async function asOwner(
    method: InjectOptions['method'],
    url: string,
    payload?: unknown,
    headers: Record<string, string> = {}
  ): Promise<Record<string, unknown>> {
    const res = await app.inject({
      method,
      url,
      headers: { ...bearer(ownerToken), ...headers },
      ...(payload !== undefined ? { payload: payload as InjectOptions['payload'] } : {}),
    });
    if (res.statusCode >= 300) {
      throw new Error(`seed ${method} ${url} failed: ${res.statusCode} ${res.body}`);
    }
    return res.body ? (res.json().data as Record<string, unknown>) : {};
  }

  async function seed(): Promise<void> {
    const { pool } = await import('../../src/db/index.js');
    const { createToken } = await import('../../src/auth/index.js');
    const { mintRunToken } = await import('../../../runner/src/run-token.js');

    const ownerEmail = 'owner@permissions.test.local';
    const ownerPassword = 'pw-permissions-owner-1';
    const owner = await createTestUser(ownerEmail, ownerPassword);
    ownerToken = owner.token;
    const other = await createTestUser('other@permissions.test.local', 'pw-permissions-other-1');
    const adminUser = await createTestUser(
      'admin@permissions.test.local',
      'pw-permissions-admin-1'
    );
    await pool.query(`UPDATE users SET role = 'admin' WHERE id = $1`, [adminUser.userId]);
    const admin = createToken({
      userId: adminUser.userId,
      email: 'admin@permissions.test.local',
      role: 'admin',
    });
    tokens = {
      anon: null,
      admin,
      owner: owner.token,
      other: other.token,
      runToken: null,
      finishedRunToken: null,
    };

    const actorId = (await asOwner('POST', '/v2/acts', { name: 'perm-actor' })).id as string;

    // The actor's default build: a SUCCEEDED build of its `latest` version.
    const versionId = (
      await asOwner('POST', `/v2/acts/${actorId}/versions`, {
        versionNumber: '0.0',
        buildTag: 'latest',
      })
    ).id as string;
    const buildId = (await asOwner('POST', `/v2/acts/${actorId}/builds`, { versionId }))
      .id as string;
    await pool.query(
      `UPDATE actor_builds SET status = 'SUCCEEDED', finished_at = NOW() WHERE id = $1`,
      [buildId]
    );

    const startRun = async (input?: unknown) => {
      const run = await asOwner('POST', `/v2/acts/${actorId}/runs`, input ?? {});
      return run as {
        id: string;
        defaultDatasetId: string;
        defaultKeyValueStoreId: string;
        defaultRequestQueueId: string;
      };
    };
    const claim = async (runId: string) => {
      const claimed = await pool.query<{ id: string; user_id: string; timeout_secs: number }>(
        `UPDATE runs SET status = 'RUNNING', started_at = NOW() WHERE id = $1
         RETURNING id, user_id, timeout_secs`,
        [runId]
      );
      return claimed.rows[0]!;
    };

    // The running run and its token; its default storages are the seeded ones.
    const run = await startRun();
    tokens.runToken = await mintRunToken(pool, await claim(run.id));

    // A run that has finished: its token is no longer accepted.
    const finished = await startRun();
    tokens.finishedRunToken = await mintRunToken(pool, await claim(finished.id));
    await pool.query(
      `UPDATE runs SET status = 'SUCCEEDED', finished_at = NOW() + INTERVAL '1 second' WHERE id = $1`,
      [finished.id]
    );

    const key = 'OUTPUT';
    await asOwner(
      'PUT',
      `/v2/key-value-stores/${run.defaultKeyValueStoreId}/records/${key}`,
      { permission: 'seed' },
      { 'content-type': 'application/json' }
    );
    await asOwner('POST', `/v2/datasets/${run.defaultDatasetId}/items`, [{ permission: 'seed' }]);
    const requestId = (
      await asOwner('POST', `/v2/request-queues/${run.defaultRequestQueueId}/requests`, {
        url: 'https://example.com/seed',
        uniqueKey: 'https://example.com/seed',
      })
    ).requestId as string;

    const createWebhook = async () =>
      (
        await asOwner('POST', '/v2/webhooks', {
          eventTypes: ['ACTOR.RUN.SUCCEEDED'],
          // Loopback: safe-http refuses it, so a test delivery never leaves the machine.
          requestUrl: 'http://127.0.0.1:9/hook',
          condition: { actorId },
        })
      ).id as string;
    const createSchedule = async () =>
      (
        await asOwner('POST', '/v2/schedules', {
          actorId,
          name: `perm-schedule-${unique()}`,
          cronExpression: '0 0 * * *',
        })
      ).id as string;
    const createApiKey = async () =>
      (await asOwner('POST', '/v2/auth/api-keys', { name: 'perm' })).id as string;

    ids = {
      actorId,
      runId: run.id,
      finishedRunId: finished.id,
      datasetId: run.defaultDatasetId,
      storeId: run.defaultKeyValueStoreId,
      key,
      queueId: run.defaultRequestQueueId,
      requestId,
      versionId,
      buildId,
      webhookId: await createWebhook(),
      scheduleId: await createSchedule(),
      keyId: await createApiKey(),
      ownerEmail,
      ownerPassword,
    };

    const fresh: Fresh = {
      actor: async () =>
        (await asOwner('POST', '/v2/acts', { name: `perm-actor-${unique()}` })).id as string,
      runningRun: async () => (await claim((await startRun()).id)).id,
      failedRun: async () => {
        const { id } = await startRun({ permission: 'input' });
        await pool.query(
          `UPDATE runs SET status = 'FAILED', started_at = NOW(), finished_at = NOW() WHERE id = $1`,
          [id]
        );
        return id;
      },
      dataset: async () =>
        (await asOwner('POST', `/v2/datasets?name=perm-ds-${unique()}`)).id as string,
      kvStore: async () =>
        (await asOwner('POST', `/v2/key-value-stores?name=perm-kv-${unique()}`)).id as string,
      kvRecord: async () => {
        const k = `perm-${unique()}`;
        await asOwner(
          'PUT',
          `/v2/key-value-stores/${ids.storeId}/records/${k}`,
          { permission: 'fresh' },
          { 'content-type': 'application/json' }
        );
        return k;
      },
      queueWithRequest: async () => {
        const queueId = (await asOwner('POST', `/v2/request-queues?name=perm-rq-${unique()}`))
          .id as string;
        const requestId = (
          await asOwner('POST', `/v2/request-queues/${queueId}/requests`, {
            url: 'https://example.com/fresh',
            uniqueKey: 'https://example.com/fresh',
          })
        ).requestId as string;
        return { queueId, requestId };
      },
      version: async () =>
        (await asOwner('POST', `/v2/acts/${actorId}/versions`, { versionNumber: `8.${unique()}` }))
          .id as string,
      runningBuild: async () =>
        (await asOwner('POST', `/v2/acts/${actorId}/builds`, {})).id as string,
      webhook: createWebhook,
      schedule: createSchedule,
      apiKey: createApiKey,
    };
    ctx = { ids, fresh, unique };
  }

  /** The owner's resource ids that must never appear in another caller's 2xx answer. */
  function ownerIds(): string[] {
    const { key: _key, ownerEmail: _e, ownerPassword: _p, ...rest } = ids;
    return Object.values(rest);
  }

  /** 'ok' for the route's success statuses, else the status itself. */
  function classify(status: number, c: RouteCase): 'ok' | number {
    const ok = c.okStatus ? c.okStatus.includes(status) : status >= 200 && status < 300;
    return ok ? 'ok' : status;
  }

  async function call(route: string, c: RouteCase, caller: Caller) {
    const [method, pattern] = route.split(' ') as [InjectOptions['method'], string];
    const req = c.request ? await c.request(ctx) : {};
    const params: Record<string, string> = { ...(ids as unknown as Record<string, string>) };
    Object.assign(params, req.params);
    const path =
      req.path ??
      pattern.replace(/:([A-Za-z]+)/g, (_m, name: string) => {
        const value = params[name];
        if (value === undefined) throw new Error(`${route}: no value for :${name}`);
        return encodeURIComponent(value);
      });
    const qs = req.query ? `?${new URLSearchParams(req.query).toString()}` : '';
    const token = tokens[caller];
    return app.inject({
      method,
      url: path + qs,
      headers: { ...(token ? bearer(token) : {}), ...req.headers },
      ...(req.payload !== undefined ? { payload: req.payload as InjectOptions['payload'] } : {}),
    });
  }

  it('every route of the app is in the permission table', () => {
    expect(routes.size).toBeGreaterThan(100);
    // HEAD routes are the automatic twins of GET routes (see the table).
    const untabled = [...routes].filter((r) => {
      const key = r.startsWith('HEAD ') ? `GET ${r.slice(5)}` : r;
      return !(key in ROUTE_TABLE);
    });
    expect(untabled, 'routes with no entry in permissions.table.ts').toEqual([]);
    const stale = Object.keys(ROUTE_TABLE).filter((r) => !routes.has(r));
    expect(stale, 'table entries for routes the app no longer has').toEqual([]);
  });

  it('every route answers each caller as the table says', async () => {
    const mismatches: string[] = [];
    const secret = ownerIds();

    for (const route of [...routes].sort()) {
      const key = route.startsWith('HEAD ') ? `GET ${route.slice(5)}` : route;
      const c = ROUTE_TABLE[key];
      if (!c) continue; // reported by the test above
      for (const caller of CALLERS) {
        const res = await call(route, c, caller);
        const got = classify(res.statusCode, c);
        const want = c.expect[caller];
        if (got !== want) {
          mismatches.push(
            `${route} as ${caller}: expected ${want}, got ${res.statusCode} ${res.body.slice(0, 160)}`
          );
          continue;
        }
        const ownerSide = caller === 'owner' || caller === 'runToken';
        // Logging in with the owner's credentials answers with the owner, whoever asks.
        if (!ownerSide && got === 'ok' && key !== 'POST /v2/auth/login') {
          const leaked = secret.filter((id) => res.body.includes(id));
          if (leaked.length > 0) {
            mismatches.push(
              `${route} as ${caller}: 2xx body contains owner ids ${leaked.join(', ')}`
            );
          }
        }
      }
    }

    expect(mismatches).toEqual([]);
  }, 180_000);
});
