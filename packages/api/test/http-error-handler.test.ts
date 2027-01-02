/**
 * The global error handler in configureHttp() (src/http-setup.ts).
 */

import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureHttp } from '../src/http-setup.js';

function pgError(code: string, message: string): pg.DatabaseError {
  const err = new pg.DatabaseError(message, 0, 'error');
  err.code = code;
  return err;
}

describe('global error handler', () => {
  let app: FastifyInstance;
  let toThrow: Error;

  beforeAll(async () => {
    app = Fastify();
    await configureHttp(app);
    app.get('/throw', () => {
      throw toThrow;
    });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  // Found by the input robustness suite (#217): a NUL character in any
  // stored string (a title, a name, a query filter) reached Postgres and
  // its refusal answered 500.
  it.each([
    ['22021', 'invalid byte sequence for encoding "UTF8": 0x00'],
    ['22P05', 'unsupported Unicode escape sequence'],
  ])('answers Postgres %s (text it cannot store) with a 400', async (code, message) => {
    toThrow = pgError(code, message);
    const res = await app.inject({ method: 'GET', url: '/throw' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toEqual({
      error: {
        type: 'invalid-input',
        message: 'Text values must not contain NUL (\\u0000) characters',
      },
    });
  });

  it('still answers other database errors with a 500', async () => {
    toThrow = pgError('23505', 'duplicate key value violates unique constraint "x"');
    const res = await app.inject({ method: 'GET', url: '/throw' });
    expect(res.statusCode).toBe(500);
  });

  it('does not map a non-database error that happens to carry the same code', async () => {
    toThrow = Object.assign(new Error('not from pg'), { code: '22021' });
    const res = await app.inject({ method: 'GET', url: '/throw' });
    expect(res.statusCode).toBe(500);
  });
});
