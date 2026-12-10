import { mkdtempSync, symlinkSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_GOLDENS_DIR, loadConfig } from '../src/config.js';
import type { ContractConfig } from '../src/config.js';
import { fetchIdentity, makeClient } from '../src/harness.js';
import { assertNoSecrets, normalize, PLACEHOLDER, SecretLeakError } from '../src/normalize.js';

describe('record mode guard: canonical goldens directory', () => {
  it('refuses a symlink that points at the committed goldens directory', () => {
    const dir = mkdtempSync(join(tmpdir(), 'contract-goldens-'));
    const link = join(dir, 'link');
    symlinkSync(DEFAULT_GOLDENS_DIR, link);
    const env = {
      CONTRACT_BASE_URL: 'http://127.0.0.1:3000',
      CONTRACT_TOKEN: 't',
      CONTRACT_RECORD: '1',
    };
    expect(() => loadConfig({ ...env, CONTRACT_GOLDENS_DIR: link })).toThrow(
      /committed goldens directory/
    );
    // A directory that does not exist yet is still allowed.
    expect(loadConfig({ ...env, CONTRACT_GOLDENS_DIR: join(dir, 'new', 'scratch') })?.record).toBe(
      true
    );
  });
});

describe('fetchIdentity fails closed when recording', () => {
  async function withMeAnswer(status: number, body: unknown, record: boolean) {
    const server = createServer((_req, res) => {
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(body));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const { port } = server.address() as AddressInfo;
    const config: ContractConfig = {
      ...loadConfig({
        CONTRACT_BASE_URL: `http://127.0.0.1:${String(port)}`,
        CONTRACT_TOKEN: 't',
      }),
      record,
      maxRetries: 0,
    };
    try {
      return await fetchIdentity(config, makeClient(config));
    } finally {
      server.close();
    }
  }

  it('refuses a 404 users/me (apify-client resolves it to undefined)', async () => {
    const notFound = { error: { type: 'record-not-found', message: 'nope' } };
    await expect(withMeAnswer(404, notFound, true)).rejects.toThrow(/users\/me/);
    await expect(withMeAnswer(404, notFound, false)).resolves.toEqual({ secrets: ['t'] });
  });

  it('refuses an identity without id or username', async () => {
    await expect(withMeAnswer(200, { data: { email: 'a@b.c' } }, true)).rejects.toThrow(
      /users\/me/
    );
  });
});

describe('short account values and object keys', () => {
  it('leaves a field name alone when a short username equals it', () => {
    expect(normalize({ status: 404, note: 'by status' }, { secrets: ['status'] })).toEqual({
      status: 404,
      note: `by ${PLACEHOLDER.redacted}`,
    });
  });

  it('still scrubs long account values from keys', () => {
    expect(normalize({ 'alice-long-username': 1 }, { secrets: ['alice-long-username'] })).toEqual({
      [PLACEHOLDER.redacted]: 1,
    });
  });

  it('a recording still fails closed on a short username left in a key', () => {
    const golden = JSON.stringify(normalize({ status: 404 }, { secrets: ['status'] }));
    expect(() => assertNoSecrets(golden, ['status'])).toThrow(SecretLeakError);
  });
});
