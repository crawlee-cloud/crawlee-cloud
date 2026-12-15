import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type RunnerConfig } from '../src/config.js';
import { RunnerConnection, retryAfterMs } from '../src/connection.js';
import {
  EnrollError,
  identityPath,
  loadOrEnroll,
  markStopped,
  readStopped,
} from '../src/identity.js';
import { startFakeApi, type FakeApi } from './fakeApi.js';

let api: FakeApi;
let dir: string;
const cfg = (extra: Record<string, string> = {}): RunnerConfig =>
  loadConfig({
    RUNNER_API_URL: api.url,
    RUNNER_DATA_DIR: dir,
    RUNNER_ALLOWED_IMAGES: 'crawlee-cloud/actor-*',
    RUNNER_MEMORY_MB: '1024',
    RUNNER_NAME: 'vps-1',
    ...extra,
  });
const until = async (f: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 10));
  }
};
const fast = {
  backoff: { baseMs: 20, maxMs: 50, slowMs: 60 },
  pingMs: 30,
  metricsMs: 40,
  log: () => {},
};

beforeEach(async () => {
  api = await startFakeApi();
  dir = await mkdtemp(join(tmpdir(), 'runner-v2-'));
});
afterEach(async () => api.close());

describe('enrollment', () => {
  it('enrolls once with the token, keeps the identity in a 0600 file, and reuses it with no token', async () => {
    const first = await loadOrEnroll(
      cfg({ RUNNER_ENROLL_TOKEN: 'tok', CF_ACCESS_CLIENT_ID: 'id', CF_ACCESS_CLIENT_SECRET: 'sec' })
    );
    expect(first).toMatchObject({ workspaceId: 'ws_test', runnerId: 'r1' });
    expect(api.enrolls[0]).toMatchObject({ token: 'tok', name: 'vps-1', accessId: 'id' });
    expect(Buffer.from(api.enrolls[0].signingKey, 'base64')).toHaveLength(32);
    expect(Buffer.from(api.enrolls[0].encryptionKey, 'base64')).toHaveLength(32);
    expect((await stat(identityPath(dir))).mode & 0o777).toBe(0o600);
    expect((await stat(dir)).mode & 0o777).toBe(0o700);
    expect(await readFile(identityPath(dir), 'utf8')).not.toContain('tok');
    const again = await loadOrEnroll(cfg());
    expect(again.runnerId).toBe('r1');
    expect(api.enrolls).toHaveLength(1);
  });

  it('writes the identity safely over a planted tmp symlink and under a loose umask', async () => {
    const target = join(await mkdtemp(join(tmpdir(), 'elsewhere-')), 'stolen');
    await writeFile(target, 'x', { mode: 0o644 });
    await symlink(target, `${identityPath(dir)}.tmp`);
    const old = process.umask(0o000);
    try {
      await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    } finally {
      process.umask(old);
    }
    expect(await readFile(target, 'utf8')).toBe('x'); // the key never went through the link
    expect((await stat(identityPath(dir))).mode & 0o777).toBe(0o600);
  });

  it('stops on a refused or redirected enrollment, a missing token, a damaged file or another API', async () => {
    await expect(loadOrEnroll(cfg())).rejects.toThrow(/RUNNER_ENROLL_TOKEN/);
    api.enrollStatus = 400;
    await expect(loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 'used' }))).rejects.toMatchObject({
      fatal: true,
      message: expect.stringContaining('token used'),
    });
    api.enrollStatus = 503;
    await expect(loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }))).rejects.toMatchObject({
      fatal: false,
    });
    const redirect = async () =>
      new Response(null, { status: 302, headers: { location: 'https://login.example' } });
    await expect(
      loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }), redirect as typeof fetch)
    ).rejects.toThrow(/CF_ACCESS_CLIENT_ID/);
    api.enrollStatus = 201;
    await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    await expect(loadOrEnroll({ ...cfg(), apiUrl: 'https://api.example.com' })).rejects.toThrow(
      /belongs to/
    );
    // every field present but a key that doesn't load, or isn't Ed25519: the same "damaged" error, no stack trace
    const good = JSON.parse(await readFile(identityPath(dir), 'utf8')) as Record<string, string>;
    for (const signingKeyPem of ['not a key', good.encryptionKeyPem]) {
      await writeFile(identityPath(dir), JSON.stringify({ ...good, signingKeyPem }));
      await expect(loadOrEnroll(cfg())).rejects.toMatchObject({
        fatal: true,
        message: expect.stringContaining('is damaged'),
      });
    }
    await writeFile(identityPath(dir), '{"v":1}');
    await expect(loadOrEnroll(cfg())).rejects.toBeInstanceOf(EnrollError);
  });
});

