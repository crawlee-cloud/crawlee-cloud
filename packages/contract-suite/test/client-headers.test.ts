import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContractConfig } from '../src/config.js';
import { makeClient } from '../src/harness.js';

// Targets behind an access proxy need extra headers on every request, from
// apify-client and from the suite's raw HTTP calls alike.
describe('makeClient', () => {
  const seen: IncomingHttpHeaders[] = [];
  const server = createServer((req, res) => {
    seen.push(req.headers);
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ data: { id: 'u1', username: 'someone' } }));
  });
  let baseUrl = '';

  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  it('sends the extra headers and the token on apify-client requests', async () => {
    const config: ContractConfig = {
      baseUrl,
      token: 'test-token-value',
      capabilities: new Set(),
      extraHeaders: { 'X-Access-Id': 'abc', 'X-Access-Secret': 'def' },
      record: false,
      goldensDir: '/nonexistent',
      webhookUrl: 'https://example.com/',
      maxRetries: 0,
    };
    const me = await makeClient(config).user('me').get();
    expect(me.username).toBe('someone');
    const h = seen.at(-1);
    expect(h['x-access-id']).toBe('abc');
    expect(h['x-access-secret']).toBe('def');
    expect(h.authorization).toBe('Bearer test-token-value');
  });
});
