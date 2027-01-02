/**
 * `crc login` unit tests: fetch is stubbed, prompts are mocked, and the
 * config file lives in a scratch HOME (see command-harness.ts).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import { captureOutput, cleanupScratch, exitCodeOf, scratchHome } from './command-harness.js';

const prompts = vi.hoisted(() => ({ input: vi.fn(), password: vi.fn() }));
vi.mock('@inquirer/prompts', () => prompts);

const TOKEN = 'login-test-token-SECRET-1234';

interface Route {
  status: number;
  body?: unknown;
}

/** Stub fetch with one answer per path; records every call. */
function stubFetch(routes: Record<string, Route>) {
  const calls: { url: string; auth?: string }[] = [];
  const spy = vi.spyOn(globalThis, 'fetch').mockImplementation((input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    const headers = (init?.headers ?? {}) as Record<string, string>;
    calls.push({ url, auth: headers.Authorization });
    const route = routes[new URL(url).pathname];
    if (!route) return Promise.reject(new TypeError('fetch failed'));
    return Promise.resolve(
      new Response(JSON.stringify(route.body ?? {}), {
        status: route.status,
        headers: { 'content-type': 'application/json' },
      })
    );
  });
  return { calls, spy };
}

async function login(args: string[]) {
  const { loginCommand } = await import('../src/commands/login.js');
  return exitCodeOf(() => loginCommand.parseAsync(args, { from: 'user' }));
}

let home: string;
const configFile = () => path.join(home, '.crawlee-cloud', 'config.json');

beforeEach(async () => {
  home = await scratchHome();
  delete process.env.CRAWLEE_CLOUD_PROFILE;
  delete process.env.CRAWLEE_CLOUD_API_URL;
  delete process.env.CRAWLEE_CLOUD_TOKEN;
  prompts.input.mockReset();
  prompts.password.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupScratch();
});

describe('crc login', () => {
  it('checks /health and /v2/auth/me, then saves the profile and makes it active', async () => {
    const out = captureOutput();
    const { calls } = stubFetch({
      '/health': { status: 200, body: { status: 'ok', version: '9.8.7' } },
      '/v2/auth/me': { status: 200, body: { data: { email: 'me@example.com' } } },
    });

    const code = await login(['--url', 'http://api.test:1234', '--token', TOKEN, '-p', 'staging']);

    expect(code).toBeUndefined();
    expect(calls.map((c) => c.url)).toEqual([
      'http://api.test:1234/health',
      'http://api.test:1234/v2/auth/me',
    ]);
    expect(calls[1]?.auth).toBe(`Bearer ${TOKEN}`);
    expect(prompts.input).not.toHaveBeenCalled();
    expect(prompts.password).not.toHaveBeenCalled();

    const saved = await fs.readJson(configFile());
    expect(saved.activeProfile).toBe('staging');
    expect(saved.profiles.staging).toMatchObject({
      apiBaseUrl: 'http://api.test:1234',
      token: TOKEN,
    });

    const text = out.text();
    expect(text).toContain('Connected to Crawlee Cloud v9.8.7');
    expect(text).toContain('Authenticated as: me@example.com');
    expect(text).toContain('Saved to profile "staging"');
    expect(text).not.toContain(TOKEN);
  });

  it('prompts for the URL (defaulting to the saved one) and the token when no flags are given', async () => {
    captureOutput();
    stubFetch({
      '/health': { status: 200, body: { status: 'ok' } },
      '/v2/auth/me': { status: 200, body: { data: { email: 'p@example.com' } } },
    });
    prompts.input.mockResolvedValue('http://prompted.test');
    prompts.password.mockResolvedValue(TOKEN);

    expect(await login([])).toBeUndefined();

    expect(prompts.input).toHaveBeenCalledWith(
      expect.objectContaining({ default: 'http://localhost:3000' })
    );
    expect(prompts.password).toHaveBeenCalledWith(expect.objectContaining({ mask: '*' }));
    const saved = await fs.readJson(configFile());
    expect(saved.activeProfile).toBe('default');
    expect(saved.profiles.default).toMatchObject({
      apiBaseUrl: 'http://prompted.test',
      token: TOKEN,
    });
  });

  it.each([401, 403])('rejects a token answered with %i and saves nothing', async (status) => {
    const out = captureOutput();
    stubFetch({
      '/health': { status: 200, body: { status: 'ok' } },
      '/v2/auth/me': { status },
    });

    expect(await login(['--url', 'http://api.test', '--token', TOKEN])).toBe(1);

    expect(out.text()).toContain('Invalid token');
    expect(out.text()).toContain('Settings → API Keys');
    expect(await fs.pathExists(configFile())).toBe(false);
  });

  it('fails on another auth error without the token hint', async () => {
    const out = captureOutput();
    stubFetch({
      '/health': { status: 200, body: { status: 'ok' } },
      '/v2/auth/me': { status: 500 },
    });

    expect(await login(['--url', 'http://api.test', '--token', TOKEN])).toBe(1);

    expect(out.text()).toContain('Authentication failed: 500');
    expect(out.text()).toContain('Make sure the platform is running at http://api.test');
    expect(await fs.pathExists(configFile())).toBe(false);
  });

  it('fails when the server is unhealthy or unreachable, before sending the token', async () => {
    const out = captureOutput();
    const { calls } = stubFetch({ '/health': { status: 503 } });

    expect(await login(['--url', 'http://api.test', '--token', TOKEN])).toBe(1);
    expect(out.text()).toContain('Server returned 503');
    expect(calls).toHaveLength(1);

    stubFetch({});
    expect(await login(['--url', 'http://down.test', '--token', TOKEN])).toBe(1);
    expect(out.text()).toContain('Make sure the platform is running at http://down.test');
    expect(await fs.pathExists(configFile())).toBe(false);
  });
});
