/**
 * The 500s the input robustness suite (test/robustness, #217) found, fixed
 * and checked here against real Postgres, Redis and Node's HTTP parser:
 * duplicate versions and build tags, JSON nested past MAX_JSON_DEPTH,
 * 20-digit offsets, a lone surrogate or an oversized schedule input, an
 * oversized log entry, and the 431 for a query over 16 KiB.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { FastifyInstance } from 'fastify';
import { nanoid } from 'nanoid';
import { createTestApp, runMigrations, createTestUser, ensureS3Bucket } from './setup.js';
import { MAX_JSON_DEPTH } from '../../src/lib/json-depth.js';
import { MAX_LOG_ENTRY_BYTES } from '../../src/routes/logs.js';
import { MAX_SCHEDULE_INPUT_BYTES } from '@crawlee-cloud/contract';

describe('input robustness fixes (integration)', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let user: { userId: string; token: string };
  let actorId: string;

  const send = (method: string, path: string, body?: string, contentType = 'application/json') =>
    fetch(`${baseUrl}/v2${path}`, {
      method,
      headers: {
        authorization: `Bearer ${user.token}`,
        ...(body !== undefined ? { 'content-type': contentType } : {}),
      },
      ...(body !== undefined ? { body } : {}),
    });
  const api = (method: string, path: string, body?: unknown) =>
    send(method, path, body === undefined ? undefined : JSON.stringify(body));

  async function expectError(res: Response, status: number, type: string) {
    expect(res.status).toBe(status);
    const body = (await res.json()) as { error?: { type?: string; message?: string } };
    expect(body.error?.type).toBe(type);
    expect(typeof body.error?.message).toBe('string');
  }

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
    baseUrl = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
    user = await createTestUser(`robust-${nanoid(6)}@test.local`, 'pw-robust-217');
    const res = await api('POST', '/acts', { name: `robust-${nanoid(6).toLowerCase()}` });
    expect(res.status).toBe(201);
    actorId = ((await res.json()) as { data: { id: string } }).data.id;
  });

  afterAll(async () => {
    await app?.close();
  });

  describe('POST /acts/:id/versions', () => {
    it('answers 409 version-already-exists for an existing versionNumber', async () => {
      expect(
        (await api('POST', `/acts/${actorId}/versions`, { versionNumber: '1.0' })).status
      ).toBe(201);
      await expectError(
        await api('POST', `/acts/${actorId}/versions`, { versionNumber: '1.0' }),
        409,
        'version-already-exists'
      );
    });

    it('moves a build tag another version holds to the new version', async () => {
      const first = await api('POST', `/acts/${actorId}/versions`, {
        versionNumber: '2.0',
        buildTag: 'beta',
      });
      expect(first.status).toBe(201);
      const second = await api('POST', `/acts/${actorId}/versions`, {
        versionNumber: '2.1',
        buildTag: 'beta',
      });
      expect(second.status).toBe(201);

      const list = (await (await api('GET', `/acts/${actorId}/versions`)).json()) as {
        data: { items: { versionNumber: string; buildTag: string | null }[] };
      };
      const tagged = list.data.items.filter((v) => v.buildTag === 'beta');
      expect(tagged.map((v) => v.versionNumber)).toEqual(['2.1']);
    });
  });

  describe(`JSON nested past ${MAX_JSON_DEPTH} levels`, () => {
    const deep = (n: number) => '['.repeat(n) + ']'.repeat(n);

    it('is a 400 invalid-input on a JSON body, not a stack overflow', async () => {
      await expectError(
        await send('POST', '/datasets/default/items', deep(10_000)),
        400,
        'invalid-input'
      );
      await expectError(
        await send('POST', `/acts/${actorId}/runs`, `{"a":${deep(200_000)}}`),
        400,
        'invalid-input'
      );
      await expectError(
        await send('PUT', '/key-value-stores/default/records/deep', deep(MAX_JSON_DEPTH + 1)),
        400,
        'invalid-input'
      );
    });

    it('is a 400 on the text/plain dataset and queue bodies the routes parse themselves', async () => {
      await expectError(
        await send('POST', '/datasets/default/items', deep(10_000), 'text/plain'),
        400,
        'invalid-input'
      );
      await expectError(
        await send('POST', '/request-queues/default/requests/batch', deep(10_000), 'text/plain'),
        400,
        'invalid-input'
      );
    });

    it('still accepts a body exactly MAX_JSON_DEPTH deep, and brackets inside strings', async () => {
      const res = await send(
        'POST',
        '/datasets/default/items',
        `[{"s":"${'['.repeat(MAX_JSON_DEPTH * 2)}","d":${deep(MAX_JSON_DEPTH - 2)}}]`
      );
      expect(res.status).toBe(201);
    });
  });

  it('clamps a 20-digit offset on the list routes instead of a Postgres 500', async () => {
    for (const path of [
      '/acts',
      '/actors',
      '/datasets',
      '/key-value-stores',
      '/request-queues',
      '/schedules',
      '/webhooks',
    ]) {
      const res = await api(
        'GET',
        `${path}?offset=99999999999999999999&limit=99999999999999999999`
      );
      expect(res.status, path).toBe(200);
      const body = (await res.json()) as { data: { offset: number; items: unknown[] } };
      expect(body.data.offset, path).toBe(2 ** 32);
      expect(body.data.items, path).toEqual([]);
    }
  });

  describe('schedule input', () => {
    const schedule = (input: string) =>
      `{"actorId":"${actorId}","name":"s-${nanoid(6)}","cronExpression":"0 * * * *","input":${input}}`;

    it('answers 400 for a lone UTF-16 surrogate, which jsonb refuses', async () => {
      await expectError(
        await send('POST', '/schedules', schedule('{"k":"a\\ud800b"}')),
        400,
        'validation_error'
      );
      await expectError(
        await send('POST', '/schedules', schedule('{"\\udc00":1}')),
        400,
        'validation_error'
      );
    });

    it(`answers 400 for an input over ${MAX_SCHEDULE_INPUT_BYTES} bytes, on create and update`, async () => {
      const big = JSON.stringify({ s: 'x'.repeat(MAX_SCHEDULE_INPUT_BYTES) });
      await expectError(await send('POST', '/schedules', schedule(big)), 400, 'validation_error');

      const created = await send('POST', '/schedules', schedule('{"url":"https://a.b"}'));
      expect(created.status).toBe(201);
      const { id } = ((await created.json()) as { data: { id: string } }).data;
      await expectError(
        await send('PUT', `/schedules/${id}`, `{"input":${big}}`),
        400,
        'validation_error'
      );
    });
  });

  it(`answers 400 for a log entry over ${MAX_LOG_ENTRY_BYTES} bytes and keeps a normal one`, async () => {
    const run = await api('POST', `/acts/${actorId}/runs`, {});
    expect(run.status).toBe(201);
    const runId = ((await run.json()) as { data: { id: string } }).data.id;

    await expectError(
      await api('POST', `/actor-runs/${runId}/logs`, { message: 'x'.repeat(MAX_LOG_ENTRY_BYTES) }),
      400,
      'invalid-input'
    );
    expect((await api('POST', `/actor-runs/${runId}/logs`, { message: 'hello' })).status).toBe(201);
    const logs = (await (await api('GET', `/actor-runs/${runId}/logs`)).json()) as {
      data: { items: { message: string }[] };
    };
    expect(logs.data.items.map((l) => l.message)).toEqual(['hello']);
  });

  it('answers a query over 16 KiB with 431 in the platform error envelope', async () => {
    const res = await fetch(`${baseUrl}/health/live?q=${'a'.repeat(20_000)}`);
    await expectError(res, 431, 'request-header-too-large');
  });
});
