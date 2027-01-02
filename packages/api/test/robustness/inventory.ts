/**
 * Route inventory for the input robustness suite (#217, item 3).
 *
 * The suite reads the real app's routes (see route-probe.mjs) and covers each
 * one automatically: every route gets the query cases, and every route that
 * takes a body (POST, PUT, PATCH) also gets the body cases. What can't be
 * automatic lives here, and a route missing from these tables fails the
 * inventory check (`test/robustness-inventory.test.ts`, part of `npm test`):
 *
 * - BODY_SEEDS: a valid body for each body route. Field-level cases replace
 *   one field at a time, so they need to know the fields.
 * - PATH_PARAMS: the fixture each path parameter is filled with, so requests
 *   reach the handler's validation instead of a 404.
 * - EXCLUDED: routes that get no cases, each with the reason.
 */

export interface RouteEntry {
  method: string;
  url: string;
}

/**
 * The /v2/actors routes are the /v2/acts handlers registered a second time
 * (apify-client >= 2.23.4 uses /v2/actors), so both share one seed entry. Both
 * are still sent every case.
 */
export function seedKey(route: RouteEntry): string {
  return `${route.method} ${route.url.replace(/^\/v2\/actors(?=\/|$)/, '/v2/acts')}`;
}

export function routeId(route: RouteEntry): string {
  return `${route.method} ${route.url}`;
}

export const BODY_METHODS = new Set(['POST', 'PUT', 'PATCH']);

/**
 * `$name` strings are replaced with the fixture of that name (see
 * FIXTURE_NAMES), and `$tag` inside a string with a tag unique to the run:
 * storage names are unique across users (see the PR findings), so a fixed
 * name would collide with one left by an earlier run on the same database. `null` marks a body route whose handler reads no body: it
 * still gets every body-level case, but no field-level ones.
 */
export const BODY_SEEDS: Record<string, unknown> = {
  'POST /v2/auth/login': { email: 'nobody@example.com', password: 'not-the-password' },
  'POST /v2/auth/api-keys': { name: 'robustness' },

  'POST /v2/acts': {
    name: 'robustness-$tag-created',
    title: 'Robustness',
    description: 'Created by the robustness suite',
    defaultRunOptions: { timeoutSecs: 60, memoryMbytes: 256, envVars: { A: 'b' } },
    maxRetries: 0,
    retryDelaySecs: 1,
    version: '0.1',
  },
  'PUT /v2/acts/:actorId': {
    title: 'Robustness',
    description: 'Updated by the robustness suite',
    defaultRunOptions: { timeoutSecs: 60, memoryMbytes: 256, envVars: { A: 'b' } },
    maxRetries: 0,
  },
  // The body of a run start is the Actor input, which can be any JSON.
  'POST /v2/acts/:actorId/runs': { url: 'https://example.com', maxItems: 1 },
  'POST /v2/acts/:actorId/run-sync': { url: 'https://example.com', maxItems: 1 },
  'POST /v2/acts/:actorId/versions': {
    versionNumber: '9.9',
    sourceType: 'SOURCE_FILES',
    buildTag: 'latest',
    envVars: [{ name: 'A', value: 'b' }],
  },
  'POST /v2/acts/:actorId/builds': { versionId: '$versionId', gitBranch: 'main', gitCommit: 'abc' },
  'POST /v2/acts/:actorId/builds/:buildId/abort': null,

  'PUT /v2/actor-runs/:runId': { status: 'RUNNING', statusMessage: 'robustness' },
  'POST /v2/actor-runs/:runId/abort': null,
  'POST /v2/actor-runs/:runId/rerun': null,
  'POST /v2/actor-runs/:runId/resurrect': null,
  'POST /v2/actor-runs/:runId/ingest-crawler-stats': null,
  'POST /v2/actor-runs/:runId/logs': {
    message: 'robustness',
    level: 'INFO',
    timestamp: '2026-01-01T00:00:00.000Z',
  },

  'POST /v2/datasets': { name: 'robustness-$tag-dataset' },
  // Dataset items can be any JSON.
  'POST /v2/datasets/:datasetId/items': [{ url: 'https://example.com', n: 1 }],

  'POST /v2/key-value-stores': { name: 'robustness-$tag-store' },
  // A record value can be anything.
  'PUT /v2/key-value-stores/:storeId/records/:key': { a: 1 },

  'POST /v2/request-queues': { name: 'robustness-$tag-queue' },
  'POST /v2/request-queues/:queueId/requests': {
    url: 'https://example.com/a',
    uniqueKey: 'a',
    method: 'GET',
    payload: 'x',
    headers: { a: 'b' },
    userData: { a: 1 },
    noRetry: false,
  },
  'POST /v2/request-queues/:queueId/requests/batch': [
    { url: 'https://example.com/b', uniqueKey: 'b', method: 'GET', headers: { a: 'b' } },
  ],
  'PUT /v2/request-queues/:queueId/requests/:requestId': {
    handledAt: null,
    retryCount: 0,
    errorMessages: ['e'],
    userData: { a: 1 },
  },
  'POST /v2/request-queues/:queueId/head/lock': null,
  'PUT /v2/request-queues/:queueId/requests/:requestId/lock': null,

  // An unresolvable host keeps the test dispatch from waiting on the network.
  'POST /v2/webhooks': {
    eventTypes: ['ACTOR.RUN.FAILED'],
    requestUrl: 'https://robustness.invalid/hook',
    payloadTemplate: '{"a":1}',
    condition: { actorId: '$actorId' },
    headers: { a: 'b' },
    description: 'robustness',
    isEnabled: false,
  },
  'PUT /v2/webhooks/:webhookId': {
    eventTypes: ['ACTOR.RUN.FAILED'],
    requestUrl: 'https://robustness.invalid/hook',
    headers: { a: 'b' },
    description: 'robustness',
    isEnabled: false,
  },
  'POST /v2/webhooks/:webhookId/test': { eventType: 'ACTOR.RUN.FAILED' },

  // Disabled, and a cron that fires once a year, so fuzzed schedules that
  // happen to be valid don't start runs during the suite.
  'POST /v2/schedules': {
    actorId: '$actorId',
    name: 'robustness',
    cronExpression: '0 0 1 1 *',
    timezone: 'UTC',
    isEnabled: false,
    input: { a: 1 },
  },
  'PUT /v2/schedules/:scheduleId': {
    name: 'robustness',
    cronExpression: '0 0 1 1 *',
    timezone: 'UTC',
    isEnabled: false,
  },

  'PUT /v2/users/me': { proxyPassword: 'robustness-proxy-password' },
};

