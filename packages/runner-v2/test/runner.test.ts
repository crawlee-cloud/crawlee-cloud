import { chmod, mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { loadConfig, type RunnerConfig } from '../src/config.js';
import { RunnerConnection, retryAfterMs } from '../src/connection.js';
import type { RunManager } from '../src/runManager.js';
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
      // the patterns as set on the machine, so the account can see what this runner may run
      allowedImages: ['crawlee-cloud/actor-*'],
      // the API sends upstream proxy mode only to runners that advertise the gateway
      capabilities: { proxyGateway: true, apifyProxy: true, metamorph: true, reboot: true },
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

describe('drain', () => {
  const fakeRuns = () => {
    let release!: () => void;
    let draining = false;
    const runs = {
      draining: () => draining,
      setDraining: (on: boolean) => (draining = on),
      idle: () => new Promise<void>((r) => (release = r)),
      release: () => release(),
      capacity: () => ({ slots: draining ? 0 : 1, memoryMb: 1024 }),
      leases: () => [],
      renewed: () => {},
      resync: () => {},
      setSender: () => {},
      setOptionalSender: () => {},
      setLink: () => {},
      onLinkDown: () => {},
      onUploadFrame: () => {},
    };
    return runs;
  };

  it('sends no `drained` for a drain called off by `resume`, and one for a repeated drain', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const runs = fakeRuns();
    const conn = new RunnerConnection(cfg(), id, {
      ...fast,
      runs: runs as unknown as ConstructorParameters<typeof RunnerConnection>[2]['runs'],
    });
    const done = conn.start();
    await until(() => conn.connected);
    const drained = () => api.frames.filter((f) => f.type === 'drained').length;
    const sock = api.sockets[0];

    sock.send(JSON.stringify({ type: 'drain' }));
    await until(() => runs.draining());
    const first = runs.release;
    sock.send(JSON.stringify({ type: 'resume' }));
    await until(() => !runs.draining());
    first();
    await new Promise((r) => setTimeout(r, 50));
    expect(drained()).toBe(0);

    sock.send(JSON.stringify({ type: 'drain' }));
    await until(() => runs.draining());
    const a = runs.release;
    sock.send(JSON.stringify({ type: 'drain' }));
    await new Promise((r) => setTimeout(r, 30));
    const b = runs.release;
    a();
    b();
    await until(() => drained() === 1);
    await new Promise((r) => setTimeout(r, 50));
    expect(drained()).toBe(1);
    conn.stop();
    await done;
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

  it('drops a socket that goes silent (no pongs) and reconnects, but keeps a healthy one', async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const logs: string[] = [];
    const c = new RunnerConnection(cfg(), id, {
      ...fast,
      silenceMs: 150,
      log: (m) => logs.push(m),
    });
    const done = c.start();
    await until(() => c.connected);
    // pongs keep arriving: well past the silence limit, still the first socket
    await new Promise((r) => setTimeout(r, 400));
    expect(api.sockets).toHaveLength(1);
    expect(logs.some((l) => l.includes('no frame'))).toBe(false);
    // replies stop (a half-open path): the runner gives up on the socket and connects again
    api.mute = true;
    await until(() => logs.some((l) => l.includes('no frame from the API')));
    api.mute = false;
    await until(() => api.sockets.length === 2 && c.connected);
    c.stop();
    expect(await done).toBeNull();
  });

  it('retries the same token on a rate limit or a plan limit, and stops only on a spent token', async () => {
    const tok = cfg({ RUNNER_ENROLL_TOKEN: 't' });
    api.enrollStatus = 429;
    api.enrollError = { type: 'rate-limit-exceeded', message: 'Too many enrollment attempts.' };
    api.enrollRetryAfter = '1'; // clamped up to 5 s, so a server can't make it hammer
    await expect(loadOrEnroll(tok)).rejects.toMatchObject({ fatal: false, retryMs: 5_000 });
    api.enrollRetryAfter = '86400'; // and down to 5 minutes
    await expect(loadOrEnroll(tok)).rejects.toMatchObject({ fatal: false, retryMs: 300_000 });
    api.enrollRetryAfter = null;
    await expect(loadOrEnroll(tok)).rejects.toMatchObject({ fatal: false, retryMs: 60_000 });

    api.enrollStatus = 403;
    api.enrollError = {
      type: 'plan-limit-reached',
      message: 'A free workspace can have 1 runner.',
    };
    const plan = await loadOrEnroll(tok).catch((e: unknown) => e as EnrollError);
    expect(plan).toMatchObject({ fatal: false, retryMs: 300_000 });
    expect(plan.message).toContain('stays valid');
    expect(plan.message).not.toContain('Make a new token');

    // any other refusal still asks for a new token
    api.enrollError = { type: 'insufficient-permissions', message: 'No.' };
    await expect(loadOrEnroll(tok)).rejects.toMatchObject({
      fatal: true,
      message: expect.stringContaining('Make a new token'),
    });
    api.enrollStatus = 401;
    api.enrollError = { type: 'token-invalid', message: 'The enrollment token is invalid.' };
    await expect(loadOrEnroll(tok)).rejects.toMatchObject({ fatal: true });
    expect(api.enrolls).toHaveLength(6); // every try sent the same token, none was spent
    expect(new Set(api.enrolls.map((e) => e.token))).toEqual(new Set(['t']));
  });

  it('a lost 201 is retried with the keys saved before the token went out, and gets the same runner', async () => {
    api.spendTokens = true;
    const tok = cfg({ RUNNER_ENROLL_TOKEN: 'tok-a' });
    // the API commits the enrollment, then the answer is lost (a reset on the way back)
    const lost = (async (u: string, init: RequestInit) => {
      await fetch(u, init);
      throw new Error('socket hang up');
    }) as typeof fetch;
    await expect(loadOrEnroll(tok, lost)).rejects.toMatchObject({ fatal: false });
    const pending = join(dir, 'enroll-pending.json');
    expect((await stat(pending)).mode & 0o777).toBe(0o600);
    expect(await readFile(pending, 'utf8')).not.toContain('tok-a'); // only the token's hash
    // the retry sends the same keys: the API replays the same runner instead of refusing the spent token
    const id = await loadOrEnroll(tok);
    expect(id.runnerId).toBe('r1');
    expect(api.enrolls).toHaveLength(2);
    expect(api.enrolls[1].signingKey).toBe(api.enrolls[0].signingKey);
    expect(api.enrolls[1].encryptionKey).toBe(api.enrolls[0].encryptionKey);
    await expect(stat(pending)).rejects.toMatchObject({ code: 'ENOENT' }); // the keys moved to identity.json
    // and the identity works: it signs in
    const c = new RunnerConnection(cfg(), id, fast);
    const done = c.start();
    await until(() => c.connected);
    c.stop();
    await done;
  });

  it('pending keys are only reused for the same token and API', async () => {
    api.spendTokens = true;
    const lost = (async (u: string, init: RequestInit) => {
      await fetch(u, init);
      throw new Error('reset');
    }) as typeof fetch;
    await expect(loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 'tok-a' }), lost)).rejects.toMatchObject({
      fatal: false,
    });
    // a new token: new keys (it enrolls a new runner)
    const b = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 'tok-b' }));
    expect(api.enrolls[1].signingKey).not.toBe(api.enrolls[0].signingKey);
    expect(b.runnerId).toBe('r2');
    // a pending file that can't be read is left alone and retried later (it may hold the keys the API has)
    if (process.getuid?.() !== 0) {
      await writeFile(join(dir, 'enroll-pending.json'), 'keep');
      await chmod(join(dir, 'enroll-pending.json'), 0o000);
      await rm(identityPath(dir));
      await expect(loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 'tok-a' }))).rejects.toMatchObject({
        fatal: false,
        message: expect.stringContaining("Can't read"),
      });
      await chmod(join(dir, 'enroll-pending.json'), 0o600);
      expect(await readFile(join(dir, 'enroll-pending.json'), 'utf8')).toBe('keep');
    }
    // a damaged pending file is replaced, and the spent token with other keys is refused as before
    await rm(identityPath(dir), { force: true });
    await writeFile(join(dir, 'enroll-pending.json'), '{broken');
    await expect(loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 'tok-a' }))).rejects.toMatchObject({
      fatal: true,
      message: expect.stringContaining('Make a new token'),
    });
  });
});

