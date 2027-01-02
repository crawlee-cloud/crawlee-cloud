/**
 * What an install with v2 runners only needs from the API besides the host:
 * webhook delivery (webhooks/delivery.ts), automatic retries
 * (runner-v2/retry.ts), tag → digest resolution (runner-v2/image-resolve.ts)
 * and proxy credentials (runner-v2/proxy.ts). Fake database and HTTP; the
 * integration test runs them for real.
 */
import { createHash } from 'node:crypto';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const cfg = vi.hoisted(() => ({
  webhookAllowPrivateCidrs: '',
  imageRegistry: 'reg.example.com/acme',
  runnerV2InsecureRegistries: [] as string[],
  imageRegistryUser: 'bot',
  imageRegistryToken: 'tok',
  apifyProxyPassword: '',
  apifyProxyHostname: '',
  apifyProxyPort: 0,
}));
vi.mock('../src/config.js', () => ({ config: cfg }));
vi.mock('../src/db/index.js', () => ({ pool: {}, query: vi.fn() }));

import {
  attemptDelivery,
  processDueDeliveries,
  RETRY_DELAYS,
  payloadFor,
} from '../src/webhooks/delivery.js';
import { maybeRetryRun } from '../src/runner-v2/retry.js';
import {
  _clearImageResolveCache,
  ImageResolveError,
  resolveImageDigest,
  trustedRequest,
} from '../src/runner-v2/image-resolve.js';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolveSpecProxy } from '../src/runner-v2/proxy.js';
import { SafeRequestError, type SafeResponse } from '../src/lib/safe-http.js';

const res = (status: number, body = '', headers: Record<string, string> = {}): SafeResponse => ({
  status,
  ok: status >= 200 && status < 300,
  body,
  truncated: false,
  url: 'x',
  headers,
  privateTarget: false,
});

/** Answers by the first matching fragment; records calls. */
function fakeDb(answers: Array<[string, unknown[]]>) {
  const calls: Array<{ sql: string; params: unknown[] }> = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    calls.push({ sql, params });
    const hit = answers.find(([f]) => sql.includes(f));
    return { rows: hit ? hit[1] : [], rowCount: hit ? hit[1].length : 0 };
  });
  return { query, calls, connect: vi.fn(async () => ({ query, release: vi.fn() })) };
}

const runRow = {
  id: 'run1',
  actor_id: 'act1',
  user_id: 'u1',
  status: 'SUCCEEDED',
  started_at: new Date('2027-01-01T00:00:00Z'),
  finished_at: new Date('2027-01-01T00:00:10Z'),
  default_dataset_id: 'ds',
  default_key_value_store_id: 'kv',
  default_request_queue_id: 'rq',
  timeout_secs: 60,
  memory_mbytes: 512,
  build_id: null,
  build_number: null,
  exit_code: 0,
  stats_json: null,
};
const hook = {
  id: 'wh1',
  request_url: 'https://hooks.example.com/x',
  payload_template: null,
  headers: { 'X-Secret-Token': 'abcdefghijk' },
};

