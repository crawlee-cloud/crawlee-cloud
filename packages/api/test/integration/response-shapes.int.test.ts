/**
 * Every response shape against the keys apify-client 3 requires (#181).
 *
 * The serializers are typechecked against the contract's response types;
 * this checks what actually goes over the wire, from Postgres, S3 and Redis,
 * has each key `APIFY_REQUIRED_KEYS` lists, and that every offset-paginated
 * list answers with the shared envelope.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { missingApifyKeys, type ApifyShape } from '@crawlee-cloud/contract';
import { nanoid } from 'nanoid';
import { createTestApp, runMigrations, createTestUser, ensureS3Bucket } from './setup.js';

type Json = Record<string, unknown>;

const ENVELOPE_KEYS = ['total', 'count', 'offset', 'limit', 'desc', 'items'];
// Unique per run: the suites share one database, and image repositories
// belong to the first user who pushed them.
const tag = nanoid(8)
  .toLowerCase()
  .replace(/[^a-z0-9]/g, 'x');

describe('response shapes (integration)', () => {
  let app: FastifyInstance;
  let token: string;
  let actorId: string;

  async function call(method: string, url: string, body?: unknown, status?: number) {
    const res = await app.inject({
      method: method as 'GET',
      url: `/v2${url}`,
      headers: { authorization: `Bearer ${token}` },
      ...(body !== undefined ? { payload: body as Json } : {}),
    });
    if (status !== undefined) expect(res.statusCode, `${method} ${url}`).toBe(status);
    else expect(res.statusCode, `${method} ${url}: ${res.body}`).toBeLessThan(300);
    return res.json<{ data: unknown }>().data;
  }

  function conforms(shape: ApifyShape, value: unknown) {
    expect(missingApifyKeys(shape, value), shape).toEqual([]);
  }

  /** The shared list envelope, each item conforming to `shape`. */
  function conformingPage(shape: ApifyShape, page: unknown, minItems = 1) {
    expect(Object.keys(page as Json)).toEqual(ENVELOPE_KEYS);
    conforms('listPage', page);
    const { items, count } = page as { items: unknown[]; count: number };
    expect(count).toBe(items.length);
    expect(items.length).toBeGreaterThanOrEqual(minItems);
    for (const item of items) conforms(shape, item);
  }

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
    ({ token } = await createTestUser(`shapes-181-${tag}@test.local`, 'pw-shapes-181'));

    const actor = (await call('POST', '/acts', { name: 'shapes-181' }, 201)) as Json;
    actorId = actor.id as string;
    // A push: records a version and a build.
    await call('PUT', `/acts/${actorId}`, {
      defaultRunOptions: { image: `registry.local/shapes-181-${tag}:latest` },
      version: '0.1',
      actorDefinition: { actorSpecification: 1, name: 'shapes-181', version: '0.1' },
    });
  });

  afterAll(async () => {
    await app.close();
  });

  it('actors', async () => {
    const actor = await call('GET', `/acts/${actorId}`);
    conforms('actor', actor);
    for (const v of (actor as { versions: unknown[] }).versions) conforms('actorVersion', v);
    conformingPage('actorListItem', await call('GET', '/acts'));
  });

  it('builds', async () => {
    const page = (await call('GET', `/acts/${actorId}/builds`)) as { items: Json[] };
    conformingPage('build', page);
    conforms('build', await call('GET', `/actor-builds/${page.items[0].id as string}`));
  });

  it('runs', async () => {
    const run = (await call('POST', `/acts/${actorId}/runs`, {}, 201)) as Json;
    conforms('run', run);
    conforms('run', await call('GET', `/actor-runs/${run.id as string}`));
    conformingPage('runListItem', await call('GET', '/actor-runs'));
    conformingPage('runListItem', await call('GET', `/acts/${actorId}/runs`));
    // Logs use the envelope too (no Apify item shape: lines are ours).
    const logs = (await call('GET', `/actor-runs/${run.id as string}/logs`)) as Json;
    expect(Object.keys(logs)).toEqual(ENVELOPE_KEYS);
    expect(logs.desc).toBe(false);
  });

  it('datasets', async () => {
    const ds = (await call('POST', `/datasets?name=shapes-181-ds-${tag}`, undefined, 201)) as Json;
    conforms('dataset', ds);
    conforms('dataset', await call('GET', `/datasets/${ds.id as string}`));
    conformingPage('dataset', await call('GET', '/datasets'));
  });

  it('key-value stores and keys', async () => {
    const kv = (await call(
      'POST',
      `/key-value-stores?name=shapes-181-kv-${tag}`,
      undefined,
      201
    )) as Json;
    conforms('keyValueStore', kv);
    conformingPage('keyValueStore', await call('GET', '/key-value-stores'));
    await app.inject({
      method: 'PUT',
      url: `/v2/key-value-stores/${kv.id as string}/records/OUTPUT`,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      payload: { ok: true },
    });
    const keys = (await call('GET', `/key-value-stores/${kv.id as string}/keys`)) as {
      items: unknown[];
    };
    conforms('keyValueStoreKeys', keys);
    expect(keys.items).toHaveLength(1);
    for (const k of keys.items) conforms('keyValueStoreKey', k);
  });

  it('request queues, requests, head and locks', async () => {
    const rq = (await call(
      'POST',
      `/request-queues?name=shapes-181-rq-${tag}`,
      undefined,
      201
    )) as Json;
    const q = `/request-queues/${rq.id as string}`;
    conforms('requestQueue', rq);
    conformingPage('requestQueue', await call('GET', '/request-queues'));

    const added = (await call('POST', `${q}/requests`, { url: 'https://example.com/a' })) as Json;
    conforms('requestRegistration', added);
    const batch = (await call('POST', `${q}/requests/batch`, [
      { url: 'https://example.com/b' },
    ])) as { processedRequests: unknown[] };
    conforms('batchAddResult', batch);
    expect(batch.processedRequests).toHaveLength(1);
    conforms('queueRequest', await call('GET', `${q}/requests/${added.requestId as string}`));

    const head = (await call('GET', `${q}/head`)) as { items: unknown[] };
    conforms('requestQueueHead', head);
    for (const r of head.items) conforms('queueRequest', r);

    const locked = (await call('POST', `${q}/head/lock?lockSecs=60&limit=1`)) as {
      items: Json[];
    };
    conforms('lockedRequestQueueHead', locked);
    expect(locked.items).toHaveLength(1);
    for (const r of locked.items) conforms('lockedQueueRequest', r);

    const prolonged = await call(
      'PUT',
      `${q}/requests/${locked.items[0].id as string}/lock?lockSecs=60`
    );
    conforms('requestLock', prolonged);

    // The request the lock above didn't take.
    const unlocked = (batch.processedRequests[0] as Json).requestId as string;
    const updated = await call('PUT', `${q}/requests/${unlocked}`, {
      id: unlocked,
      uniqueKey: 'https://example.com/b',
      url: 'https://example.com/b',
      handledAt: new Date().toISOString(),
    });
    conforms('requestRegistration', updated);
  });

  it('webhooks and deliveries', async () => {
    const webhook = (await call(
      'POST',
      '/webhooks',
      {
        eventTypes: ['ACTOR.RUN.SUCCEEDED'],
        requestUrl: 'https://example.com/hook',
        condition: { actorId },
      },
      201
    )) as Json;
    conforms('webhook', webhook);
    conforms('webhook', await call('GET', `/webhooks/${webhook.id as string}`));
    conformingPage('webhook', await call('GET', '/webhooks'));
    // No delivery yet: the envelope alone (deliveries are not an Apify shape).
    const deliveries = (await call('GET', `/webhooks/${webhook.id as string}/deliveries`)) as Json;
    expect(Object.keys(deliveries)).toEqual(ENVELOPE_KEYS);
    expect(deliveries.desc).toBe(true);
  });

  it('schedules', async () => {
    const schedule = (await call(
      'POST',
      '/schedules',
      { actorId, name: 'shapes-181', cronExpression: '0 0 * * *' },
      201
    )) as Json;
    conforms('schedule', schedule);
    conformingPage('schedule', await call('GET', '/schedules'));
  });

  it('users/me and the store', async () => {
    conforms('userMe', await call('GET', '/users/me'));
    conformingPage('storeActor', await call('GET', '/store'));
  });
});
