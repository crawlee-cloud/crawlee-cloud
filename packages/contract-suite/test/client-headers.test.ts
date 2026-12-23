import { createServer, type IncomingHttpHeaders } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContractConfig } from '../src/config.js';
import { buildClientOptions, CLIENT_MAJOR, CLIENT_VERSION, makeClient } from '../src/harness.js';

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

describe('buildClientOptions', () => {
  const config: ContractConfig = {
    baseUrl: 'http://127.0.0.1:1',
    token: 't',
    capabilities: new Set(),
    extraHeaders: { 'X-Access-Id': 'abc' },
    record: false,
    goldensDir: '/nonexistent',
    webhookUrl: 'https://example.com/',
    maxRetries: 0,
  };

  it('2.x: timeoutSecs and an interceptor that adds the extra headers, no headers option', async () => {
    const o = buildClientOptions(config, 't', 2) as unknown as Record<string, unknown>;
    expect(o.timeoutSecs).toBe(120);
    expect(o).not.toHaveProperty('headers');
    expect(o).not.toHaveProperty('timeoutShortSecs');
    const [fn] = o.requestInterceptors as ((r: { headers: object }) => { headers: object })[];
    expect(fn({ headers: { a: '1' } }).headers).toEqual({ a: '1', 'X-Access-Id': 'abc' });
  });

  it('3.x: headers and the timeout tiers, none of the 2.x-only options', () => {
    const o = buildClientOptions(config, 't', 3) as unknown as Record<string, unknown>;
    expect(o.headers).toEqual({ 'X-Access-Id': 'abc' });
    expect(o.timeoutShortSecs).toBe(120);
    expect(o.timeoutMediumSecs).toBe(120);
    expect(o.timeoutLongSecs).toBe(120);
    expect(o).not.toHaveProperty('timeoutSecs');
    expect(o).not.toHaveProperty('requestInterceptors');
    expect(o).not.toHaveProperty('exclusiveStartId');
  });

  it('the installed client major is read from its package version', () => {
    expect(CLIENT_MAJOR).toBe(Number.parseInt(CLIENT_VERSION, 10));
    expect(CLIENT_MAJOR).toBeGreaterThanOrEqual(2);
  });

  it('listItems unwind as an array sends the same query string as the string form', async () => {
    const urls: string[] = [];
    const server = createServer((req, res) => {
      urls.push(req.url ?? '');
      res.setHeader('Content-Type', 'application/json');
      res.end('[]');
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
    try {
      const c = makeClient({ ...config, baseUrl }).dataset('d1');
      await c.listItems({ unwind: ['parts'] });
      await c.listItems({ unwind: ['parts'], fields: ['name', 'p'] });
      expect(urls[0]).toContain('unwind=parts');
      expect(urls[0]).not.toContain('%2C');
      expect(urls[1]).toContain('unwind=parts');
      expect(urls).toEqual([
        '/v2/datasets/d1/items?unwind=parts',
        '/v2/datasets/d1/items?unwind=parts&fields=name%2Cp',
      ]);
      if (CLIENT_MAJOR < 3) {
        // The string form the suite used before: byte-identical on 2.x.
        await c.listItems({ unwind: 'parts' });
        await c.listItems({ unwind: 'parts', fields: ['name', 'p'] });
        expect(urls.slice(2)).toEqual(urls.slice(0, 2));
      }
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  });
});
