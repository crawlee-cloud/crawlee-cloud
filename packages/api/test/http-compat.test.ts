import Fastify, { type FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { configureHttp } from '../src/http-setup.js';
import { CreateWebhookSchema } from '@crawlee-cloud/contract';

// Records saved by v1.7.0 can carry a malformed type; clients decode by it.
// [stored type, type returned]
const storedTypes: [string, string][] = [
  ['application/json; utf-8', 'application/json; utf-8'],
  ['application/json; charset=', 'application/json; charset='],
  ['image/png', 'image/png'],
  ['application/json; charset=utf-8', 'application/json; charset=utf-8'],
  ['foo; x', 'application/octet-stream'],
];

// Requests that v1.7.0 accepted and that dependency updates must not break.
// fastify 5.12.10 fails the malformed content types here: it answers 415 and
// rewrites stored types to application/octet-stream. 5.12.8 is fine.
describe('HTTP compatibility', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify();
    await configureHttp(app);
    app.post('/echo', (request) => ({
      contentType: request.headers['content-type'],
      body: request.body,
    }));
    storedTypes.forEach(([stored], index) => {
      app.get(`/record/${String(index)}`, (_request, reply) => {
        reply.header('content-type', stored);
        return reply.send(Buffer.from('{"a":1}'));
      });
    });
    app.post('/webhook', (request) => {
      CreateWebhookSchema.parse(request.body);
      return { ok: true };
    });
    await app.ready();
  });
  afterAll(() => app.close());

  const post = (contentType: string, payload = '{"a":1}') =>
    app.inject({
      method: 'POST',
      url: '/echo',
      headers: { 'content-type': contentType },
      payload,
    });

  it.each([
    'application/json',
    'application/json; charset=utf-8',
    'application/json; utf-8',
    'application/json; charset=',
    'application/json; charset:utf-8',
    'application/json; charset = utf-8',
  ])('parses a JSON body sent as %j and keeps the header', async (contentType) => {
    const res = await post(contentType);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ contentType, body: { a: 1 } });
  });

  it.each(['foo', 'application/json charset=utf-8', 'text/html; utf-8'])(
    'still rejects the unsupported type %j',
    async (contentType) => {
      expect((await post(contentType)).statusCode).toBe(415);
    }
  );

  it.each(storedTypes.map(([stored, expected], index) => ({ stored, expected, index })))(
    'returns a record stored as $stored with type $expected',
    async ({ expected, index }) => {
      const res = await app.inject({ url: `/record/${String(index)}` });
      expect(res.headers['content-type']).toBe(expected);
      expect(res.payload).toBe('{"a":1}');
    }
  );

  it('keeps the shape of validation error details', async () => {
    const payload = { requestUrl: 'https://example.com', eventTypes: [] };
    const res = await app.inject({ method: 'POST', url: '/webhook', payload });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.details).toEqual([
      {
        code: 'too_small',
        minimum: 1,
        type: 'array',
        inclusive: true,
        exact: false,
        message: 'Array must contain at least 1 element(s)',
        path: ['eventTypes'],
      },
    ]);
  });
});
