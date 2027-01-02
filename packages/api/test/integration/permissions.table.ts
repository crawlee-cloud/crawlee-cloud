/**
 * Expected access for every API route, per kind of caller.
 *
 * permissions.int.test.ts enumerates the routes of the real app (Fastify's
 * onRoute) and calls each one as every caller below, against resources owned
 * by `owner`. A route missing from this table fails that test, so a new
 * route has to declare who may call it.
 *
 * Callers:
 *   anon              no Authorization header
 *   admin             a JWT with the admin role (not the resources' owner)
 *   owner             the user who owns every seeded resource
 *   other             another normal user
 *   runToken          the owner's run token (`cpr_`) for a RUNNING run
 *   finishedRunToken  the owner's run token for a run that has finished
 *
 * Outcomes: 'ok' (the handler answered, by default a 2xx; see `okStatus`),
 * 401, 403, or 404 (another tenant's resource reads as missing, never as
 * forbidden, so ids don't leak).
 *
 * Admin is not a tenant bypass: an admin sees their own resources only, so
 * another user's resource is a 404 for them too. Admin-only routes are the
 * operator endpoints (scaler status, retention status).
 *
 * The run-token column mirrors RUN_TOKEN_SCOPE (src/auth/run-tokens.ts) and
 * docs/api.md "Run tokens".
 *
 * HEAD routes are Fastify's automatic twins of GET routes: they run the GET
 * handler and take the GET row's expectations.
 */

export type Caller = 'anon' | 'admin' | 'owner' | 'other' | 'runToken' | 'finishedRunToken';
export type Outcome = 'ok' | 401 | 403 | 404;
export type Expect = Readonly<Record<Caller, Outcome>>;

export const CALLERS: readonly Caller[] = [
  'anon',
  'finishedRunToken',
  'other',
  'admin',
  'runToken',
  'owner',
];

/** The seeded resources, all owned by `owner`. */
export interface SeedIds {
  actorId: string;
  /** RUNNING run of actorId; runToken belongs to it. */
  runId: string;
  /** SUCCEEDED run of actorId (with started/finished times); finishedRunToken belonged to it. */
  finishedRunId: string;
  datasetId: string;
  storeId: string;
  /** A record in storeId, also present in runId's default KV store. */
  key: string;
  queueId: string;
  requestId: string;
  versionId: string;
  /** SUCCEEDED build of versionId (the actor's default build). */
  buildId: string;
  webhookId: string;
  scheduleId: string;
  keyId: string;
  ownerEmail: string;
  ownerPassword: string;
}

/** Create new resources owned by `owner`, for calls that consume or destroy them. */
export interface Fresh {
  actor(): Promise<string>;
  runningRun(): Promise<string>;
  /** FAILED run with an INPUT record, so resurrect and rerun both succeed. */
  failedRun(): Promise<string>;
  dataset(): Promise<string>;
  kvStore(): Promise<string>;
  /** A new record in the seeded store; returns its key. */
  kvRecord(): Promise<string>;
  /** A new queue holding one request. */
  queueWithRequest(): Promise<{ queueId: string; requestId: string }>;
  version(): Promise<string>;
  runningBuild(): Promise<string>;
  webhook(): Promise<string>;
  schedule(): Promise<string>;
  apiKey(): Promise<string>;
}

export interface Ctx {
  ids: SeedIds;
  fresh: Fresh;
  /** A value no other call has used (names, unique keys). */
  unique(): string;
}

export interface Req {
  /** The URL path, for routes whose pattern isn't one (`OPTIONS *`). */
  path?: string;
  /** Path params, defaulting to the seeded id of the same name. */
  params?: Record<string, string>;
  query?: Record<string, string>;
  payload?: unknown;
  headers?: Record<string, string>;
}

export interface RouteCase {
  expect: Expect;
  /** Builds one call. Runs once per caller, so fresh resources are per call. */
  request?: (ctx: Ctx) => Req | Promise<Req>;
  /** Statuses that count as 'ok' (default: any 2xx). */
  okStatus?: readonly number[];
}

// ---------------------------------------------------------------- profiles

/** Anyone, authenticated or not. */
const PUBLIC: Expect = {
  anon: 'ok',
  admin: 'ok',
  owner: 'ok',
  other: 'ok',
  runToken: 'ok',
  finishedRunToken: 'ok',
};

/** The caller's own account or collection (list/create), run tokens included. */
const ACCOUNT: Expect = {
  anon: 401,
  admin: 'ok',
  owner: 'ok',
  other: 'ok',
  runToken: 'ok',
  finishedRunToken: 401,
};

/** Like ACCOUNT, refused to run tokens. */
const ACCOUNT_NO_RUN_TOKEN: Expect = { ...ACCOUNT, runToken: 403 };

