/**
 * `crc migrate` end-to-end against the real dev API as the source.
 *
 * The target is a small recording server (a second API instance is not
 * available in the dev stack), so this pins what the real API's list and
 * detail responses look like to the copier: an Actor created on the source
 * must arrive on the target as a POST /v2/acts, nothing is written without
 * --yes, and no token leaks. Skipped when the dev API is not reachable; CI
 * runs it with the API service up.
 */
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeAll, describe, expect, it } from 'vitest';
import { API_REACHABLE, TEST_API_URL, adminToken, makeIsolatedHome, runCli } from './setup.js';

describe.skipIf(!API_REACHABLE)('crc migrate (e2e)', () => {
  let token: string;
  const actorName = `migrate-e2e-${Date.now().toString(36)}`;

  beforeAll(async () => {
    token = await adminToken();
    const res = await fetch(`${TEST_API_URL}/v2/acts`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ name: actorName, title: 'Migrate e2e' }),
    });
    expect(res.status).toBeLessThan(300);
  });

  let dispose: (() => Promise<void>) | undefined;
  let closeTarget: (() => Promise<void>) | undefined;
  afterEach(async () => {
    await dispose?.();
    await closeTarget?.();
    dispose = closeTarget = undefined;
  });

  async function startTarget() {
    const writes: Array<{ method: string; path: string; body: string }> = [];
    const server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const p = new URL(req.url ?? '/', 'http://x').pathname;
        const method = req.method ?? 'GET';
        if (method !== 'GET') {
          writes.push({ method, path: p, body: Buffer.concat(chunks).toString('utf8') });
          res.writeHead(201, { 'content-type': 'application/json' });
          return res.end(JSON.stringify({ data: {} }));
        }
        res.writeHead(p === '/v2/actor-tasks' ? 404 : 200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ data: { items: [], total: 0, offset: 0, limit: 1000 } }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    closeTarget = () => new Promise<void>((r) => server.close(() => r()));
    return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, writes };
  }

  it('without --yes prints the plan, exits 2 and writes nothing', async () => {
    const { home, dispose: d } = await makeIsolatedHome();
    dispose = d;
    await runCli(['login', '--token', token, '--url', TEST_API_URL], { home });
    const target = await startTarget();
    const res = await runCli(['migrate', '--to', target.url, '--to-token', 'target-secret-token'], {
      home,
    });
    expect(res.code).toBe(2);
    expect(res.stderr).toContain('re-run with --yes to copy');
    expect(target.writes).toHaveLength(0);
  });

  it('with --yes copies the source Actor to the target and leaks no token', async () => {
    const { home, dispose: d } = await makeIsolatedHome();
    dispose = d;
    await runCli(['login', '--token', token, '--url', TEST_API_URL], { home });
    const target = await startTarget();
    const res = await runCli(
      ['migrate', '--to', target.url, '--to-token', 'target-secret-token', '--yes'],
      { home, timeoutMs: 60_000 }
    );
    expect(res.code).toBe(0);
    const created = target.writes.filter((w) => w.method === 'POST' && w.path === '/v2/acts');
    expect(created.map((w) => (JSON.parse(w.body) as { name: string }).name)).toContain(actorName);
    for (const t of [token, 'target-secret-token']) {
      expect(res.stdout).not.toContain(t);
      expect(res.stderr).not.toContain(t);
    }
  });
});