/** Fixtures the suite creates before sending any case. */
export const FIXTURE_NAMES = [
  'actorId',
  'runId',
  'logRunId',
  'buildId',
  'versionId',
  'datasetId',
  'storeId',
  'key',
  'queueId',
  'requestId',
  'webhookId',
  'scheduleId',
  'keyId',
] as const;

export type FixtureName = (typeof FIXTURE_NAMES)[number];

/** Path parameter name -> fixture. A new parameter name must be added here. */
export const PATH_PARAMS: Record<string, FixtureName> = {
  actorId: 'actorId',
  runId: 'runId',
  buildId: 'buildId',
  versionId: 'versionId',
  datasetId: 'datasetId',
  storeId: 'storeId',
  key: 'key',
  queueId: 'queueId',
  requestId: 'requestId',
  webhookId: 'webhookId',
  scheduleId: 'scheduleId',
  keyId: 'keyId',
};

/**
 * Per-route fixture overrides. The log appends go to a run of their own:
 * the field cases append up to ~9 MiB messages, and every later read of the
 * shared run's log would then move hundreds of MiB (see the PR findings),
 * which makes the suite slow without finding anything new.
 */
export const PATH_PARAM_OVERRIDES: Record<string, Partial<Record<string, FixtureName>>> = {
  'POST /v2/actor-runs/:runId/logs': { runId: 'logRunId' },
};

/** Routes that get no cases at all. */
export const EXCLUDED: Record<string, string> = {
  'OPTIONS *': 'CORS preflight handler: reads no body or query, answers every path',
};

/**
 * 5xx statuses a route answers by design, with the reason. Anything else
 * 5xx is a failure.
 */
export const ALLOWED_5XX: Record<string, { status: number; reason: string }> = {
  'POST /v2/webhooks/:webhookId/test': {
    status: 502,
    reason:
      "reports the receiver's failure; the suite's webhook points at an unresolvable host, " +
      'since safe-http refuses the loopback a local receiver would need',
  },
};

/** HEAD routes are Fastify's automatic copies of GET routes: no body, same query handling. */
export function isExcluded(route: RouteEntry): string | undefined {
  if (route.method === 'HEAD') return 'automatic HEAD copy of a GET route';
  return EXCLUDED[routeId(route)];
}

export function pathParams(url: string): string[] {
  return [...url.matchAll(/:([A-Za-z0-9_]+)/g)].map((m) => m[1]!);
}

export interface InventoryProblems {
  /** Body routes with no entry in BODY_SEEDS. */
  missingSeeds: string[];
  /** Path parameters with no fixture in PATH_PARAMS. */
  unknownParams: string[];
  /** Methods the suite has no cases for and that aren't excluded. */
  unsupportedMethods: string[];
  /** Table entries that match no route any more. */
  staleSeeds: string[];
  staleExclusions: string[];
}

export function checkInventory(routes: RouteEntry[]): InventoryProblems {
  const problems: InventoryProblems = {
    missingSeeds: [],
    unknownParams: [],
    unsupportedMethods: [],
    staleSeeds: [],
    staleExclusions: [],
  };
  const seedsUsed = new Set<string>();
  const exclusionsUsed = new Set<string>();
  for (const route of routes) {
    const id = routeId(route);
    if (isExcluded(route)) {
      exclusionsUsed.add(id);
      continue;
    }
    if (!['GET', 'DELETE', ...BODY_METHODS].includes(route.method)) {
      problems.unsupportedMethods.push(id);
      continue;
    }
    for (const param of pathParams(route.url)) {
      if (!(param in PATH_PARAMS)) problems.unknownParams.push(`${id} (:${param})`);
    }
    if (BODY_METHODS.has(route.method)) {
      const key = seedKey(route);
      if (key in BODY_SEEDS) seedsUsed.add(key);
      else problems.missingSeeds.push(id);
    }
  }
  problems.staleSeeds = Object.keys(BODY_SEEDS).filter((k) => !seedsUsed.has(k));
  problems.staleExclusions = Object.keys(EXCLUDED).filter((k) => !exclusionsUsed.has(k));
  return problems;
}
