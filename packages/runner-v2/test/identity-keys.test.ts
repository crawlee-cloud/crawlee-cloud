import { mkdtemp, readFile, writeFile } from 'node:fs/promises';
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

const stored = async () =>
  JSON.parse(await readFile(identityPath(dir), 'utf8')) as Record<string, unknown>;

it('enroll body carries machineId when configured, and identity.json keeps it', async () => {
  await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't', RUNNER_MACHINE_ID: 'host-1' }));
  expect(api.enrolls[0].machineId).toBe('host-1');
  expect((await stored()).machineId).toBe('host-1');
});

it('enroll body has no machineId when unset', async () => {
  await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
  expect(api.enrolls[0]).not.toHaveProperty('machineId');
  expect(await stored()).not.toHaveProperty('machineId');
});

it('a retried enrollment after a lost 201 sends the same machineId', async () => {
  api.spendTokens = true;
  api.dropAnswers = 1;
  // The config is read again, as after a restart.
  const start = () => loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't', RUNNER_MACHINE_ID: 'host-1' }));
  await expect(start()).rejects.toMatchObject({ fatal: false });
  await start();
  expect(api.enrolls.map((e) => e.machineId)).toEqual(['host-1', 'host-1']);
  expect(api.enrolls[1].signingKey).toBe(api.enrolls[0].signingKey);
});

it.each([
  ['without a machine id', undefined],
  ['with another machine id', 'host-1'],
])('an identity saved %s is reused as it is when the variable changes', async (_, first) => {
  await loadOrEnroll(
    cfg({ RUNNER_ENROLL_TOKEN: 't', ...(first ? { RUNNER_MACHINE_ID: first } : {}) })
  );
  const before = await readFile(identityPath(dir), 'utf8');
  const again = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't2', RUNNER_MACHINE_ID: 'host-2' }));
  expect(again.runnerId).toBe('r1');
  expect(api.enrolls).toHaveLength(1);
  expect(await readFile(identityPath(dir), 'utf8')).toBe(before);
});

it('ignores a malformed key in the enroll answer', async () => {
  api.jobSpecSigningKey = 'not-a-key';
  const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
  expect(id.jobSpecSigningKey).toBeUndefined();
});

it.each([
  ['a slash', 'ws/1'],
  ['a dot', 'ws.1'],
  ['an empty id', ''],
  ['65 characters', 'a'.repeat(65)],
  ['a dot-dot', '..'],
])('enrollment refuses a workspace id with %s, and nothing is stored', async (_n, id) => {
  api.workspaceId = id;
  await expect(loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }))).rejects.toThrow(/workspace id/);
  await expect(readFile(identityPath(dir), 'utf8')).rejects.toThrow();
});

it.each(['ws_test', 'A-b_9', 'a'.repeat(64)])(
  'a valid workspace id (%s) enrolls and reloads',
  async (id) => {
    api.workspaceId = id;
    expect((await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }))).workspaceId).toBe(id);
    expect((await loadOrEnroll(cfg())).workspaceId).toBe(id);
  }
);

it.each(['ws/1', 'ws.1', 'a'.repeat(65)])(
  'loading an identity file with workspace id %s is refused',
  async (id) => {
    await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    await writeFile(identityPath(dir), JSON.stringify({ ...(await stored()), workspaceId: id }));
    await expect(loadOrEnroll(cfg())).rejects.toThrow(/workspace id/);
  }
);