describe('optional host features', () => {
  /** A run manager stand-in: records the optional sender the connection hands it. */
  const stubRuns = () => {
    const st = {
      optional: ((_f: string, _m: Record<string, unknown>) => {}) as (
        f: string,
        m: Record<string, unknown>
      ) => void,
    };
    const runs = {
      setSender: () => {},
      setLink: () => {},
      setOptionalSender: (fn: (f: string, m: Record<string, unknown>) => void) =>
        (st.optional = fn),
      capacity: () => ({ slots: 1, memoryMb: 1024 }),
      leases: () => [],
      renewed: () => {},
      resync: () => {},
      onLinkDown: () => {},
      onUploadFrame: () => {},
    };
    return { st, runs: runs as unknown as RunManager };
  };
  const connect = async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const { st, runs } = stubRuns();
    const conn = new RunnerConnection(cfg(), id, { ...fast, runs });
    const done = conn.start();
    await until(() => conn.connected);
    return { conn, done, st };
  };
  const frame = { type: 'pull_report', runId: 'r', epoch: 1 };

  it('without features in welcome, canSend is false and an optional frame is dropped', async () => {
    const { conn, done, st } = await connect();
    expect(conn.canSend('pull_report')).toBe(false);
    st.optional('pull_report', frame);
    conn.sendOptional('pull_report', frame);
    await new Promise((r) => setTimeout(r, 60));
    expect(api.frames.some((f) => f.type === 'pull_report')).toBe(false);
    conn.stop();
    await done;
  });

  it('sends an optional frame once the host lists its feature', async () => {
    api.welcomeFeatures = ['pull_report', 'something_newer'];
    const { conn, done, st } = await connect();
    expect(conn.canSend('pull_report')).toBe(true);
    st.optional('pull_report', frame);
    await until(() => api.frames.some((f) => f.type === 'pull_report'));
    // a feature the host did not list stays off
    st.optional('other', { type: 'other' });
    await new Promise((r) => setTimeout(r, 40));
    expect(api.frames.some((f) => f.type === 'other')).toBe(false);
    conn.stop();
    await done;
  });

  it('reads features again on every connection', async () => {
    api.welcomeFeatures = ['pull_report'];
    const { conn, done } = await connect();
    expect(conn.canSend('pull_report')).toBe(true);
    api.welcomeFeatures = undefined;
    api.sockets[0].close(1012, 'restart');
    await until(() => !conn.connected);
    expect(conn.canSend('pull_report')).toBe(false); // off the moment the socket is gone
    await until(() => conn.connected);
    expect(conn.canSend('pull_report')).toBe(false);
    api.frames.length = 0;
    conn.sendOptional('pull_report', frame);
    await new Promise((r) => setTimeout(r, 40));
    expect(api.frames.some((f) => f.type === 'pull_report')).toBe(false);
    conn.stop();
    await done;
  });

  it.each([
    ['nope'],
    [{ a: 1 }],
    [[1, 2]],
    [Array.from({ length: 65 }, (_, i) => `f${i}`)],
    [null],
  ])('a malformed features field (%j) is ignored and the connection stays up', async (bad) => {
    api.welcomeFeatures = bad;
    const { conn, done } = await connect();
    expect(conn.canSend('pull_report')).toBe(false);
    await until(() => api.frames.some((f) => f.type === 'ping'));
    expect(conn.connected).toBe(true);
    conn.stop();
    await done;
  });
});

