/**
 * Response shapes: the `data` of what Crawlee Cloud's API v2 returns, per
 * resource. Types only, plus the keys apify-client 3 requires of each (it
 * validates responses against Apify's OpenAPI spec and throws on a missing
 * required key), so no zod and nothing at runtime beyond those lists.
 *
 * Every timestamp is an ISO 8601 string on the wire. A server that builds
 * responses from `Date` objects (which `JSON.stringify` turns into that
 * string) passes its date type as `D`, e.g. `Run<Date>`.
 *
 * The shapes are Apify's plus Crawlee Cloud's own fields (the dashboard's),
 * which are marked as extensions. A key that is sometimes left out is
 * optional (`?`); a key that is always there but can be null says `| null`.
 */
import type { RunStatus } from './constants.js';
import type { ListPage } from './pagination.js';

/** An ISO 8601 timestamp, as it is on the wire. */
export type IsoDate = string;

/** Every response body that is not an error: `{ data }`. */
export interface DataEnvelope<T> {
  data: T;
}

// ── Actors ────────────────────────────────────────────────────────────────

export interface ActorVersionEnvVar {
  name: string;
  value: string;
}

export interface ActorVersion<D = IsoDate> {
  id: string;
  actorId: string;
  versionNumber: string;
  sourceType: string;
  sourceUrl: string | null;
  dockerfile: string | null;
  buildTag: string | null;
  /** Apify's list shape; stored as a name → value map. */
  envVars: ActorVersionEnvVar[] | null;
  isDeprecated: boolean;
  createdAt: D;
}

/** The fields an actor has both alone and in a list. */
export interface ActorBase<D = IsoDate> {
  id: string;
  name: string;
  /** The owner's username (actors are addressed as `username/name`). */
  username: string | null;
  userId: string | null;
  description: string | null;
  /** `{}` when the actor has no defaults. */
  defaultRunOptions: Record<string, unknown>;
  /** Extension: retries of a failed run. */
  maxRetries: number;
  /** Extension. */
  retryDelaySecs: number;
  /** Extension: whether the actor has its own proxy password. */
  hasProxyOverride: boolean;
  isPublic: boolean;
  createdAt: D;
  modifiedAt: D;
}

/** GET/POST/PUT /v2/acts/:actorId. */
export interface Actor<D = IsoDate> extends ActorBase<D> {
  title: string | null;
  versions: ActorVersion<D>[];
  stats: {
    totalBuilds: number;
    totalRuns: number;
    /** Left out for an actor that never ran. */
    lastRunStartedAt?: D;
  };
}

/** An item of GET /v2/acts. */
export interface ActorListItem<D = IsoDate> extends ActorBase<D> {
  /** Left out when the actor has none. */
  title?: string;
  stats: { lastRunStartedAt?: D };
}

// ── Builds ────────────────────────────────────────────────────────────────

export interface Build<D = IsoDate> {
  id: string;
  /** Extension (Apify's is `actId`, also present). */
  actorId: string;
  /** Extension: the actor version built; null once the version is deleted. */
  versionId: string | null;
  /** Extension. */
  versionNumber: string | null;
  /** Extension. */
  buildTag: string | null;
  status: RunStatus;
  startedAt: D;
  finishedAt: D | null;
  /** Extension. */
  imageName: string | null;
  imageDigest: string | null;
  /** Extension. */
  imageSizeBytes: number | null;
  /** Extension. */
  logCount: number;
  /** Extension. */
  gitBranch: string | null;
  /** Extension. */
  gitCommit: string | null;
  /** Extension. */
  createdAt: D;
  actId: string;
  userId: string | null;
  /** `<major>.<minor>.<n>`; builds of an actor with no version are `0.0.<n>`. */
  buildNumber: string | null;
  meta: { origin: string };
  stats: Record<string, unknown>;
  options: Record<string, unknown>;
  /** Only on the single-build endpoints, not in lists. */
  actorDefinition?: object | null;
}

// ── Runs ──────────────────────────────────────────────────────────────────

export interface RunOptions {
  build: string;
  timeoutSecs: number;
  memoryMbytes: number;
  diskMbytes: number;
}

