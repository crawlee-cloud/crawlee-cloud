import { createServer } from 'node:http';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ContractConfig } from '../src/config.js';
import { writeGolden } from '../src/goldens.js';
import { fetchIdentity, makeClient } from '../src/harness.js';
import {
  assertNoSecrets,
  isDeniedKey,
  normalize,
  PLACEHOLDER,
  SecretLeakError,
} from '../src/normalize.js';

// Shaped like Apify's private users/me and storage objects. Values are
// low-entropy stand-ins built at runtime.
const proxyPassword = 'p'.repeat(24);
const signingKey = 's'.repeat(32);
const privateUser = {
  id: 'useridvalue000001',
  username: 'jane-doe',
  email: 'jane@example.org',
  profile: { name: 'Jane Doe', bio: 'scraper', pictureUrl: 'https://example.org/jane.png' },
  proxy: { password: proxyPassword, groups: [{ name: 'RESIDENTIAL' }] },
  plan: { id: 'FREE' },
  apiKey: 'k'.repeat(20),
};
const storage = {
  id: 'storageid00000001',
  name: 'x',
  urlSigningSecretKey: signingKey,
  itemCount: 0,
};

describe('deny-listed keys', () => {
  it('flags credential-like keys but keeps the keys the contract is about', () => {
    for (const k of [
      'password',
      'proxyPassword',
      'urlSigningSecretKey',
      'token',
      'apiKey',
      'apikey',
      'proxy',
      'profile',
      'accessKey',
    ]) {
      expect(isDeniedKey(k), k).toBe(true);
    }
    for (const k of [
      'key',
      'uniqueKey',
      'clientKey',
      'idempotencyKey',
      'exclusiveStartKey',
      'nextExclusiveStartKey',
      'isSecret',
      'name',
    ]) {
      expect(isDeniedKey(k), k).toBe(false);
    }
  });

  it('redacts whole values under denied keys, including the proxy and profile subtrees', () => {
    const out = normalize({ me: privateUser, storage }) as {
      me: Record<string, unknown>;
      storage: Record<string, unknown>;
    };
    expect(out.me.proxy).toBe(PLACEHOLDER.redacted);
    expect(out.me.profile).toBe(PLACEHOLDER.redacted);
    expect(out.me.apiKey).toBe(PLACEHOLDER.redacted);
    expect(out.storage.urlSigningSecretKey).toBe(PLACEHOLDER.redacted);
    expect(out.storage.itemCount).toBe(0);
  });

  it('a normalised private user and storage object can be written, and nothing personal survives', () => {
    const dir = mkdtempSync(join(tmpdir(), 'goldens-'));
    try {
      const secrets = ['useridvalue000001', 'jane-doe', 'jane@example.org'];
      const observation = normalize({ me: privateUser, storage }, { secrets });
      const path = writeGolden(
        dir,
        {
          format: 1,
          resource: 'users',
          scenario: 'me',
          recordedOn: '2026-12-10',
          clientVersion: 'x',
          observation,
        },
        secrets
      );
      const text = JSON.stringify(observation);
      for (const leaked of [
        proxyPassword,
        signingKey,
        'Jane Doe',
        'jane.png',
        'RESIDENTIAL',
        ...secrets,
      ]) {
        expect(text, leaked).not.toContain(leaked);
      }
      expect(path).toContain('me.json');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('assertNoSecrets refuses a denied key that still holds a value, and writeGolden writes nothing', () => {
    expect(() => assertNoSecrets(JSON.stringify({ a: { password: 'x' } }))).toThrow(
      SecretLeakError
    );
    expect(() => assertNoSecrets(JSON.stringify({ proxy: { groups: [] } }))).toThrow(/proxy/);
    expect(() =>
      assertNoSecrets(JSON.stringify({ password: '<redacted>', proxy: null }))
    ).not.toThrow();
    const dir = mkdtempSync(join(tmpdir(), 'goldens-'));
    try {
      expect(() =>
        writeGolden(
          dir,
          {
            format: 1,
            resource: 'users',
            scenario: 'me',
            recordedOn: 'd',
            clientVersion: 'x',
            observation: { storage },
          },
          []
        )
      ).toThrow(SecretLeakError);
      expect(readdirSync(dir)).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('fetchIdentity', () => {
  let status = 500;
  const server = createServer((_req, res) => {
    res.statusCode = status;
    res.setHeader('Content-Type', 'application/json');
    res.end(
      status === 200
        ? JSON.stringify({
            data: { id: 'useridvalue000001', username: 'jane-doe', email: 'jane@example.org' },
          })
        : JSON.stringify({ error: { type: 'internal-error', message: 'boom' } })
    );
  });
  let baseUrl = '';
  beforeAll(async () => {
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    baseUrl = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));

  const config = (record: boolean): ContractConfig => ({
    baseUrl,
    token: 'test-token-value',
    capabilities: new Set(),
    extraHeaders: {},
    record,
    goldensDir: '/nonexistent',
    webhookUrl: 'https://example.com/',
    maxRetries: 0,
  });

  it('fails closed when recording and users/me fails', async () => {
    status = 500;
    const c = config(true);
    await expect(fetchIdentity(c, makeClient(c))).rejects.toThrow(/Recording needs users\/me/);
  });

  it('tolerates a failing users/me when not recording (token still scrubbed)', async () => {
    status = 500;
    const c = config(false);
    await expect(fetchIdentity(c, makeClient(c))).resolves.toEqual({
      secrets: ['test-token-value'],
      credentials: ['test-token-value'],
    });
  });

  it('collects id, username and email', async () => {
    status = 200;
    const c = config(true);
    await expect(fetchIdentity(c, makeClient(c))).resolves.toEqual({
      secrets: ['test-token-value', 'useridvalue000001', 'jane-doe', 'jane@example.org'],
      credentials: ['test-token-value'],
    });
  });
});
