import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { identityPath, loadOrEnroll } from '../src/identity.js';
import { startFakeApi, type FakeApi } from './fakeApi.js';

let api: FakeApi;
let dir: string;
const cfg = (extra: Record<string, string> = {}) =>
  loadConfig({
    RUNNER_API_URL: api.url,
    RUNNER_DATA_DIR: dir,
    RUNNER_ALLOWED_IMAGES: 'crawlee-cloud/actor-*',
    ...extra,
  });
beforeEach(async () => {
  api = await startFakeApi();
  dir = await mkdtemp(join(tmpdir(), 'runner-v2-id-'));
});
afterEach(async () => api.close());

const KEY = Buffer.alloc(32, 7).toString('base64');

it('pins the job-spec signing key from the enroll answer and reloads it', async () => {
  api.jobSpecSigningKey = KEY;
  const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
  expect(id.jobSpecSigningKey).toBe(KEY);
  expect(id.encryptionKey.asymmetricKeyType).toBe('x25519');
  expect(await readFile(identityPath(dir), 'utf8')).toContain(KEY);
  const again = await loadOrEnroll(cfg());
  expect(again.jobSpecSigningKey).toBe(KEY);
  expect(again.encryptionKey.asymmetricKeyType).toBe('x25519');
});

it('an older API that sends no key leaves the runner unable to run jobs, not broken', async () => {
  const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
  expect(id.jobSpecSigningKey).toBeUndefined();
  expect((await loadOrEnroll(cfg())).jobSpecSigningKey).toBeUndefined();
});

it('ignores a malformed key in the enroll answer', async () => {
  api.jobSpecSigningKey = 'not-a-key';
  const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
  expect(id.jobSpecSigningKey).toBeUndefined();
});