describe('connection', () => {
  it('signs in, reports no free slots, pings, sends metrics and declines a stray offer', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const conn = new RunnerConnection(cfg(), id, fast);
    const done = conn.start();
    await until(() => conn.connected);
    expect(api.frames[0]).toMatchObject({
      type: 'hello',
      instanceId: conn.instanceId,
      capacity: { slots: 0, memoryMb: 1024 },
      leases: [],
    });
    await until(
      () =>
        api.frames.some((f) => f.type === 'ping') && api.frames.some((f) => f.type === 'metrics')
    );
    expect(api.frames.find((f) => f.type === 'metrics')).toMatchObject({
      capacity: { slots: 0 },
      leases: [],
    });
    api.sockets[0].send(JSON.stringify({ type: 'offer', runId: 'run1', epoch: 3 }));
    api.sockets[0].send(JSON.stringify({ type: 'drain' }));
    await until(
      () =>
        api.frames.some((f) => f.type === 'decline') && api.frames.some((f) => f.type === 'drained')
    );
    expect(api.frames.find((f) => f.type === 'decline')).toEqual({
      type: 'decline',
      runId: 'run1',
      epoch: 3,
    });
    conn.stop();
    expect(await done).toBeNull();
  });

  it('reconnects after a drop, and stops for good when revoked', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const conn = new RunnerConnection(cfg(), id, fast);
    const done = conn.start();
    await until(() => conn.connected);
    api.sockets[0].terminate(); // dropped with no close frame
    await until(() => api.sockets.length === 2 && conn.connected);
    api.sockets[1].close(4403, 'runner revoked');
    expect(await done).toMatchObject({ fatal: true, reason: expect.stringContaining('revoked') });
    expect(api.sockets).toHaveLength(2);
  });

  it('stops on a wrong key (4401) and on an Access redirect, and waits out a 429', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const other = await loadOrEnroll({
      ...cfg({ RUNNER_ENROLL_TOKEN: 't' }),
      dataDir: await mkdtemp(join(tmpdir(), 'runner-v2-')),
    });
    const forged = new RunnerConnection(cfg(), { ...id, signingKey: other.signingKey }, fast);
    expect(await forged.start()).toMatchObject({
      fatal: true,
      reason: expect.stringContaining('signature'),
    });

    api.upgradeStatus = 302;
    expect(await new RunnerConnection(cfg(), id, fast).start()).toMatchObject({
      reason: expect.stringContaining('CF_ACCESS_CLIENT_ID'),
    });

    api.upgradeStatus = 429;
    const logs: string[] = [];
    // honoured within [baseMs, slowMs]: here up to 5 s, so the server's 1 s stands
    const c = new RunnerConnection(cfg(), id, {
      ...fast,
      backoff: { baseMs: 20, maxMs: 50, slowMs: 5000 },
      log: (m) => logs.push(m),
    });
    const done = c.start();
    await until(() => logs.some((l) => l.includes('reconnecting in 1 s'))); // Retry-After: 1
    api.upgradeStatus = null;
    await until(() => c.connected, 4000);
    c.stop();
    await done;
    // with a 60 ms ceiling the same 1 s is clamped down: a server can't stall the runner past slowMs
    api.upgradeStatus = 429;
    const logs2: string[] = [];
    const c2 = new RunnerConnection(cfg(), id, { ...fast, log: (m) => logs2.push(m) });
    const done2 = c2.start();
    await until(() => logs2.some((l) => l.includes('reconnecting in 0 s')));
    expect(logs2.some((l) => l.includes('reconnecting in 1 s'))).toBe(false);
    api.upgradeStatus = null;
    await until(() => c2.connected, 4000);
    c2.stop();
    await done2;
  });

  it('gives every process its own instance id, so two machines on one identity are told apart', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    expect(new RunnerConnection(cfg(), id).instanceId).not.toBe(
      new RunnerConnection(cfg(), id).instanceId
    );
  });
});

