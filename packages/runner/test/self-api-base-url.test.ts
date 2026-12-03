/**
 * Tests for the runner's self-referential API URL normalization
 * (selfApiBaseUrl) in queue.ts. The webhook SSRF guard that used to live
 * next to it is now safe-http.ts, covered by safe-http.test.ts.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

describe('selfApiBaseUrl', () => {
  const ORIGINAL_ENV = { ...process.env };

  beforeEach(() => {
    vi.resetModules();
    process.env = { ...ORIGINAL_ENV };
  });

  afterEach(() => {
    process.env = ORIGINAL_ENV;
  });

  async function selfUrlWith(apiBaseUrl: string): Promise<string> {
    process.env.API_BASE_URL = apiBaseUrl;
    const { selfApiBaseUrl } = await import('../src/queue.js');
    return selfApiBaseUrl();
  }

  it('collapses host.docker.internal back to localhost for the host-side runner', async () => {
    expect(await selfUrlWith('http://host.docker.internal:3000')).toBe('http://localhost:3000');
  });

  it('leaves ordinary deploy URLs untouched', async () => {
    expect(await selfUrlWith('https://api.example.com')).toBe('https://api.example.com');
  });

  it('does not rewrite host.docker.internal appearing mid-path', async () => {
    expect(await selfUrlWith('https://proxy.example.com/host.docker.internal')).toBe(
      'https://proxy.example.com/host.docker.internal'
    );
  });
});