describe('segment frames through a real connection', () => {
  const rig = async () => {
    const id = await loadOrEnroll(cfg({ RUNNER_ENROLL_TOKEN: 't' }));
    const got: Array<Record<string, unknown>> = [];
    const st = { link: null as null | { canSend?: (f: string) => boolean }, down: 0 };
    const logs: string[] = [];
    const runs = {
      setSender: () => {},
      setLink: (l: { canSend?: (f: string) => boolean }) => (st.link = l),
      setOptionalSender: () => {},
      capacity: () => ({ slots: 1, memoryMb: 1024 }),
      leases: () => [],
      renewed: () => {},
      resync: () => {},
      onBackpressure: () => {},
      onLinkDown: () => st.down++,
      onUploadFrame: (m: Record<string, unknown>) => got.push(m),
    };
    const conn = new RunnerConnection(cfg(), id, {
      ...fast,
      runs: runs as unknown as RunManager,
      log: (m) => logs.push(m),
    });
    const done = conn.start();
    await until(() => conn.connected);
    return { conn, done, got, st, logs };
  };

  it('segment_upload_url and segment_reported reach onUploadFrame', async () => {
    const { conn, done, got } = await rig();
    api.sockets[0].send(JSON.stringify({ type: 'segment_upload_url', runId: 'r', seq: 1 }));
    api.sockets[0].send(JSON.stringify({ type: 'segment_reported', runId: 'r', seq: 1 }));
    await until(() => got.length === 2);
    expect(got.map((m) => m.type)).toEqual(['segment_upload_url', 'segment_reported']);
    conn.stop();
    await done;
  });

  it('an error frame with a runId and seq is routed and only its code is logged', async () => {
    const { conn, done, got, logs } = await rig();
    api.sockets[0].send(
      JSON.stringify({
        type: 'error',
        code: 'grant_expired',
        runId: 'r',
        seq: 5,
        message: 'https://secret.example/put?sig=abc',
      })
    );
    api.sockets[0].send(
      JSON.stringify({ type: 'error', code: 'Bad Code!/x', runId: 'r', seq: 6, message: 'm' })
    );
    await until(() => got.length === 2);
    expect(logs).toContain('API error: grant_expired');
    expect(logs).toContain('API error: invalid');
    expect(logs.join('\n')).not.toContain('secret.example');
    expect(logs.join('\n')).not.toContain('Bad Code');
    conn.stop();
    await done;
  });

  it('an error frame without a seq is not routed', async () => {
    const { conn, done, got, logs } = await rig();
    api.sockets[0].send(JSON.stringify({ type: 'error', code: 'oops', message: 'x' }));
    await until(() => logs.some((l) => l.startsWith('API error: oops')));
    expect(got).toHaveLength(0);
    conn.stop();
    await done;
  });

  it('the link reports canSend from the welcome and drops it on a welcome without the feature', async () => {
    api.welcomeFeatures = ['segment_upload'];
    const { conn, done, st } = await rig();
    expect(st.link?.canSend?.('segment_upload')).toBe(true);
    api.welcomeFeatures = undefined;
    api.sockets[0].close(1012, 'restart');
    await until(() => !conn.connected);
    await until(() => conn.connected);
    expect(st.link?.canSend?.('segment_upload')).toBe(false);
    conn.stop();
    await done;
  });

  it('onLinkDown is called when the socket drops', async () => {
    const { conn, done, st } = await rig();
    expect(st.down).toBe(0);
    api.sockets[0].close(1012, 'restart');
    await until(() => st.down === 1);
    conn.stop();
    await done;
  });
});