describe('webhook delivery', () => {
  it('builds the v1 runner payload from a run row', () => {
    const p = payloadFor(runRow, 'ACTOR.RUN.SUCCEEDED');
    expect(p).toMatchObject({
      eventType: 'ACTOR.RUN.SUCCEEDED',
      eventData: { actorId: 'act1', actorRunId: 'run1' },
      resource: { status: 'SUCCEEDED', exitCode: 0, stats: { runTimeSecs: 10 } },
    });
  });

  it('marks a 2xx DELIVERED with the redacted body it sent', async () => {
    const db = fakeDb([]);
    const send = vi.fn(async () => res(200, 'ok'));
    await attemptDelivery(db, 'd1', hook, runRow, 'ACTOR.RUN.SUCCEEDED', send);
    expect(send.mock.calls[0][1]).toMatchObject({
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Secret-Token': 'abcdefghijk' },
    });
    const upd = db.calls.find((c) => c.sql.includes("'DELIVERED'"));
    expect(upd.params.slice(1, 4)).toEqual([200, 'ok', 'd1']);
  });

  it('backs off on an HTTP error, fails at max attempts, and fails a forbidden URL at once', async () => {
    const db = fakeDb([['SELECT attempt_count', [{ attempt_count: 0, max_attempts: 5 }]]]);
    await attemptDelivery(
      db,
      'd1',
      hook,
      runRow,
      'E',
      vi.fn(async () => res(500, 'no'))
    );
    const retry = db.calls.find((c) => c.sql.includes('next_retry_at = NOW() + INTERVAL'));
    expect(retry.params).toEqual([1, expect.any(String), 500, 'no', RETRY_DELAYS[0], 'd1']);

    const last = fakeDb([['SELECT attempt_count', [{ attempt_count: 4, max_attempts: 5 }]]]);
    await attemptDelivery(
      last,
      'd1',
      hook,
      runRow,
      'E',
      vi.fn(async () => {
        throw new SafeRequestError('TIMEOUT');
      })
    );
    expect(
      last.calls.some((c) => c.sql.includes("SET status = 'FAILED', attempt_count = $1"))
    ).toBe(true);

    const blocked = fakeDb([]);
    await attemptDelivery(
      blocked,
      'd1',
      hook,
      runRow,
      'E',
      vi.fn(async () => {
        throw new SafeRequestError('BLOCKED');
      })
    );
    expect(blocked.calls.some((c) => c.sql.includes('attempt_count = attempt_count + 1'))).toBe(
      true
    );
  });

  it('claims due rows and fails those whose webhook or run is gone', async () => {
    const db = fakeDb([
      [
        'UPDATE webhook_deliveries\n     SET next_retry_at',
        [
          { id: 'd1', webhook_id: 'wh1', run_id: 'run1', event_type: 'E' },
          { id: 'd2', webhook_id: 'gone', run_id: 'run1', event_type: 'E' },
        ],
      ],
    ]);
    db.query.mockImplementation(async (sql: string, params: unknown[] = []) => {
      db.calls.push({ sql, params });
      if (sql.includes('SET next_retry_at = NOW() + INTERVAL'))
        return {
          rows: [
            { id: 'd1', webhook_id: 'wh1', run_id: 'run1', event_type: 'E' },
            { id: 'd2', webhook_id: 'gone', run_id: 'run1', event_type: 'E' },
            { id: 'd3', webhook_id: 'wh1', run_id: 'gone', event_type: 'E' },
          ],
          rowCount: 3,
        };
      if (sql.includes('FROM webhooks'))
        return { rows: params[0] === 'wh1' ? [hook] : [], rowCount: 1 };
      if (sql.includes('FROM runs'))
        return { rows: params[0] === 'run1' ? [runRow] : [], rowCount: 1 };
      return { rows: [], rowCount: 0 };
    });
    const send = vi.fn(async () => res(204));
    expect(await processDueDeliveries(db, send)).toBe(3);
    expect(send).toHaveBeenCalledTimes(1);
    expect(
      db.calls
        .filter((c) => c.sql.includes("SET status = 'FAILED', finished_at"))
        .map((c) => c.params[0])
    ).toEqual(['d2', 'd3']);
    // the claim is the runner's: FOR UPDATE SKIP LOCKED, pushed forward in the same statement
    expect(db.calls[0].sql).toMatch(/FOR UPDATE SKIP LOCKED/);
  });
});