export interface Run<D = IsoDate> {
  id: string;
  actId: string | null;
  userId: string | null;
  status: RunStatus;
  statusMessage: string | null;
  /** The creation time while a run is READY, as on Apify. */
  startedAt: D;
  /** Extension: when a runner started the run; null until then. */
  executionStartedAt: D | null;
  finishedAt: D | null;
  meta: { origin: string };
  defaultDatasetId: string | null;
  /** Extension: the default dataset's live item count. */
  defaultDatasetItemCount: number | null;
  defaultKeyValueStoreId: string | null;
  defaultRequestQueueId: string | null;
  options: RunOptions;
  /** Only when known. */
  containerUrl?: string;
  /** `''` for a run of an actor that was never built. */
  buildId: string;
  /** Only when it has Apify's `<major>.<minor>.<n>` form. */
  buildNumber?: string;
  exitCode: number | null;
  usageTotalUsd: number;
  consoleUrl: string;
  /** The ingested crawler statistics, with the live `datasetItemCount`. */
  stats: Record<string, unknown> & { datasetItemCount: number };
  /** Extension. */
  retryCount: number;
  /** Extension: the run this one retries or resurrects. */
  originRunId: string | null;
  /** Extension. */
  createdAt: D;
  /** Extension. */
  modifiedAt: D;
}

// ── Datasets ──────────────────────────────────────────────────────────────

export interface Dataset<D = IsoDate> {
  id: string;
  name: string | null;
  /** The owner; the column is nullable, so a row without one reads null. */
  userId: string | null;
  createdAt: D;
  modifiedAt: D;
  accessedAt: D;
  itemCount: number;
  cleanItemCount: number;
  consoleUrl: string;
  stats: {
    readCount: number;
    writeCount: number;
    deleteCount: number;
    storageBytes: number;
  };
}

// ── Key-value stores ──────────────────────────────────────────────────────

export interface KeyValueStore<D = IsoDate> {
  id: string;
  name: string | null;
  /** The owner; the column is nullable, so a row without one reads null. */
  userId: string | null;
  createdAt: D;
  modifiedAt: D;
  accessedAt: D;
  consoleUrl: string;
}

export interface KeyValueStoreKey {
  key: string;
  size: number;
  /** The record's API URL; it needs a token (not signed). */
  recordPublicUrl: string;
}

/** GET /v2/key-value-stores/:storeId/keys (keyset, not offset, paginated). */
export interface KeyValueStoreKeys {
  count: number;
  limit: number;
  exclusiveStartKey: string | null;
  isTruncated: boolean;
  /** null on the last page. */
  nextExclusiveStartKey: string | null;
  items: KeyValueStoreKey[];
}

// ── Request queues ────────────────────────────────────────────────────────

export interface RequestQueue<D = IsoDate> {
  id: string;
  name: string | null;
  /** The owner; the column is nullable, so a row without one reads null. */
  userId: string | null;
  createdAt: D;
  modifiedAt: D;
  accessedAt: D;
  totalRequestCount: number;
  handledRequestCount: number;
  pendingRequestCount: number;
  hadMultipleClients: boolean;
  consoleUrl: string;
}

/** A request in a queue. Optional fields are left out, not null, when unset. */
export interface QueueRequest<D = IsoDate> {
  id: string;
  uniqueKey: string;
  url: string;
  method: string;
  retryCount: number;
  noRetry: boolean;
  payload?: string;
  errorMessages?: string[];
  headers?: Record<string, string>;
  userData?: Record<string, unknown>;
  handledAt?: D;
}

/** GET /v2/request-queues/:queueId/head. */
export interface RequestQueueHead<D = IsoDate> {
  limit: number;
  queueModifiedAt: D;
  hadMultipleClients: boolean;
  items: QueueRequest<D>[];
}

export interface LockedQueueRequest<D = IsoDate> extends QueueRequest<D> {
  lockExpiresAt: D;
}

/** POST /v2/request-queues/:queueId/head/lock. */
export interface LockedRequestQueueHead<D = IsoDate> {
  limit: number;
  lockSecs: number;
  clientKey: string | null;
  queueModifiedAt: D;
  queueHasLockedRequests: boolean;
  hadMultipleClients: boolean;
  items: LockedQueueRequest<D>[];
}

/** POST .../requests and PUT .../requests/:requestId. */
export interface RequestRegistration {
  requestId: string;
  wasAlreadyPresent: boolean;
  wasAlreadyHandled: boolean;
}

export interface AddedRequest extends RequestRegistration {
  uniqueKey: string;
}

export interface UnprocessedRequest {
  url: string;
  uniqueKey: string;
}

/** POST .../requests/batch. */
export interface BatchAddResult {
  processedRequests: AddedRequest[];
  unprocessedRequests: UnprocessedRequest[];
}

/** PUT .../requests/:requestId/lock. */
export interface RequestLock<D = IsoDate> {
  lockExpiresAt: D;
}

// ── Webhooks ──────────────────────────────────────────────────────────────

/** Where a webhook applies; `{}` for every run of the user (extension). */
export interface WebhookCondition {
  actorId?: string;
  actorRunId?: string;
}