/** A resource of the owner, run tokens included (they act as the owner). */
const OWNED: Expect = {
  anon: 401,
  admin: 404,
  owner: 'ok',
  other: 404,
  runToken: 'ok',
  finishedRunToken: 401,
};

/** Like OWNED, refused to run tokens. */
const OWNED_NO_RUN_TOKEN: Expect = { ...OWNED, runToken: 403 };

/** Operator endpoints. */
const ADMIN: Expect = {
  anon: 401,
  admin: 'ok',
  owner: 403,
  other: 403,
  runToken: 403,
  finishedRunToken: 401,
};

// ------------------------------------------------------------------- table

function actorRoutes(seg: 'acts' | 'actors'): Record<string, RouteCase> {
  const p = `/v2/${seg}`;
  return {
    [`GET ${p}`]: { expect: ACCOUNT },
    [`POST ${p}`]: {
      expect: ACCOUNT_NO_RUN_TOKEN,
      request: (c) => ({ payload: { name: `perm-actor-${c.unique()}` } }),
    },
    [`GET ${p}/:actorId`]: { expect: OWNED },
    [`PUT ${p}/:actorId`]: {
      expect: OWNED_NO_RUN_TOKEN,
      request: () => ({ payload: { title: 'Permission test' } }),
    },
    [`DELETE ${p}/:actorId`]: {
      expect: OWNED_NO_RUN_TOKEN,
      request: async (c) => ({ params: { actorId: await c.fresh.actor() } }),
    },
    [`GET ${p}/:actorId/runs`]: { expect: OWNED },
    [`POST ${p}/:actorId/runs`]: { expect: OWNED, request: () => ({ payload: {} }) },
    [`POST ${p}/:actorId/run-sync`]: { expect: OWNED, request: () => ({ payload: {} }) },

    [`GET ${p}/:actorId/versions`]: { expect: OWNED_NO_RUN_TOKEN },
    [`POST ${p}/:actorId/versions`]: {
      expect: OWNED_NO_RUN_TOKEN,
      request: (c) => ({ payload: { versionNumber: `9.${c.unique()}` } }),
    },
    [`GET ${p}/:actorId/versions/:versionId`]: { expect: OWNED_NO_RUN_TOKEN },
    [`DELETE ${p}/:actorId/versions/:versionId`]: {
      expect: OWNED_NO_RUN_TOKEN,
      request: async (c) => ({ params: { versionId: await c.fresh.version() } }),
    },
    // The builds list is not in the run-token scope (docs/api.md).
    [`GET ${p}/:actorId/builds`]: { expect: OWNED_NO_RUN_TOKEN },
    [`POST ${p}/:actorId/builds`]: { expect: OWNED_NO_RUN_TOKEN, request: () => ({ payload: {} }) },
    [`GET ${p}/:actorId/builds/default`]: { expect: OWNED },
    [`GET ${p}/:actorId/builds/:buildId`]: { expect: OWNED },
    [`POST ${p}/:actorId/builds/:buildId/abort`]: {
      expect: OWNED_NO_RUN_TOKEN,
      request: async (c) => ({ params: { buildId: await c.fresh.runningBuild() } }),
    },
    [`GET ${p}/:actorId/builds/:buildId/logs`]: { expect: OWNED_NO_RUN_TOKEN },
  };
}

