/**
 * Seeds the last release's API with representative data, through its HTTP
 * API (apify-client where the Apify SDK would be the caller), and with SQL
 * only for what no route can create without a runner or an outside service:
 * a second user, run statuses and webhook deliveries.
 *
 * Returns the ids the replayed requests refer to (requests.json
 * placeholders). Everything is deterministic except generated ids and
 * creation times, which the clone carries to both versions unchanged.
 */

import { ApifyClient } from 'apify-client';
import { sql } from './db.mjs';

export const ADMIN_EMAIL = 'upgrade-admin@example.com';
export const ADMIN_PASSWORD = 'upgrade-admin-password-1234';
// Its username is reserved since #216 ('library'); older rows keep theirs.
const USER2_EMAIL = 'library@example.com';

async function call(base, method, path, { token, body } = {}) {
  const r = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(body === undefined ? {} : { 'content-type': 'application/json' }),
      ...(token ? { authorization: `Bearer ${token}` } : {}),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await r.text();
  if (!r.ok) throw new Error(`${method} ${path} -> ${r.status}: ${text.slice(0, 500)}`);
  return text ? JSON.parse(text) : {};
}

async function apiKeyFor(base, email, password, name) {
  const login = await call(base, 'POST', '/v2/auth/login', { body: { email, password } });
  const key = await call(base, 'POST', '/v2/auth/api-keys', {
    token: login.data.token,
    body: { name },
  });
  return { id: key.data.id, key: key.data.key };
}

const inputSchema = {
  title: 'Upgrade scraper input',
  type: 'object',
  schemaVersion: 1,
  properties: {
    startUrls: { title: 'Start URLs', type: 'array', editor: 'requestListSources' },
    maxItems: { title: 'Max items', type: 'integer', default: 10 },
  },
  required: ['startUrls'],
};

// A small PNG-like binary payload with every byte value, so any text
// decoding on the way would show.
const BINARY = Buffer.from([
  0x89,
  0x50,
  0x4e,
  0x47,
  0x0d,
  0x0a,
  0x1a,
  0x0a,
  ...Array.from({ length: 256 }, (_, i) => i),
]);

