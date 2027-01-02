/**
 * The global error handler in configureHttp() (src/http-setup.ts).
 */

import Fastify, { type FastifyInstance } from 'fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureHttp, platformClientErrorHandler } from '../src/http-setup.js';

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

describe('JSON body parser', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await configureHttp(app);
    app.post('/echo', (request) => ({ body: request.body }));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  const post = (payload: string) =>
    app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': 'application/json' },
      payload,
    });

  // Found by the input robustness suite (#217): JSON nested 10k deep parsed,
  // then overflowed the stack when serialized again (500 RangeError).
  it.each([10_000, 200_000])('answers JSON nested %i deep with a 400 invalid-input', async (n) => {
    const res = await post('['.repeat(n) + ']'.repeat(n));
    expect(res.statusCode).toBe(400);
    expect(res.json().error.type).toBe('invalid-input');
  });

  it('keeps Fastify parsing for valid, empty, invalid and prototype-poisoned JSON', async () => {
    expect((await post('{"a":[1,{"b":2}]}')).json()).toEqual({ body: { a: [1, { b: 2 }] } });
    expect((await post('')).statusCode).toBe(400);
    expect((await post('{nope')).statusCode).toBe(400);
    expect((await post('{"__proto__":{"x":1}}')).statusCode).toBe(400);
    expect((await post('{"constructor":{"prototype":{"x":1}}}')).statusCode).toBe(400);
  });
});

describe('platformClientErrorHandler', () => {
  function fakeSocket() {
    const socket = {
      destroyed: false,
      writable: true,
      written: '',
      write(chunk: string) {
        socket.written += chunk;
        return true;
      },
      destroy() {
        socket.destroyed = true;
      },
    };
    return socket;
  }

  const answer = (code: string) => {
    const socket = fakeSocket();
    const err = Object.assign(new Error(code), { code });
    platformClientErrorHandler.call(Fastify(), err, socket);
    const [head, body] = socket.written.split('\r\n\r\n');
    return { head: head, body: JSON.parse(body), destroyed: socket.destroyed };
  };

  // Fastify's default answers these with no error.type.
  it.each([
    ['HPE_HEADER_OVERFLOW', 431, 'request-header-too-large'],
    ['ERR_HTTP_REQUEST_TIMEOUT', 408, 'request-timeout'],
    ['HPE_INVALID_METHOD', 400, 'invalid-request'],
  ])('answers %s with %i and the platform envelope', (code, status, type) => {
    const { head, body, destroyed } = answer(code);
    expect(head.startsWith(`HTTP/1.1 ${status} `)).toBe(true);
    expect(body.error.type).toBe(type);
    expect(typeof body.error.message).toBe('string');
    expect(destroyed).toBe(true);
  });

  it('writes nothing to a reset or destroyed socket', () => {
    const socket = fakeSocket();
    socket.destroyed = true;
    platformClientErrorHandler.call(Fastify(), new Error('x'), socket);
    expect(socket.written).toBe('');
  });
});