describe('maybeRetryRun', () => {
  const failed = {
    id: 'run1',
    actor_id: 'act1',
    status: 'FAILED',
    retry_count: 0,
    origin_run_id: null,
    default_dataset_id: 'ds',
    default_key_value_store_id: 'kv',
    default_request_queue_id: 'rq',
    timeout_secs: 60,
    memory_mbytes: 512,
  };

  it('retries under the actor policy with the one-clone lock', async () => {
    const db = fakeDb([
      ['FROM runs WHERE id', [failed]],
      ['FROM actors', [{ max_retries: 1, retry_delay_secs: 5 }]],
    ]);
    const id = await maybeRetryRun(db as never, 'run1');
    expect(id).toBeTruthy();
    const ins = db.calls.find((c) => c.sql.includes('INSERT INTO runs'));
    expect(ins.params.slice(8)).toEqual([1, 'run1', 5]);
    expect(db.calls.some((c) => c.sql.includes("hashtextextended('rerun:'"))).toBe(true);
  });

  it('does nothing past the policy, for a run that is not FAILED, or with a clone active', async () => {
    const none = fakeDb([
      ['FROM runs WHERE id', [failed]],
      ['FROM actors', [{ max_retries: 0, retry_delay_secs: 0 }]],
    ]);
    expect(await maybeRetryRun(none as never, 'run1')).toBeNull();
    const ok = fakeDb([['FROM runs WHERE id', [{ ...failed, status: 'SUCCEEDED' }]]]);
    expect(await maybeRetryRun(ok as never, 'run1')).toBeNull();
    const busy = fakeDb([
      ['FROM runs WHERE id', [failed]],
      ['FROM actors', [{ max_retries: 3, retry_delay_secs: 0 }]],
      ["status IN ('READY', 'RUNNING', 'ABORTING')", [{ '?column?': 1 }]],
    ]);
    expect(await maybeRetryRun(busy as never, 'run1')).toBeNull();
  });

  it('gives a lost run (an infrastructure failure) the platform floor', async () => {
    const db = fakeDb([
      ['FROM runs WHERE id', [failed]],
      ['FROM actors', [{ max_retries: 0, retry_delay_secs: 0 }]],
    ]);
    expect(await maybeRetryRun(db as never, 'run1', { infraFailure: true })).toBeTruthy();
    expect(db.calls.find((c) => c.sql.includes('INSERT INTO runs')).params[10]).toBe(60);
  });
});

describe('resolveImageDigest', () => {
  const D = `sha256:${'c'.repeat(64)}`;
  beforeEach(() => {
    _clearImageResolveCache();
    cfg.runnerV2InsecureRegistries = [];
  });

  it('reads Docker-Content-Digest, after the bearer token dance', async () => {
    const send = vi.fn(async (url: string, o?: { headers?: Record<string, string> }) => {
      if (url.startsWith('https://auth.example.com/token'))
        return res(200, JSON.stringify({ token: 'T' }));
      if (o?.headers?.Authorization === 'Bearer T')
        return res(200, '{}', { 'docker-content-digest': D });
      return res(401, '', {
        'www-authenticate':
          'Bearer realm="https://auth.example.com/token",service="reg",scope="repository:acme/a:pull"',
      });
    });
    expect(await resolveImageDigest('ghcr.io/acme/a:1', send as never)).toBe(D);
    expect(send.mock.calls[0][0]).toBe('https://ghcr.io/v2/acme/a/manifests/1');
    expect(send.mock.calls[1][0]).toContain('scope=repository%3Aacme%2Fa%3Apull');
    // ghcr.io is not IMAGE_REGISTRY: no credentials
    expect(send.mock.calls[0][1].headers).not.toHaveProperty('Authorization');
    // cached
    await resolveImageDigest('ghcr.io/acme/a:1', send);
    expect(send).toHaveBeenCalledTimes(3);
  });

  it('sends IMAGE_REGISTRY credentials only there, hashes the body without a digest header, and uses http for an insecure registry', async () => {
    const body = '{"schemaVersion":2}';
    const send = vi.fn(async () => res(200, body));
    const d = await resolveImageDigest('reg.example.com/acme/actor-x', send);
    expect(d).toBe(`sha256:${createHash('sha256').update(body).digest('hex')}`);
    expect(send.mock.calls[0][0]).toBe('https://reg.example.com/v2/acme/actor-x/manifests/latest');
    expect(
      (send.mock.calls[0][1] as { headers: Record<string, string> }).headers.Authorization
    ).toMatch(/^Basic /);

    cfg.runnerV2InsecureRegistries = ['localhost:5000'];
    await resolveImageDigest('localhost:5000/a:2', send);
    expect(send.mock.calls[1][0]).toBe('http://localhost:5000/v2/a/manifests/2');
    await resolveImageDigest('acme/a:3', send);
    expect(send.mock.calls[2][0]).toBe('https://registry-1.docker.io/v2/acme/a/manifests/3');
  });

  it('fails clearly for a missing image, an error answer or an unreachable registry', async () => {
    await expect(
      resolveImageDigest('ghcr.io/a/b:1', vi.fn(async () => res(404)) as never)
    ).rejects.toThrow(/not found/);
    await expect(
      resolveImageDigest('ghcr.io/a/c:1', vi.fn(async () => res(500)) as never)
    ).rejects.toThrow(/answered 500/);
    await expect(
      resolveImageDigest(
        'ghcr.io/a/d:1',
        vi.fn(async () => {
          throw new SafeRequestError('BLOCKED');
        }) as never
      )
    ).rejects.toBeInstanceOf(ImageResolveError);
    await expect(resolveImageDigest('NOT VALID', vi.fn() as never)).rejects.toThrow(/not a valid/);
    expect(await resolveImageDigest(`ghcr.io/a/e@${D}`, vi.fn() as never)).toBe(D);
  });
});