export interface Webhook<D = IsoDate> {
  id: string;
  userId: string;
  eventTypes: string[];
  requestUrl: string;
  payloadTemplate: string | null;
  /** Extension: the scope as stored (see `condition`). */
  actorId: string | null;
  /** Extension. */
  runId: string | null;
  condition: WebhookCondition;
  isAdHoc: boolean;
  ignoreSslErrors: boolean;
  doNotRetry: boolean;
  /** Extension: the headers as an object. */
  headers: Record<string, string> | null;
  headersTemplate: string | null;
  description: string | null;
  /** Extension. */
  isEnabled: boolean;
  createdAt: D;
  modifiedAt: D;
}

/**
 * A webhook delivery (dispatch): GET /v2/webhooks/:webhookId/deliveries and
 * POST /v2/webhooks/:webhookId/test. Crawlee Cloud's own shape; Apify's
 * webhook-dispatch endpoints are not served.
 */
export interface WebhookDelivery<D = IsoDate> {
  id: string;
  webhookId: string;
  runId: string | null;
  eventType: string;
  status: string;
  attemptCount: number;
  maxAttempts: number;
  nextRetryAt: D | null;
  /** The exact body sent on the latest attempt; null before one was rendered. */
  requestBody: string | null;
  responseStatus: number | null;
  responseBody: string | null;
  createdAt: D;
  finishedAt: D | null;
}

// ── Schedules ─────────────────────────────────────────────────────────────

export interface ScheduleAction {
  /** The schedule's own ID: a schedule has exactly one action. */
  id: string;
  type: 'RUN_ACTOR';
  actorId: string;
  runInput: { body: string; contentType: string } | null;
}

export interface Schedule<D = IsoDate> {
  id: string;
  userId: string | null;
  /** Extension: the one actor the schedule runs. */
  actorId: string;
  name: string;
  cronExpression: string;
  timezone: string;
  isEnabled: boolean;
  isExclusive: boolean;
  actions: ScheduleAction[];
  /** Extension: the run input as stored. */
  input: unknown;
  lastRunAt: D | null;
  nextRunAt: D | null;
  createdAt: D;
  modifiedAt: D;
}

// ── Users ─────────────────────────────────────────────────────────────────

/** GET /v2/users/me. */
export interface UserMe {
  id: string;
  username: string;
  /** Left out for run tokens and anonymous callers. */
  email?: string;
  profile: Record<string, unknown>;
  isPaidUser: boolean;
  plan: { id: string; availableProxyGroups: Record<string, number> };
  /** Only when the user has a proxy password. */
  proxy?: { password: string; groups: unknown[] };
}

// ── Store ─────────────────────────────────────────────────────────────────

/** An item of GET /v2/store. */
export interface StoreActor<D = IsoDate> {
  id: string;
  name: string;
  username: string;
  title: string;
  description: string | null;
  pictureUrl: string | null;
  userPictureUrl: string | null;
  categories: string[];
  stats: {
    totalRuns: number;
    totalUsers: number;
    actorReviewCount: number;
    actorReviewRating: number;
    lastRunStartedAt: D | null;
  };
  currentPricingInfo: { pricingModel: string };
  url: string | null;
  /** Only when requested and the default build has one. */
  inputSchema?: Record<string, unknown>;
}

// ── Lists ─────────────────────────────────────────────────────────────────

export type ActorList<D = IsoDate> = ListPage<ActorListItem<D>>;
export type BuildList<D = IsoDate> = ListPage<Build<D>>;
export type RunList<D = IsoDate> = ListPage<Run<D>>;
export type DatasetList<D = IsoDate> = ListPage<Dataset<D>>;
export type KeyValueStoreList<D = IsoDate> = ListPage<KeyValueStore<D>>;
export type RequestQueueList<D = IsoDate> = ListPage<RequestQueue<D>>;
export type WebhookList<D = IsoDate> = ListPage<Webhook<D>>;
export type WebhookDeliveryList<D = IsoDate> = ListPage<WebhookDelivery<D>>;
export type ScheduleList<D = IsoDate> = ListPage<Schedule<D>>;
export type StoreActorList<D = IsoDate> = ListPage<StoreActor<D>>;

// ── Keys apify-client 3 requires ──────────────────────────────────────────

/**
 * The keys apify-client 3.0's generated schemas require of each object
 * (Apify's OpenAPI spec). A response without one fails in the client with
 * `ResponseValidationError`. Each list is checked against the type above, so
 * a required key can't be missing from it. `WebhookDelivery` has no entry:
 * it is not an Apify shape.
 */
