/**
 * Pins the 400 body the real error handler (configureHttp) sends for a
 * failed Zod validation: `{ error: { type, message, details } }`, with
 * `details` a list of `{ code, path, message, ... }` issues. Clients read
 * it, so a Zod upgrade must keep this shape. The `code` values are Zod's
 * own (zod 4 renamed some, e.g. invalid_enum_value -> invalid_value).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import Fastify, { type FastifyInstance } from 'fastify';
import { z } from 'zod';
import { configureHttp } from '../src/http-setup.js';
import { CreateActorSchema } from '../src/schemas/actors.js';

describe('validation error body', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await configureHttp(app);
    const Body = z.object({
      name: z.string().min(1),
      count: z.number().int().max(10),
      kind: z.enum(['a', 'b']),
    });
    app.post('/probe', async (request) => Body.parse(request.body));
    app.post('/actor', async (request) => CreateActorSchema.parse(request.body));
    await app.ready();
  });
  afterAll(async () => {
    await app.close();
  });

  it('has the platform envelope and one issue per failed field', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/probe',
      payload: { name: '', count: 11.5, kind: 'c' },
    });
    expect(res.statusCode).toBe(400);
    const body = res.json();
    expect(body.error.type).toBe('validation_error');
    expect(body.error.message).toBe('Validation failed');
    const byPath = Object.fromEntries(
      (body.error.details as { path: string[]; code: string; message: string }[]).map((d) => [
        d.path.join('.'),
        d,
      ])
    );
    expect(Object.keys(byPath).sort()).toEqual(['count', 'kind', 'name']);
    expect(byPath.name.code).toBe('too_small');
    expect(byPath.kind.code).toBe('invalid_value');
    for (const d of body.error.details) {
      expect(typeof d.message).toBe('string');
      expect(Array.isArray(d.path)).toBe(true);
    }
  });

  it('reports a missing required field with its path and code invalid_type', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/probe',
      payload: { count: 1, kind: 'a' },
    });
    const [issue] = res.json().error.details;
    expect(issue).toMatchObject({ code: 'invalid_type', path: ['name'] });
  });

  it('works for a real schema (POST /v2/acts body)', async () => {
    const res = await app.inject({ method: 'POST', url: '/actor', payload: { name: 5 } });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details[0]).toMatchObject({ code: 'invalid_type', path: ['name'] });
  });
});
