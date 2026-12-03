import { describe, expect, it, vi } from 'vitest';
import {
  isUnderPrefix,
  registryHost,
  resolveRegistryAuth,
  type RegistryAuthDeps,
} from '../src/registry-auth.js';

const b64 = (s: string) => Buffer.from(s).toString('base64');
const noEnv = { imageRegistry: '', imageRegistryUser: '', imageRegistryToken: '' };

function deps(
  config: object | null,
  over: Partial<RegistryAuthDeps> = {}
): RegistryAuthDeps & { warnings: string[] } {
  const warnings: string[] = [];
  return {
    env: noEnv,
    dockerConfigDir: '/cfg',
    readFile: vi.fn(async () => {
      if (config === null) throw new Error('ENOENT');
      return JSON.stringify(config);
    }),
    runHelper: vi.fn(async () => {
      throw new Error('credentials not found');
    }),
    warn: (m) => warnings.push(m),
    warnings,
    ...over,
  };
}

describe('registryHost', () => {
  it.each([
    ['ghcr.io/acme/actor:1', 'ghcr.io'],
    ['localhost:5000/actor', 'localhost:5000'],
    ['localhost/actor', 'localhost'],
    ['123.dkr.ecr.eu-west-1.amazonaws.com/actor@sha256:abc', '123.dkr.ecr.eu-west-1.amazonaws.com'],
    ['apify/actor-node:20', 'docker.io'],
    ['node:22', 'docker.io'],
    ['index.docker.io/library/node', 'docker.io'],
  ])('%s → %s', (image, host) => expect(registryHost(image)).toBe(host));
});

describe('isUnderPrefix', () => {
  it('accepts the prefix itself and paths below it', () => {
    expect(isUnderPrefix('ghcr.io/acme/actor-x:latest', 'ghcr.io/acme')).toBe(true);
    expect(isUnderPrefix('ghcr.io/acme/team/actor@sha256:abc', 'ghcr.io/acme/')).toBe(true);
    expect(isUnderPrefix('ghcr.io/acme:1', 'ghcr.io/acme')).toBe(true);
  });

  it('rejects look-alike names and other hosts that contain the prefix', () => {
    expect(isUnderPrefix('ghcr.io/acme-other/actor', 'ghcr.io/acme')).toBe(false);
    expect(isUnderPrefix('other.example/ghcr.io/acme/actor', 'ghcr.io/acme')).toBe(false);
    expect(isUnderPrefix('ghcr.io/acme/actor', '')).toBe(false);
  });
});

describe('resolveRegistryAuth', () => {
  const env = {
    imageRegistry: 'ghcr.io/acme',
    imageRegistryUser: 'bot',
    imageRegistryToken: 'env-token',
  };

  it('uses IMAGE_REGISTRY_* for images under IMAGE_REGISTRY, before Docker config', async () => {
    const d = deps({ auths: { 'ghcr.io': { auth: b64('other:pw') } } }, { env });
    expect(await resolveRegistryAuth('ghcr.io/acme/actor:1', d)).toEqual({
      username: 'bot',
      password: 'env-token',
      serveraddress: 'ghcr.io',
    });
  });

  it('never sends IMAGE_REGISTRY_* to an image outside the prefix', async () => {
    for (const image of ['other.example/ghcr.io/acme/x', 'ghcr.io/acme-other/x']) {
      expect(await resolveRegistryAuth(image, deps(null, { env }))).toBeUndefined();
    }
  });

  it('pulls from a second registry with its own credential (auths)', async () => {
    const d = deps({ auths: { 'registry.gitlab.com': { auth: b64('gl-user:gl:pass') } } }, { env });
    expect(await resolveRegistryAuth('registry.gitlab.com/team/actor', d)).toEqual({
      username: 'gl-user',
      password: 'gl:pass',
      serveraddress: 'registry.gitlab.com',
    });
  });

  it('runs the host-specific credential helper at pull time, every time', async () => {
    let n = 0;
    const runHelper = vi.fn(async () =>
      JSON.stringify({ Username: 'AWS', Secret: `ecr-token-${String(++n)}` })
    );
    const ecr = '123.dkr.ecr.eu-west-1.amazonaws.com';
    const d = deps({ credHelpers: { [ecr]: 'ecr-login' } }, { runHelper });
    const first = await resolveRegistryAuth(`${ecr}/actor:1`, d);
    const second = await resolveRegistryAuth(`${ecr}/actor:1`, d);
    expect(runHelper).toHaveBeenCalledWith('ecr-login', ecr);
    expect(first).toMatchObject({ password: 'ecr-token-1' });
    expect(second).toMatchObject({ password: 'ecr-token-2' }); // a fresh token, not a cached one
  });

  it('falls back to credsStore, with the Docker Hub key for Hub images', async () => {
    const runHelper = vi.fn(async () => JSON.stringify({ Username: 'hubuser', Secret: 'hubpass' }));
    const d = deps({ credsStore: 'osxkeychain' }, { runHelper });
    expect(await resolveRegistryAuth('apify/actor-node:20', d)).toEqual({
      username: 'hubuser',
      password: 'hubpass',
      serveraddress: 'https://index.docker.io/v1/',
    });
    expect(runHelper).toHaveBeenCalledWith('osxkeychain', 'https://index.docker.io/v1/');
  });

  it('maps a helper identity token', async () => {
    const runHelper = vi.fn(async () => JSON.stringify({ Username: '<token>', Secret: 'id-tok' }));
    const d = deps({ credHelpers: { 'acme.azurecr.io': 'acr' } }, { runHelper });
    expect(await resolveRegistryAuth('acme.azurecr.io/actor', d)).toEqual({
      identitytoken: 'id-tok',
      serveraddress: 'acme.azurecr.io',
    });
  });

  it('pulls anonymously when nothing matches or there is no Docker config', async () => {
    expect(
      await resolveRegistryAuth(
        'ghcr.io/public/actor',
        deps({ auths: { 'quay.io': { auth: b64('a:b') } } })
      )
    ).toBeUndefined();
    expect(await resolveRegistryAuth('ghcr.io/public/actor', deps(null))).toBeUndefined();
  });

  it('refuses helper names that are not plain binary suffixes', async () => {
    const d = deps({ credHelpers: { 'ghcr.io': '../../bin/sh' } });
    expect(await resolveRegistryAuth('ghcr.io/acme/actor', d)).toBeUndefined();
    expect(d.runHelper).not.toHaveBeenCalled();
  });

  it('never puts a credential or helper output in its warnings', async () => {
    const runHelper = vi.fn(async () => {
      throw new Error('exit 1');
    });
    const d = deps(
      { credHelpers: { 'ghcr.io': 'gh' }, auths: { 'ghcr.io': { auth: b64('u:SECRET-PW') } } },
      { runHelper, env }
    );
    await resolveRegistryAuth('ghcr.io/other/actor', d);
    const out = d.warnings.join('\n');
    expect(out).not.toMatch(/SECRET-PW|env-token/);
    expect(out).toContain('docker-credential-gh');
  });
});