describe('review fixes', () => {
  it('reads Retry-After as seconds or an HTTP-date', () => {
    const now = Date.parse('2026-12-15T12:00:00Z');
    expect(retryAfterMs('30', now)).toBe(30_000);
    expect(retryAfterMs('Tue, 15 Dec 2026 12:05:00 GMT', now)).toBe(300_000);
    expect(retryAfterMs('Tue, 15 Dec 2026 11:00:00 GMT', now)).toBe(0);
    expect(retryAfterMs('soon', now)).toBeNull();
    expect(retryAfterMs(undefined, now)).toBeNull();
  });

  it('gives up on a server that accepts the socket but never signs it in, and reconnects', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    api.silent = true;
    const c = new RunnerConnection(cfg(), id, { ...fast, signInMs: 100 });
    const done = c.start();
    await until(() => api.sockets.length >= 2);
    api.silent = false;
    await until(() => c.connected);
    c.stop();
    await done;
  });

  it('ignores frames that are JSON but not messages', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const c = new RunnerConnection(cfg(), id, fast);
    const done = c.start();
    await until(() => c.connected);
    for (const f of ['null', '5', '[1]', '"x"', '{']) api.sockets[0].send(f);
    api.sockets[0].send(JSON.stringify({ type: 'offer', runId: 'r', epoch: 1 }));
    await until(() => api.frames.some((f) => f.type === 'decline'));
    expect(c.connected).toBe(true);
    c.stop();
    await done;
  });

  it('checks the data folder is writable before spending the token', async () => {
    const parent = await mkdtemp(join(tmpdir(), 'ro-'));
    await chmod(parent, 0o500);
    try {
      await expect(
        loadOrEnroll({ ...cfg({ RUNNER_ENROLL_TOKEN: 't' }), dataDir: join(parent, 'data') })
      ).rejects.toMatchObject({
        fatal: true,
        message: expect.stringContaining('token was not used'),
      });
      expect(api.enrolls).toHaveLength(0);
    } finally {
      await chmod(parent, 0o700);
    }
  });

  it('marks a revoke as permanent and records it; an Access redirect is not permanent', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const c = new RunnerConnection(cfg(), id, fast);
    const done = c.start();
    await until(() => c.connected);
    api.sockets[0].close(4403, 'runner revoked');
    const end = await done;
    expect(end).toMatchObject({ permanent: true });
    await markStopped(dir, id, end.reason);
    expect(await readStopped(dir)).toMatchObject({
      reason: expect.stringContaining('revoked'),
      runnerId: id.runnerId,
    });
    // a damaged record, or one about another runner, is ignored rather than parking the runner
    const logs: string[] = [];
    await writeFile(join(dir, 'stopped.json'), 'null');
    expect(await readStopped(dir, (m) => logs.push(m))).toBeNull();
    await markStopped(dir, { apiUrl: id.apiUrl, runnerId: 'someone-else' }, 'x');
    expect(await readStopped(dir, (m) => logs.push(m))).toBeNull();
    expect(logs).toHaveLength(2);
    // the record is written without following a planted link
    const target = join(await mkdtemp(join(tmpdir(), 'elsewhere-')), 'f');
    await writeFile(target, 'keep');
    await rm(join(dir, 'stopped.json'));
    await symlink(target, join(dir, 'stopped.json'));
    await markStopped(dir, id, 'revoked');
    expect(await readFile(target, 'utf8')).toBe('keep');
    api.upgradeStatus = 302;
    expect(await new RunnerConnection(cfg(), id, fast).start()).toMatchObject({ permanent: false });
    // a plain HTTP 401/404 could be a proxy's: retried slowly in the process, never an exit (Docker would loop it)
    for (const status of [401, 404]) {
      api.upgradeStatus = status;
      const logs: string[] = [];
      const c404 = new RunnerConnection(cfg(), id, {
        ...fast,
        backoff: { baseMs: 20, maxMs: 50, slowMs: 1500 },
        log: (m) => logs.push(m),
      });
      const done404 = c404.start();
      await until(() => logs.some((l) => l.includes('reconnecting in 2 s'))); // slowMs, not the 20 ms backoff
      expect(logs.some((l) => l.includes(`doesn't know this runner (${status})`))).toBe(true);
      api.upgradeStatus = null;
      await until(() => c404.connected, 4000);
      c404.stop();
      expect(await done404).toBeNull();
    }
    // a well-formed record still parks the runner when identity.json is there but damaged
    const parked = await mkdtemp(join(tmpdir(), 'parked-'));
    await markStopped(parked, id, 'runner revoked');
    await writeFile(join(parked, 'identity.json'), '{broken');
    expect(await readStopped(parked)).toMatchObject({ reason: 'runner revoked' });
    for (const content of [JSON.stringify({ v: 1 }), 'null', '42', '[]']) {
      await writeFile(join(parked, 'identity.json'), content);
      expect(await readStopped(parked)).toMatchObject({ reason: 'runner revoked' });
    }
    // an I/O error reading the identity is thrown, never taken as damage (it may pass)
    await rm(join(parked, 'identity.json'));
    await mkdir(join(parked, 'identity.json')); // EISDIR
    await expect(readStopped(parked)).rejects.toThrow();
    await rm(join(parked, 'identity.json'), { recursive: true });
    // but not when there is no identity at all, or when the record itself is damaged
    expect(await readStopped(parked)).toBeNull();
    await writeFile(join(parked, 'identity.json'), '{broken');
    await writeFile(join(parked, 'stopped.json'), '{"reason":1}');
    expect(await readStopped(parked)).toBeNull();
    expect(await readStopped(await mkdtemp(join(tmpdir(), 'none-')))).toBeNull();
  });

  it("never parks a runner on an earlier runner's stop record once its identity is damaged", async () => {
    // runner A is revoked; the operator removes only identity.json and enrolls B on the same volume
    const a = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 'tok-a' }));
    await markStopped(dir, a, 'runner revoked');
    await rm(identityPath(dir));
    expect(await readStopped(dir, () => {}, api.url)).toBeNull(); // no identity: record ignored
    await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 'tok-b' }));
    await expect(stat(join(dir, 'stopped.json'))).rejects.toMatchObject({ code: 'ENOENT' }); // enrolling cleared it
    // B's identity is damaged later: nothing parks it, so it exits on the damaged file
    await writeFile(identityPath(dir), '{broken');
    expect(await readStopped(dir, () => {}, api.url)).toBeNull();

    // a record left for another API (an older RUNNER_API_URL) is ignored with a damaged identity
    await markStopped(
      dir,
      { apiUrl: 'https://old.example', runnerId: a.runnerId },
      'runner revoked'
    );
    const logs: string[] = [];
    expect(await readStopped(dir, (m) => logs.push(m), api.url)).toBeNull();
    expect(logs.some((l) => l.includes('ignoring'))).toBe(true);
    // one for this API is still honoured
    await markStopped(dir, a, 'runner revoked');
    expect(await readStopped(dir, () => {}, api.url)).toMatchObject({ reason: 'runner revoked' });
  });
});