export async function seed({ base, databaseUrl, log }) {
  const ids = {};
  const adminKey = (await apiKeyFor(base, ADMIN_EMAIL, ADMIN_PASSWORD, 'upgrade-admin')).key;
  ids.adminKey = adminKey;

  // Second user: no signup route, so copy the admin's password hash.
  ids.user2Id = 'upgUser2xxxxxxxxxxxxx';
  await sql(
    databaseUrl,
    `INSERT INTO users (id, email, username, password_hash, name, role, created_at)
     SELECT $1, $2, 'library', password_hash, 'Second user', 'user', '2026-10-01T00:00:00Z'
       FROM users WHERE email = $3`,
    [ids.user2Id, USER2_EMAIL, ADMIN_EMAIL]
  );
  ids.user2Key = (await apiKeyFor(base, USER2_EMAIL, ADMIN_PASSWORD, 'upgrade-user2')).key;
  // A revoked key, to show inactive keys survive too.
  const revoked = await apiKeyFor(base, ADMIN_EMAIL, ADMIN_PASSWORD, 'upgrade-revoked');
  await call(base, 'DELETE', `/v2/auth/api-keys/${revoked.id}`, { token: adminKey });

  const admin = new ApifyClient({ baseUrl: base, token: adminKey, maxRetries: 0 });
  const user2 = new ApifyClient({ baseUrl: base, token: ids.user2Key, maxRetries: 0 });

  // Actors: one pushed twice (two versions, two SUCCEEDED builds, input
  // schema), one bare actor with a hand-made version and a RUNNING build.
  const push = (image, version) =>
    call(base, 'POST', '/v2/acts', {
      token: adminKey,
      body: {
        name: 'upg-scraper',
        title: 'Upgrade scraper',
        description: 'Seeded by tests/upgrade',
        defaultRunOptions: { image, memoryMbytes: 512, timeoutSecs: 120, build: 'latest' },
        maxRetries: 2,
        retryDelaySecs: 30,
        version,
        actorDefinition: {
          actorSpecification: 1,
          name: 'upg-scraper',
          version,
          input: inputSchema,
          readme: '# Upgrade scraper\n\nSeeded data for the upgrade check.',
        },
      },
    });
  ids.actorId = (await push('crawlee-cloud/upg-scraper:1', '0.1')).data.id;
  await push('crawlee-cloud/upg-scraper:2', '0.2');
  ids.actorName = 'upg-scraper';

  ids.bareActorId = (
    await call(base, 'POST', '/v2/acts', {
      token: adminKey,
      body: { name: 'upg-bare', proxyPassword: 'actor-proxy-secret' },
    })
  ).data.id;
  ids.versionId = (
    await call(base, 'POST', `/v2/acts/${ids.bareActorId}/versions`, {
      token: adminKey,
      body: {
        versionNumber: '1.0',
        sourceType: 'GIT_REPO',
        sourceUrl: 'https://github.com/example/upg-bare',
        buildTag: 'latest',
        envVars: { FOO: 'bar' },
      },
    })
  ).data.id;
  ids.runningBuildId = (
    await call(base, 'POST', `/v2/acts/${ids.bareActorId}/builds`, {
      token: adminKey,
      body: { versionId: ids.versionId, gitBranch: 'main', gitCommit: 'abc123' },
    })
  ).data.id;
  const builds = await admin.actor(ids.actorId).builds().list({ desc: true });
  ids.buildId = builds.items[0].id;
  await call(base, 'PUT', '/v2/users/me', {
    token: adminKey,
    body: { proxyPassword: 'user-proxy' },
  });

  // Runs in every status. Created through the API (storages, build stamp),
  // then moved by SQL the way the runner would, with fixed timestamps.
  const statuses = [
    ['SUCCEEDED', 0, '2026-11-01T10:00:00Z', '2026-11-01T10:02:05Z'],
    ['FAILED', 1, '2026-11-01T11:00:00Z', '2026-11-01T11:00:30Z'],
    ['ABORTED', null, '2026-11-01T12:00:00Z', '2026-11-01T12:01:00Z'],
    ['TIMED-OUT', null, '2026-11-01T13:00:00Z', '2026-11-01T13:02:00Z'],
    ['RUNNING', null, '2026-11-01T14:00:00Z', null],
    ['READY', null, null, null],
  ];
  ids.runs = {};
  for (const [status, exitCode, startedAt, finishedAt] of statuses) {
    // The READY run also gets a per-run webhook (webhooks.run_id).
    const runData = await admin.actor(ids.actorId).start(
      { startUrls: [{ url: `https://example.com/${status.toLowerCase()}` }] },
      status === 'READY'
        ? {
            webhooks: [
              { eventTypes: ['ACTOR.RUN.SUCCEEDED'], requestUrl: 'https://hooks.example.com/run' },
            ],
          }
        : {}
    );
    ids.runs[status] = runData.id;
    if (status === 'READY') continue;
    await sql(
      databaseUrl,
      `UPDATE runs SET status = $2, exit_code = $3, started_at = $4::timestamptz, finished_at = $5::timestamptz,
              status_message = $6, container_url = $7, runner_id = 'runner-1',
              runner_provider = 'local-docker', peak_memory_mb = $8,
              stats_json = $9::jsonb, modified_at = COALESCE($5::timestamptz, $4::timestamptz, NOW())
        WHERE id = $1`,
      [
        runData.id,
        status,
        exitCode,
        startedAt,
        finishedAt,
        `Seeded ${status}`,
        status === 'RUNNING' ? 'http://runner-1:4321' : null,
        status === 'RUNNING' ? null : 300,
        JSON.stringify({ requestsFinished: 20, requestsFailed: 1, requestsRetries: 2 }),
      ]
    );
  }
  ids.runId = ids.runs.SUCCEEDED;
  const run = await admin.run(ids.runId).get();
  ids.runDatasetId = run.defaultDatasetId;
  ids.runStoreId = run.defaultKeyValueStoreId;
  ids.runQueueId = run.defaultRequestQueueId;
  for (let i = 0; i < 3; i++) {
    await call(base, 'POST', `/v2/actor-runs/${ids.runId}/logs`, {
      token: adminKey,
      body: {
        message: `log line ${i}`,
        level: i === 2 ? 'WARN' : 'INFO',
        timestamp: `2026-11-01T10:00:0${i}.000Z`,
      },
    });
  }

  // Storages.
  await admin.dataset(ids.runDatasetId).pushItems(
    Array.from({ length: 4 }, (_, i) => ({
      rank: i + 1,
      title: `Item ${i + 1}`,
      price: 10 * (i + 1),
    }))
  );
  const ds = await admin.datasets().getOrCreate('upg-products');
  ids.datasetId = ds.id;
  await admin.dataset(ds.id).pushItems(
    Array.from({ length: 25 }, (_, i) => ({
      sku: `SKU-${String(i).padStart(3, '0')}`,
      name: `Product ${i}`,
      tags: i % 2 ? ['odd'] : ['even', 'featured'],
      nested: { price: i * 1.5, currency: 'EUR', inStock: i % 3 !== 0 },
      unicode: 'Zurich 🇨🇭 Žluťoučký',
    }))
  );

  const kv = await admin.keyValueStores().getOrCreate('upg-store');
  ids.storeId = kv.id;
  const store = admin.keyValueStore(kv.id);
  await store.setRecord({ key: 'config', value: { a: 1, b: [true, null, 'x'] } });
  await store.setRecord({
    key: 'notes.txt',
    value: 'plain text\nline 2',
    contentType: 'text/plain; charset=utf-8',
  });
  // application/octet-stream: v1.7.1 answers 415 to any other binary type.
  await store.setRecord({
    key: 'image.bin',
    value: BINARY,
    contentType: 'application/octet-stream',
  });
  await admin
    .keyValueStore(ids.runStoreId)
    .setRecord({ key: 'OUTPUT', value: { ok: true, items: 4 } });

  const rq = await admin.requestQueues().getOrCreate('upg-queue');
  ids.queueId = rq.id;
  const queue = admin.requestQueue(rq.id, { clientKey: 'upgrade-client-a' });
  await queue.batchAddRequests(
    Array.from({ length: 10 }, (_, i) => ({
      url: `https://example.com/page/${i}`,
      uniqueKey: `page-${i}`,
      method: i === 9 ? 'POST' : 'GET',
      payload: i === 9 ? '{"q":1}' : undefined,
      userData: { label: i < 5 ? 'LIST' : 'DETAIL', depth: i },
      headers: i === 0 ? { 'x-seed': 'yes' } : undefined,
    }))
  );
  const locked = await queue.listAndLockHead({ lockSecs: 24 * 3600, limit: 3 });
  ids.lockedRequestId = locked.items[0].id;
  const head = await queue.listHead({ limit: 10 });
  const toHandle = head.items.slice(0, 2);
  for (const r of toHandle) {
    const full = await queue.getRequest(r.id);
    await queue.updateRequest({ ...full, handledAt: '2026-11-01T10:01:00.000Z' });
  }
  ids.handledRequestId = toHandle[0].id;
  ids.requestId = head.items[head.items.length - 1].id;

  // Webhooks: actor-scoped, global, and deliveries a runner would write.
  ids.webhookId = (
    await call(base, 'POST', '/v2/webhooks', {
      token: adminKey,
      body: {
        eventTypes: ['ACTOR.RUN.SUCCEEDED', 'ACTOR.RUN.FAILED'],
        requestUrl: 'https://hooks.example.com/upgrade',
        actorId: ids.actorId,
        headers: { 'x-token': 'abc' },
        description: 'actor webhook',
        payloadTemplate: '{"run": {{resource}}, "event": {{eventType}}}',
      },
    })
  ).data.id;
  ids.globalWebhookId = (
    await call(base, 'POST', '/v2/webhooks', {
      token: adminKey,
      body: {
        eventTypes: ['ACTOR.RUN.ABORTED'],
        requestUrl: 'https://hooks.example.com/all',
        isEnabled: false,
      },
    })
  ).data.id;
  await sql(
    databaseUrl,
    `INSERT INTO webhook_deliveries
       (id, webhook_id, run_id, event_type, status, attempt_count, max_attempts,
        next_retry_at, response_status, response_body, request_body, created_at, finished_at)
     VALUES
       ('upgDeliveryOkxxxxxxx', $1, $2, 'ACTOR.RUN.SUCCEEDED', 'SUCCEEDED', 1, 5,
        NULL, 200, 'ok', '{"run":{}}', '2026-11-01T10:02:06Z', '2026-11-01T10:02:07Z'),
       ('upgDeliveryRetryxxxx', $1, $3, 'ACTOR.RUN.FAILED', 'PENDING', 2, 5,
        '2030-01-01T00:00:00Z', 503, 'busy', '{"run":{}}', '2026-11-01T11:00:31Z', NULL)`,
    [ids.webhookId, ids.runs.SUCCEEDED, ids.runs.FAILED]
  );

  // A tombstone, as the retention reaper leaves for a deleted storage.
  await sql(
    databaseUrl,
    `INSERT INTO retention_tombstones
       (resource_kind, resource_id, resource_name, user_id, reason, original_created_at, metadata, deleted_at)
     SELECT 'dataset', 'upgReapedDatasetxxxxx', NULL, id, 'expired-unnamed',
            '2026-09-01T00:00:00Z', '{"itemCount": 3}', '2026-10-01T03:00:00Z'
       FROM users WHERE email = $1`,
    [ADMIN_EMAIL]
  );

  // Schedules: next run far away, so neither API's scheduler fires one.
  ids.scheduleId = (
    await call(base, 'POST', '/v2/schedules', {
      token: adminKey,
      body: {
        actorId: ids.actorId,
        name: 'upg-yearly',
        cronExpression: '0 0 1 1 *',
        timezone: 'Europe/Prague',
        input: { startUrls: [{ url: 'https://example.com/scheduled' }] },
      },
    })
  ).data.id;
  await call(base, 'POST', '/v2/schedules', {
    token: adminKey,
    body: {
      actorId: ids.bareActorId,
      name: 'upg-disabled',
      cronExpression: '*/5 * * * *',
      isEnabled: false,
    },
  });

  // The second user's own data, for the cross-user checks.
  ids.user2ActorId = (
    await call(base, 'POST', '/v2/acts', {
      token: ids.user2Key,
      body: { name: 'upg-other', defaultRunOptions: { image: 'example/upg-other:1' } },
    })
  ).data.id;
  ids.user2DatasetId = (await user2.datasets().getOrCreate('upg-other-data')).id;
  await user2.dataset(ids.user2DatasetId).pushItems([{ secret: 'user2' }]);

  log(
    `seeded: actors ${ids.actorId}, ${ids.bareActorId}, ${ids.user2ActorId}; ${statuses.length} runs`
  );
  return ids;
}