export const APIFY_REQUIRED_KEYS = {
  actor: [
    'id',
    'userId',
    'name',
    'username',
    'isPublic',
    'createdAt',
    'modifiedAt',
    'stats',
    'versions',
    'defaultRunOptions',
  ],
  actorListItem: ['id', 'createdAt', 'modifiedAt', 'name', 'username'],
  actorVersion: ['versionNumber', 'sourceType'],
  build: ['id', 'actId', 'userId', 'startedAt', 'status', 'meta', 'buildNumber'],
  run: [
    'id',
    'actId',
    'userId',
    'startedAt',
    'status',
    'meta',
    'stats',
    'options',
    'buildId',
    'defaultKeyValueStoreId',
    'defaultDatasetId',
    'defaultRequestQueueId',
  ],
  runListItem: [
    'id',
    'actId',
    'status',
    'startedAt',
    'buildId',
    'meta',
    'usageTotalUsd',
    'defaultKeyValueStoreId',
    'defaultDatasetId',
    'defaultRequestQueueId',
  ],
  dataset: [
    'id',
    'userId',
    'createdAt',
    'modifiedAt',
    'accessedAt',
    'itemCount',
    'cleanItemCount',
    'consoleUrl',
  ],
  keyValueStore: ['id', 'createdAt', 'modifiedAt', 'accessedAt'],
  keyValueStoreKey: ['key', 'size', 'recordPublicUrl'],
  keyValueStoreKeys: ['items', 'count', 'limit', 'isTruncated'],
  requestQueue: [
    'id',
    'userId',
    'createdAt',
    'modifiedAt',
    'accessedAt',
    'totalRequestCount',
    'handledRequestCount',
    'pendingRequestCount',
    'hadMultipleClients',
    'consoleUrl',
  ],
  queueRequest: ['id', 'uniqueKey', 'url'],
  requestQueueHead: ['limit', 'queueModifiedAt', 'hadMultipleClients', 'items'],
  lockedRequestQueueHead: ['limit', 'queueModifiedAt', 'hadMultipleClients', 'lockSecs', 'items'],
  lockedQueueRequest: ['id', 'uniqueKey', 'url', 'lockExpiresAt'],
  requestRegistration: ['requestId', 'wasAlreadyPresent', 'wasAlreadyHandled'],
  batchAddResult: ['processedRequests', 'unprocessedRequests'],
  requestLock: ['lockExpiresAt'],
  webhook: [
    'id',
    'createdAt',
    'modifiedAt',
    'userId',
    'eventTypes',
    'condition',
    'ignoreSslErrors',
    'doNotRetry',
  ],
  schedule: [
    'id',
    'userId',
    'name',
    'cronExpression',
    'timezone',
    'isEnabled',
    'isExclusive',
    'createdAt',
    'modifiedAt',
    'actions',
  ],
  userMe: ['username'],
  storeActor: ['id', 'title', 'name', 'username', 'stats'],
  listPage: ['total', 'offset', 'limit', 'desc', 'count', 'items'],
} as const satisfies {
  actor: readonly (keyof Actor)[];
  actorListItem: readonly (keyof ActorListItem)[];
  actorVersion: readonly (keyof ActorVersion)[];
  build: readonly (keyof Build)[];
  run: readonly (keyof Run)[];
  runListItem: readonly (keyof Run)[];
  dataset: readonly (keyof Dataset)[];
  keyValueStore: readonly (keyof KeyValueStore)[];
  keyValueStoreKey: readonly (keyof KeyValueStoreKey)[];
  keyValueStoreKeys: readonly (keyof KeyValueStoreKeys)[];
  requestQueue: readonly (keyof RequestQueue)[];
  queueRequest: readonly (keyof QueueRequest)[];
  requestQueueHead: readonly (keyof RequestQueueHead)[];
  lockedRequestQueueHead: readonly (keyof LockedRequestQueueHead)[];
  lockedQueueRequest: readonly (keyof LockedQueueRequest)[];
  requestRegistration: readonly (keyof RequestRegistration)[];
  batchAddResult: readonly (keyof BatchAddResult)[];
  requestLock: readonly (keyof RequestLock)[];
  webhook: readonly (keyof Webhook)[];
  schedule: readonly (keyof Schedule)[];
  userMe: readonly (keyof UserMe)[];
  storeActor: readonly (keyof StoreActor)[];
  listPage: readonly (keyof ListPage<unknown>)[];
};

export type ApifyShape = keyof typeof APIFY_REQUIRED_KEYS;

/**
 * The keys of `shape` that apify-client 3 requires and `value` lacks (absent
 * or `undefined`; `null` counts as present). Empty when it conforms; a
 * non-object lacks them all.
 */
export function missingApifyKeys(shape: ApifyShape, value: unknown): string[] {
  const keys: readonly string[] = APIFY_REQUIRED_KEYS[shape];
  if (typeof value !== 'object' || value === null) return [...keys];
  const record = value as Record<string, unknown>;
  return keys.filter((k) => record[k] === undefined);
}
