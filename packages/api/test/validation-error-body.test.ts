/**
 * Pins the 400 body the real error handler (configureHttp) sends for a failed
 * zod validation: `{ error: { type: 'validation_error', message, details } }`,
 * where `details` is zod's issue list. The envelope is the API's; the issue
 * codes and built-in messages are zod's (zod 4 since #179), and a zod upgrade
 * that changes them shows up here.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import {
  CreateActorSchema,
  CreateWebhookSchema,
  ListRunsQuerySchema,
} from '@crawlee-cloud/contract';
import { configureHttp } from '../src/http-setup.js';

describe('validation error body', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await configureHttp(app);
    app.post('/acts', async (request) => {
      CreateActorSchema.parse(request.body);
      return { ok: true };
    });
    app.post('/webhooks', async (request) => {
      CreateWebhookSchema.parse(request.body);
      return { ok: true };
    });
    app.get('/actor-runs', async (request) => {
      ListRunsQuerySchema.parse(request.query);
      return { ok: true };
    });
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('keeps the envelope and lists one issue per failure', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/acts',
      payload: {
        name: '',
        defaultRunOptions: { timeoutSecs: 1.5, memoryMbytes: 999_999, envVars: { A: 1 } },
      },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        type: 'validation_error',
        message: 'Validation failed',
        details: [
          {
            origin: 'string',
            code: 'too_small',
            minimum: 1,
            inclusive: true,
            path: ['name'],
            message: 'Too small: expected string to have >=1 characters',
          },
          {
            origin: 'string',
            code: 'invalid_format',
            format: 'regex',
            pattern: '/^[a-zA-Z0-9._-]+$/',
            path: ['name'],
            // Custom messages are passed through unchanged.
            message: 'Name must contain only letters, numbers, dots, dashes, and underscores',
          },
          {
            expected: 'int',
            format: 'safeint',
            code: 'invalid_type',
            path: ['defaultRunOptions', 'timeoutSecs'],
            message: 'Invalid input: expected int, received number',
          },
          {
            origin: 'number',
            code: 'too_big',
            maximum: 16384,
            inclusive: true,
            path: ['defaultRunOptions', 'memoryMbytes'],
            message: 'Too big: expected number to be <=16384',
          },
          {
            expected: 'string',
            code: 'invalid_type',
            path: ['defaultRunOptions', 'envVars', 'A'],
            message: 'Invalid input: expected string, received number',
          },
        ],
      },
    });
  });

  it('reports enum, URL and unknown-key failures', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/webhooks',
      payload: { eventTypes: ['NOPE'], requestUrl: 'not-a-url', condition: { actorID: 'x' } },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual([
      {
        code: 'invalid_value',
        values: [
          'ACTOR.RUN.SUCCEEDED',
          'ACTOR.RUN.FAILED',
          'ACTOR.RUN.TIMED_OUT',
          'ACTOR.RUN.ABORTED',
        ],
        path: ['eventTypes', 0],
        message:
          'Invalid option: expected one of "ACTOR.RUN.SUCCEEDED"|"ACTOR.RUN.FAILED"|"ACTOR.RUN.TIMED_OUT"|"ACTOR.RUN.ABORTED"',
      },
      {
        code: 'invalid_format',
        format: 'url',
        path: ['requestUrl'],
        message: 'Invalid URL',
      },
      {
        code: 'unrecognized_keys',
        keys: ['actorID'],
        path: ['condition'],
        message: 'Unrecognized key: "actorID"',
      },
    ]);
  });

  it('reports query-string failures, a boolean flag as a union', async () => {
    const res = await app.inject({
      method: 'GET',
      url: '/actor-runs?limit=0&since=yesterday&desc=maybe',
    });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual([
      {
        code: 'invalid_format',
        format: 'datetime',
        path: ['since'],
        message: 'Invalid ISO datetime',
      },
      {
        origin: 'number',
        code: 'too_small',
        minimum: 1,
        inclusive: true,
        path: ['limit'],
        message: 'Too small: expected number to be >=1',
      },
      {
        code: 'invalid_union',
        errors: [
          [
            {
              expected: 'boolean',
              code: 'invalid_type',
              path: [],
              message: 'Invalid input: expected boolean, received string',
            },
          ],
          [
            {
              code: 'invalid_value',
              // zod 4 keeps enum values as object keys, so integer-like ones come first.
              values: ['0', '1', 'true', 'false'],
              path: [],
              message: 'Invalid option: expected one of "0"|"1"|"true"|"false"',
            },
          ],
        ],
        path: ['desc'],
        message: 'Invalid input',
      },
    ]);
  });
});