export const ROUTE_TABLE: Readonly<Record<string, RouteCase>> = {
  // CORS preflight, answered by @fastify/cors before any auth.
  'OPTIONS *': {
    expect: PUBLIC,
    request: () => ({
      path: '/v2/datasets',
      headers: {
        origin: 'http://localhost:3000',
        'access-control-request-method': 'GET',
      },
    }),
  },

  // ---- auth
  'POST /v2/auth/login': {
    expect: PUBLIC,
    request: (c) => ({ payload: { email: c.ids.ownerEmail, password: c.ids.ownerPassword } }),
  },
  'GET /v2/auth/me': { expect: ACCOUNT_NO_RUN_TOKEN },
  'POST /v2/auth/api-keys': {
    expect: ACCOUNT_NO_RUN_TOKEN,
    request: () => ({ payload: { name: 'permission-test' } }),
  },
  'GET /v2/auth/api-keys': { expect: ACCOUNT_NO_RUN_TOKEN },
  'DELETE /v2/auth/api-keys/:keyId': {
    expect: OWNED_NO_RUN_TOKEN,
    request: async (c) => ({ params: { keyId: await c.fresh.apiKey() } }),
  },

  // ---- actors, versions, builds (under both segments)
  ...actorRoutes('acts'),
  ...actorRoutes('actors'),
  'GET /v2/actor-builds/:buildId': { expect: OWNED },

  // ---- runs
  'GET /v2/actor-runs': { expect: ACCOUNT },
  'GET /v2/actor-runs/stats': { expect: ACCOUNT_NO_RUN_TOKEN },
  'GET /v2/actor-runs/histogram': { expect: ACCOUNT_NO_RUN_TOKEN },
  'GET /v2/actor-runs/costs': {
    expect: ACCOUNT_NO_RUN_TOKEN,
    request: (c) => ({ query: { ids: c.ids.finishedRunId } }),
  },
  'GET /v2/actor-runs/:runId': { expect: OWNED },
  'GET /v2/actor-runs/:runId/cost': {
    expect: OWNED_NO_RUN_TOKEN,
    request: (c) => ({ params: { runId: c.ids.finishedRunId } }),
  },
  // Own run only for run tokens; runId is the token's run.
  'PUT /v2/actor-runs/:runId': {
    expect: OWNED,
    request: () => ({ payload: { statusMessage: 'permission test' } }),
  },
  'POST /v2/actor-runs/:runId/abort': {
    expect: OWNED,
    request: async (c) => ({ params: { runId: await c.fresh.runningRun() } }),
  },
  'POST /v2/actor-runs/:runId/resurrect': {
    expect: OWNED_NO_RUN_TOKEN,
    request: async (c) => ({ params: { runId: await c.fresh.failedRun() } }),
  },
  'POST /v2/actor-runs/:runId/rerun': {
    expect: OWNED_NO_RUN_TOKEN,
    request: async (c) => ({ params: { runId: await c.fresh.failedRun() } }),
  },
  'POST /v2/actor-runs/:runId/ingest-crawler-stats': {
    expect: OWNED_NO_RUN_TOKEN,
    request: (c) => ({ params: { runId: c.ids.finishedRunId } }),
  },
  'GET /v2/actor-runs/:runId/dataset/items': { expect: OWNED },
  'GET /v2/actor-runs/:runId/key-value-store/records/:key': { expect: OWNED },

  // ---- logs
  'POST /v2/actor-runs/:runId/logs': {
    expect: OWNED,
    request: () => ({ payload: { message: 'permission test' } }),
  },
  'GET /v2/actor-runs/:runId/logs': { expect: OWNED },
  'GET /v2/actor-runs/:runId/logs/raw': { expect: OWNED },
  'GET /v2/actor-runs/:runId/log': { expect: OWNED },

  // ---- datasets
  'GET /v2/datasets': { expect: ACCOUNT },
  'POST /v2/datasets': {
    expect: ACCOUNT,
    request: (c) => ({ query: { name: `perm-ds-${c.unique()}` } }),
  },
  'GET /v2/datasets/:datasetId': { expect: OWNED },
  'DELETE /v2/datasets/:datasetId': {
    expect: OWNED,
    request: async (c) => ({ params: { datasetId: await c.fresh.dataset() } }),
  },
  'GET /v2/datasets/:datasetId/items': { expect: OWNED },
  'POST /v2/datasets/:datasetId/items': {
    expect: OWNED,
    request: () => ({ payload: [{ permission: 'test' }] }),
  },

  // ---- key-value stores
  'GET /v2/key-value-stores': { expect: ACCOUNT },
  'POST /v2/key-value-stores': {
    expect: ACCOUNT,
    request: (c) => ({ query: { name: `perm-kv-${c.unique()}` } }),
  },
  'GET /v2/key-value-stores/:storeId': { expect: OWNED },
  'DELETE /v2/key-value-stores/:storeId': {
    expect: OWNED,
    request: async (c) => ({ params: { storeId: await c.fresh.kvStore() } }),
  },
  'GET /v2/key-value-stores/:storeId/keys': { expect: OWNED },
  'GET /v2/key-value-stores/:storeId/records/:key': { expect: OWNED },
  'PUT /v2/key-value-stores/:storeId/records/:key': {
    expect: OWNED,
    request: (c) => ({ params: { key: `perm-${c.unique()}` }, payload: { permission: 'test' } }),
  },
  'DELETE /v2/key-value-stores/:storeId/records/:key': {
    expect: OWNED,
    request: async (c) => ({ params: { key: await c.fresh.kvRecord() } }),
  },

  // ---- request queues
  'GET /v2/request-queues': { expect: ACCOUNT },
  'POST /v2/request-queues': {
    expect: ACCOUNT,
    request: (c) => ({ query: { name: `perm-rq-${c.unique()}` } }),
  },
  'GET /v2/request-queues/:queueId': { expect: OWNED },
  'DELETE /v2/request-queues/:queueId': {
    expect: OWNED,
    request: async (c) => ({ params: { queueId: (await c.fresh.queueWithRequest()).queueId } }),
  },
  'GET /v2/request-queues/:queueId/head': { expect: OWNED },
  // Locks the head, so it gets its own queue and leaves the seeded request unlocked.
  'POST /v2/request-queues/:queueId/head/lock': {
    expect: OWNED,
    request: async (c) => ({
      params: { queueId: (await c.fresh.queueWithRequest()).queueId },
      query: { lockSecs: '60' },
    }),
  },
  'POST /v2/request-queues/:queueId/requests': {
    expect: OWNED,
    request: (c) => {
      const url = `https://example.com/perm/${c.unique()}`;
      return { payload: { url, uniqueKey: url } };
    },
  },
  'POST /v2/request-queues/:queueId/requests/batch': {
    expect: OWNED,
    request: (c) => {
      const url = `https://example.com/perm/${c.unique()}`;
      return { payload: [{ url, uniqueKey: url }] };
    },
  },
  'GET /v2/request-queues/:queueId/requests/:requestId': { expect: OWNED },
  'PUT /v2/request-queues/:queueId/requests/:requestId': {
    expect: OWNED,
    request: () => ({ payload: { userData: { permission: 'test' } } }),
  },
  'PUT /v2/request-queues/:queueId/requests/:requestId/lock': {
    expect: OWNED,
    request: async (c) => ({
      params: await c.fresh.queueWithRequest(),
      query: { lockSecs: '60', clientKey: 'perm' },
    }),
  },
  'DELETE /v2/request-queues/:queueId/requests/:requestId/lock': {
    expect: OWNED,
    request: async (c) => ({
      params: await c.fresh.queueWithRequest(),
      query: { clientKey: 'perm' },
    }),
  },

  // ---- users (GET is optional auth: anonymous callers get a placeholder)
  'GET /v2/users/me': { expect: PUBLIC },
  'GET /v2/users/me/limits': { expect: PUBLIC },
  'PUT /v2/users/me': {
    expect: ACCOUNT_NO_RUN_TOKEN,
    request: () => ({ payload: { proxyPassword: null } }),
  },

  // ---- webhooks
  // A webhook for the owner's run: run tokens may add one for their own
  // run only (Actor.addWebhook); other users and admin don't see the run.
  'POST /v2/webhooks': {
    expect: OWNED,
    request: (c) => ({
      payload: {
        eventTypes: ['ACTOR.RUN.SUCCEEDED'],
        requestUrl: 'https://example.com/hook',
        condition: { actorRunId: c.ids.runId },
      },
    }),
  },
  'GET /v2/webhooks': { expect: ACCOUNT_NO_RUN_TOKEN },
  'GET /v2/webhooks/:webhookId': { expect: OWNED_NO_RUN_TOKEN },
  'PUT /v2/webhooks/:webhookId': {
    expect: OWNED_NO_RUN_TOKEN,
    request: () => ({ payload: { description: 'permission test' } }),
  },
  'DELETE /v2/webhooks/:webhookId': {
    expect: OWNED_NO_RUN_TOKEN,
    request: async (c) => ({ params: { webhookId: await c.fresh.webhook() } }),
  },
  'GET /v2/webhooks/:webhookId/deliveries': { expect: OWNED_NO_RUN_TOKEN },
  // The seeded webhook points at a loopback URL that safe-http refuses, so
  // the owner's test delivery fails (502) without leaving the machine.
  'POST /v2/webhooks/:webhookId/test': {
    expect: OWNED_NO_RUN_TOKEN,
    okStatus: [200, 502],
    request: () => ({ payload: {} }),
  },

  // ---- schedules (creating one needs an actor the caller owns)
  'POST /v2/schedules': {
    expect: OWNED_NO_RUN_TOKEN,
    request: (c) => ({
      payload: {
        actorId: c.ids.actorId,
        name: `perm-schedule-${c.unique()}`,
        cronExpression: '0 0 * * *',
      },
    }),
  },
  'GET /v2/schedules': { expect: ACCOUNT_NO_RUN_TOKEN },
  'GET /v2/schedules/:scheduleId': { expect: OWNED_NO_RUN_TOKEN },
  'PUT /v2/schedules/:scheduleId': {
    expect: OWNED_NO_RUN_TOKEN,
    request: () => ({ payload: { isEnabled: false } }),
  },
  'DELETE /v2/schedules/:scheduleId': {
    expect: OWNED_NO_RUN_TOKEN,
    request: async (c) => ({ params: { scheduleId: await c.fresh.schedule() } }),
  },

  // ---- operator endpoints
  'GET /v2/scaler/status': { expect: ADMIN },
  // Any signed-in user: no secrets in the payload (see routes/system.ts).
  'GET /v2/system/info': { expect: ACCOUNT_NO_RUN_TOKEN },
  'GET /v2/system/retention/status': { expect: ADMIN },

  // ---- store (the caller's own actors)
  'GET /v2/store': { expect: ACCOUNT_NO_RUN_TOKEN },
};
