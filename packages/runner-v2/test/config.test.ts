import { describe, expect, it } from 'vitest';
import { isAllowed, parseAllowedImages, repositoryOf } from '../src/allowedImages.js';
import { ConfigError, loadConfig } from '../src/config.js';

const base = { RUNNER_API_URL: 'https://api.example.com', RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*' };

describe('config', () => {
  it('needs an API URL, defaults to /data and needs no Access headers', () => {
    expect(() => loadConfig({ RUNNER_ALLOWED_IMAGES: 'x/*' })).toThrow(
      /RUNNER_API_URL is required/
    );
    const c = loadConfig({ ...base, RUNNER_MEMORY_MB: '2048' });
    expect(c).toMatchObject({
      apiUrl: 'https://api.example.com',
      dataDir: '/data',
      enrollToken: null,
      accessHeaders: {},
      memoryMb: 2048,
    });
  });
  it('refuses plain http except to this machine, a path, half an Access pair and a missing allow-list', () => {
    expect(() => loadConfig({ ...base, RUNNER_API_URL: 'http://api.example.com' })).toThrow(
      ConfigError
    );
    expect(loadConfig({ ...base, RUNNER_API_URL: 'http://127.0.0.1:8787/' }).apiUrl).toBe(
      'http://127.0.0.1:8787'
    );
    expect(() => loadConfig({ ...base, RUNNER_API_URL: 'https://api.example.com/v2' })).toThrow(
      /without a path/
    );
    expect(() => loadConfig({ ...base, CF_ACCESS_CLIENT_ID: 'x' })).toThrow(/both/);
    expect(() => loadConfig({ RUNNER_API_URL: 'https://api.example.com' })).toThrow(
      /RUNNER_ALLOWED_IMAGES is required/
    );
    expect(
      loadConfig({ ...base, CF_ACCESS_CLIENT_ID: 'i', CF_ACCESS_CLIENT_SECRET: 's' }).accessHeaders
    ).toEqual({ 'CF-Access-Client-Id': 'i', 'CF-Access-Client-Secret': 's' });
  });
});

describe('allowed images', () => {
  const p = parseAllowedImages('ghcr.io/acme/*, crawlee-cloud/actor-*,docker.io/library/node');
  it('matches the repository, ignoring tag and digest, for registry and local images', () => {
    expect(repositoryOf('localhost:5000/x/y:1.0')).toBe('localhost:5000/x/y');
    expect(repositoryOf('ghcr.io/a/b@sha256:abc')).toBe('ghcr.io/a/b');
    expect(isAllowed('ghcr.io/acme/scraper:1.0', p)).toBe(true);
    expect(isAllowed('ghcr.io/acme/team/scraper@sha256:' + 'a'.repeat(64), p)).toBe(true);
    expect(isAllowed('crawlee-cloud/actor-shop:latest', p)).toBe(true);
    expect(isAllowed('docker.io/library/node:22', p)).toBe(true);
    expect(isAllowed('ghcr.io/evil/scraper:1', p)).toBe(false);
    expect(isAllowed('crawlee-cloud/other:1', p)).toBe(false);
    expect(isAllowed('ghcr.io/acme', p)).toBe(false);
  });
  it('refuses a bare * and junk', () => {
    expect(() => parseAllowedImages('*')).toThrow(/can't be/);
    expect(() => parseAllowedImages('ghcr.io/a b')).toThrow(/invalid/);
    expect(() => parseAllowedImages(' , ')).toThrow(/no images/);
  });
});