describe('trustedRequest (an operator registry, on localhost here)', () => {
  it('returns status, headers and a capped body, and maps a dead host to NETWORK', async () => {
    const srv = createServer((_q, r) =>
      r.writeHead(200, { 'Docker-Content-Digest': 'x' }).end('abcdef')
    );
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()));
    const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/v2/a/manifests/1`;
    const r = await trustedRequest(url, { maxResponseBytes: 3 });
    expect(r).toMatchObject({ status: 200, ok: true, body: 'abc', truncated: true });
    expect(r.headers['docker-content-digest']).toBe('x');
    srv.close();
    await expect(trustedRequest('http://127.0.0.1:1/x')).rejects.toMatchObject({
      reason: 'NETWORK',
    });
  });

  it('is what resolveImageDigest uses for an insecure registry', async () => {
    const D = `sha256:${'e'.repeat(64)}`;
    const srv = createServer((_q, r) => r.writeHead(200, { 'Docker-Content-Digest': D }).end('{}'));
    await new Promise<void>((ok) => srv.listen(0, '127.0.0.1', () => ok()));
    const host = `127.0.0.1:${(srv.address() as AddressInfo).port}`;
    cfg.runnerV2InsecureRegistries = [host];
    _clearImageResolveCache();
    expect(await resolveImageDigest(`${host}/acme/a:1`)).toBe(D);
    cfg.runnerV2InsecureRegistries = [];
    srv.close();
  });
});

describe('resolveSpecProxy', () => {
  const dec = (s: string) => {
    if (s === 'bad') throw new Error('rotated');
    return s.replace('enc:', '');
  };

  it('walks actor, user, platform; skips an undecryptable tier', async () => {
    const actor = fakeDb([['FROM actors', [{ proxy_password_encrypted: 'enc:actorpw' }]]]);
    expect(await resolveSpecProxy(actor, 'a', 'u', dec)).toEqual({
      proxy: { mode: 'apify', apifyPassword: 'actorpw' },
      source: 'actor',
    });
    const user = fakeDb([
      ['FROM actors', [{ proxy_password_encrypted: 'bad' }]],
      ['FROM users', [{ proxy_password_encrypted: 'enc:userpw' }]],
    ]);
    expect((await resolveSpecProxy(user, 'a', 'u', dec)).source).toBe('user');
    cfg.apifyProxyPassword = 'platformpw';
    cfg.apifyProxyHostname = 'proxy.example.com';
    cfg.apifyProxyPort = 9000;
    expect(await resolveSpecProxy(fakeDb([]), 'a', null, dec)).toEqual({
      proxy: {
        mode: 'apify',
        apifyPassword: 'platformpw',
        hostname: 'proxy.example.com',
        port: 9000,
      },
      source: 'platform',
    });
    cfg.apifyProxyPassword = 'has:colon';
    expect(await resolveSpecProxy(fakeDb([]), 'a', null, dec)).toEqual({
      proxy: null,
      source: 'none',
      unusable: 'platform',
    });
    cfg.apifyProxyPassword = '';
    expect(await resolveSpecProxy(fakeDb([]), 'a', null, dec)).toEqual({
      proxy: null,
      source: 'none',
    });
  });
});
