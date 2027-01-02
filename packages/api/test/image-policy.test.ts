/**
 * Image reference normalisation and the image ownership rule.
 *
 * KEEP-IN-SYNC with packages/runner/test/image-policy.test.ts: both
 * packages carry a copy of src/image-policy.ts and must agree on every case.
 */
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  parseImageRef,
  normalizeImagePrefix,
  repositoryHasPrefix,
  parseImagePrefixList,
  decideImageAccess,
  isPublicImage,
  fallbackRepositories,
  imageOwnerPrefixProblem,
  expandOwnerPrefix,
  parseAllowedImages,
  isImageAllowlisted,
  allowedImagesProblem,
  describeImageNotAllowlisted,
} from '../src/lib/image-policy.js';

describe('parseImageRef', () => {
  it.each([
    'abc123',
    'deadbeefcafe',
    `${'a'.repeat(64)}`,
    'abc123:latest',
    `sha256:${'a'.repeat(64)}`,
    'SHA256:abcdef',
  ])('rejects %s, which Docker can resolve as a local image ID', (ref) => {
    expect(parseImageRef(ref)).toBeNull();
  });

  it('still accepts hex-looking names under a namespace or registry', () => {
    expect(parseImageRef('acme/abc123')?.repository).toBe('docker.io/acme/abc123');
    expect(parseImageRef('ghcr.io/org/deadbeef:v1')?.repository).toBe('ghcr.io/org/deadbeef');
  });

  it.each([
    ['node', 'docker.io/library/node', undefined, undefined],
    ['node:20', 'docker.io/library/node', '20', undefined],
    ['apify/actor-node:20', 'docker.io/apify/actor-node', '20', undefined],
    ['docker.io/apify/actor-node', 'docker.io/apify/actor-node', undefined, undefined],
    ['index.docker.io/library/node:20', 'docker.io/library/node', '20', undefined],
    ['docker.io/node', 'docker.io/library/node', undefined, undefined],
    ['GHCR.io/org/repo/actor-foo:latest', 'ghcr.io/org/repo/actor-foo', 'latest', undefined],
    ['localhost:5000/actor-foo:v1', 'localhost:5000/actor-foo', 'v1', undefined],
    ['localhost/actor-foo', 'localhost/actor-foo', undefined, undefined],
    ['registry.example.com:443/a/b', 'registry.example.com:443/a/b', undefined, undefined],
    ['crawlee-cloud/actor-foo:latest', 'docker.io/crawlee-cloud/actor-foo', 'latest', undefined],
    [
      `ghcr.io/org/actor-foo@sha256:${'a'.repeat(64)}`,
      'ghcr.io/org/actor-foo',
      undefined,
      `sha256:${'a'.repeat(64)}`,
    ],
    [
      `ghcr.io/org/actor-foo:v2@sha256:${'b'.repeat(64)}`,
      'ghcr.io/org/actor-foo',
      'v2',
      `sha256:${'b'.repeat(64)}`,
    ],
  ])('%s → %s', (ref, repository, tag, digest) => {
    const parsed = parseImageRef(ref);
    expect(parsed).not.toBeNull();
    expect(parsed.repository).toBe(repository);
    expect(parsed.tag).toBe(tag);
    expect(parsed.digest).toBe(digest);
  });

  it('keeps the registry host for auth scoping', () => {
    expect(parseImageRef('ghcr.io/org/x:1').registry).toBe('ghcr.io');
    expect(parseImageRef('node').registry).toBe('docker.io');
    expect(parseImageRef('localhost:5000/x').registry).toBe('localhost:5000');
  });

  it.each([
    '',
    ' ',
    'ghcr.io/org/x y',
    'ghcr.io/org/Actor', // repository paths must be lowercase
    'ghcr.io/org/x@sha256:short',
    'ghcr.io/org/x@md5:abc',
    'ghcr.io//x',
    'ghcr.io/org/x:',
    'ghcr.io/org/../x',
    '-flag',
    `ghcr.io/org/x:${'t'.repeat(129)}`,
  ])('rejects %j', (ref) => {
    expect(parseImageRef(ref)).toBeNull();
  });
});

describe('prefixes', () => {
  it('normalises bare Docker Hub prefixes and trailing slashes', () => {
    expect(normalizeImagePrefix('apify')).toBe('docker.io/apify');
    expect(normalizeImagePrefix('apify/')).toBe('docker.io/apify');
    expect(normalizeImagePrefix('docker.io/library/')).toBe('docker.io/library');
    expect(normalizeImagePrefix('GHCR.io/Org/')).toBe('ghcr.io/org');
    expect(normalizeImagePrefix('  ')).toBeNull();
  });

  it('matches on a path boundary only', () => {
    expect(repositoryHasPrefix('ghcr.io/org/x', 'ghcr.io/org')).toBe(true);
    expect(repositoryHasPrefix('ghcr.io/org', 'ghcr.io/org')).toBe(true);
    expect(repositoryHasPrefix('ghcr.io/org-evil/x', 'ghcr.io/org')).toBe(false);
    expect(repositoryHasPrefix('ghcr.io/orgx', 'ghcr.io/org')).toBe(false);
  });

  it('parses a comma/whitespace separated list, dropping empties', () => {
    expect(parseImagePrefixList(' apify/, docker.io/library ,,ghcr.io/x ')).toEqual([
      'docker.io/apify',
      'docker.io/library',
      'ghcr.io/x',
    ]);
    expect(parseImagePrefixList('')).toEqual([]);
    expect(parseImagePrefixList(undefined)).toEqual([]);
  });

  it('isPublicImage uses the normalised repository', () => {
    const allow = parseImagePrefixList('apify,docker.io/library');
    expect(isPublicImage(parseImageRef('apify/actor-node:20'), allow)).toBe(true);
    expect(isPublicImage(parseImageRef('node:20'), allow)).toBe(true);
    expect(isPublicImage(parseImageRef('apifyx/actor-node'), allow)).toBe(false);
    expect(isPublicImage(parseImageRef('ghcr.io/apify/actor-node'), allow)).toBe(false);
  });
});

describe('decideImageAccess', () => {
  const base = {
    userId: 'alice',
    username: 'alice-name',
    owners: [] as string[],
    allowedPrefixes: [] as string[],
    ownerPrefixTemplate: '',
  };
  const repo = (ref: string) => parseImageRef(ref);

  it('allows an unclaimed repository (first claim) when no namespace is configured', () => {
    expect(decideImageAccess({ ...base, image: repo('ghcr.io/a/actor-x:latest') })).toEqual({
      allowed: true,
      reason: 'unclaimed',
    });
  });

  it("allows the caller's own repository, whatever the tag", () => {
    expect(
      decideImageAccess({ ...base, owners: ['alice'], image: repo('ghcr.io/a/actor-x:other') })
    ).toEqual({ allowed: true, reason: 'owner' });
  });

  it("rejects another user's repository, including other tags and digests of it", () => {
    for (const ref of [
      'ghcr.io/b/actor-x:latest',
      'ghcr.io/b/actor-x:v9',
      `ghcr.io/b/actor-x@sha256:${'c'.repeat(64)}`,
    ]) {
      expect(decideImageAccess({ ...base, owners: ['bob'], image: repo(ref) })).toEqual({
        allowed: false,
        reason: 'owned-by-other',
      });
    }
  });

  it('allows a grandfathered repository shared by several owners to each of them', () => {
    expect(
      decideImageAccess({ ...base, owners: ['bob', 'alice'], image: repo('crawlee-cloud/a') })
    ).toEqual({ allowed: true, reason: 'owner' });
  });

  it('allowlisted public prefixes win over claims', () => {
    expect(
      decideImageAccess({
        ...base,
        owners: ['bob'],
        allowedPrefixes: parseImagePrefixList('apify'),
        image: repo('apify/actor-node:20'),
      })
    ).toEqual({ allowed: true, reason: 'public' });
  });

  describe('with a per-user namespace template', () => {
    const ns = { ...base, ownerPrefixTemplate: 'registry.example.com/u-{username}' };

    it("allows refs under the caller's namespace even when unclaimed", () => {
      expect(
        decideImageAccess({ ...ns, image: repo('registry.example.com/u-alice-name/actor-x:1') })
      ).toEqual({ allowed: true, reason: 'namespace' });
    });

    it('supports {userId}', () => {
      expect(
        decideImageAccess({
          ...ns,
          ownerPrefixTemplate: 'registry.example.com/{userId}/',
          image: repo('registry.example.com/alice/actor-x'),
        })
      ).toEqual({ allowed: true, reason: 'namespace' });
    });

    it("rejects another user's namespace and unclaimed refs outside the caller's", () => {
      expect(
        decideImageAccess({ ...ns, image: repo('registry.example.com/u-bob/actor-x:1') })
      ).toEqual({ allowed: false, reason: 'outside-namespace' });
      expect(decideImageAccess({ ...ns, image: repo('ghcr.io/x/y') })).toEqual({
        allowed: false,
        reason: 'outside-namespace',
      });
    });

    it('a namespace prefix must not match a sibling user (u-alice vs u-alice-name)', () => {
      expect(
        decideImageAccess({
          ...ns,
          username: 'alice',
          image: repo('registry.example.com/u-alice-name/actor-x'),
        })
      ).toEqual({ allowed: false, reason: 'outside-namespace' });
    });

    it('still honours grandfathered claims outside the namespace', () => {
      expect(decideImageAccess({ ...ns, owners: ['alice'], image: repo('ghcr.io/x/y') })).toEqual({
        allowed: true,
        reason: 'owner',
      });
    });

    it('a {userId} template never matches an empty user id', () => {
      expect(
        decideImageAccess({
          ...ns,
          userId: '',
          ownerPrefixTemplate: 'registry.example.com/{userId}',
          image: repo('registry.example.com/bob/actor-x'),
        })
      ).toEqual({ allowed: false, reason: 'outside-namespace' });
    });

    it("recorded ownership beats a namespace that covers someone else's repository", () => {
      // Username `library` / prefix `docker.io/{username}` would cover every
      // official image; a recorded owner (or any claim) must still win.
      const hub = { ...ns, ownerPrefixTemplate: '{username}' };
      expect(
        decideImageAccess({ ...hub, username: 'eve', owners: ['bob'], image: repo('eve/app') })
      ).toEqual({ allowed: false, reason: 'owned-by-other' });
    });

    it('reserved usernames get no namespace', () => {
      const hub = { ...ns, ownerPrefixTemplate: '{username}' };
      expect(
        decideImageAccess({ ...hub, username: 'library', image: repo('library/postgres') })
      ).toEqual({ allowed: false, reason: 'outside-namespace' });
      expect(
        decideImageAccess({
          ...hub,
          username: 'crawlee-cloud',
          image: repo('crawlee-cloud/actor-foo'),
        })
      ).toEqual({ allowed: false, reason: 'outside-namespace' });
      expect(expandOwnerPrefix('{username}', 'u1', 'library')).toBeNull();
      expect(expandOwnerPrefix('ghcr.io/org/{userId}', 'library', 'library')).toBe(
        'ghcr.io/org/library'
      );
    });

    it('a {username} template never matches when the username is unknown', () => {
      expect(
        decideImageAccess({
          ...ns,
          username: null,
          image: repo('registry.example.com/u-/actor-x'),
        })
      ).toEqual({ allowed: false, reason: 'outside-namespace' });
    });
  });
});

describe('fallbackRepositories', () => {
  it('lists the runner fallbacks for an actor without an image, normalised', () => {
    expect(fallbackRepositories('Foo', '')).toEqual(['docker.io/crawlee-cloud/actor-foo']);
    expect(fallbackRepositories('foo.bar', 'GHCR.io/org/')).toEqual([
      'docker.io/crawlee-cloud/actor-foo.bar',
      'ghcr.io/org/actor-foo.bar',
    ]);
    // Same strings parseImageRef produces for the refs the runner builds.
    expect(fallbackRepositories('foo', 'ghcr.io/org')).toEqual([
      parseImageRef('crawlee-cloud/actor-foo:latest').repository,
      parseImageRef('ghcr.io/org/actor-foo:latest').repository,
    ]);
  });
});

describe('decideImageAccess: fallback images follow the normal rule', () => {
  const image = parseImageRef('ghcr.io/org/actor-foo:latest');
  const base = {
    image,
    userId: 'alice',
    username: 'alice',
    owners: [] as string[],
    allowedPrefixes: [] as string[],
    ownerPrefixTemplate: '',
  };

  it('an unclaimed one is a first claim, whatever the actor is called', () => {
    expect(decideImageAccess(base)).toEqual({ allowed: true, reason: 'unclaimed' });
  });

  it('a recorded owner keeps it; anyone else is refused (no inference from actor names)', () => {
    expect(decideImageAccess({ ...base, owners: ['alice'] })).toEqual({
      allowed: true,
      reason: 'owner',
    });
    expect(decideImageAccess({ ...base, userId: 'bob', owners: ['alice'] })).toEqual({
      allowed: false,
      reason: 'owned-by-other',
    });
  });

  it('under IMAGE_OWNER_PREFIX an unclaimed fallback is outside every namespace (known limitation)', () => {
    // An image-less actor created after the upgrade can't run its fallback
    // image, and crc push to <registry>/actor-<name> is refused: such
    // installs push into the user's namespace instead (docs/runner.md).
    const ns = { ...base, ownerPrefixTemplate: 'ghcr.io/org/{username}' };
    expect(decideImageAccess(ns)).toEqual({ allowed: false, reason: 'outside-namespace' });
    // A fallback recorded by the migration keeps working.
    expect(decideImageAccess({ ...ns, owners: ['alice'] })).toEqual({
      allowed: true,
      reason: 'owner',
    });
  });

  it("a username like `actor-foo` doesn't make another actor's fallback its namespace", () => {
    const ns = { ...base, username: 'actor-foo', ownerPrefixTemplate: 'ghcr.io/org/{username}' };
    expect(decideImageAccess(ns)).toEqual({ allowed: false, reason: 'outside-namespace' });
    expect(expandOwnerPrefix('ghcr.io/org/{username}', 'u1', 'actor-foo')).toBeNull();
  });
});

describe('decideImageAccess: admins (the operator)', () => {
  const image = parseImageRef('ghcr.io/org/actor-foo:latest');
  const base = {
    image,
    userId: 'admin-2',
    username: 'admin-2',
    owners: [] as string[],
    allowedPrefixes: [] as string[],
    ownerPrefixTemplate: '',
    isAdmin: true,
  };

  it("may use another user's repository without claiming it (e.g. after ADMIN_EMAIL changed)", () => {
    expect(decideImageAccess({ ...base, owners: ['admin-1'] })).toEqual({
      allowed: true,
      reason: 'admin',
    });
  });

  it('still claims unclaimed repositories, even outside a namespace', () => {
    expect(decideImageAccess(base)).toEqual({ allowed: true, reason: 'unclaimed' });
    expect(decideImageAccess({ ...base, ownerPrefixTemplate: 'ghcr.io/org/{username}' })).toEqual({
      allowed: true,
      reason: 'unclaimed',
    });
  });

  it('non-admins are unaffected', () => {
    expect(decideImageAccess({ ...base, isAdmin: false, owners: ['admin-1'] })).toEqual({
      allowed: false,
      reason: 'owned-by-other',
    });
  });
});

describe('policy edge cases', () => {
  it('IMAGE_OWNER_PREFIX must not carry a tag or digest (a registry port is fine)', () => {
    expect(imageOwnerPrefixProblem('ghcr.io/team/{username}:latest')).toMatch(/without a tag/);
    expect(imageOwnerPrefixProblem('{username}:v1')).toMatch(/without a tag/);
    expect(imageOwnerPrefixProblem('ghcr.io/{username}@sha256:abc')).toMatch(/without a tag/);
    expect(imageOwnerPrefixProblem('registry.local:5000/{username}')).toBeNull();
    expect(imageOwnerPrefixProblem('{username}.registry.example:5000/team')).toBeNull();
    expect(imageOwnerPrefixProblem('localhost:5000/{username}')).toBeNull();
    expect(imageOwnerPrefixProblem('ghcr.io/team/{username}')).toBeNull();
  });

  it('fallback repositories match the runner for a host-only Docker Hub registry', () => {
    expect(fallbackRepositories('scraper', 'docker.io')).toEqual([
      'docker.io/crawlee-cloud/actor-scraper',
      parseImageRef('docker.io/actor-scraper:latest').repository,
    ]);
    expect(fallbackRepositories('scraper', 'docker.io')[1]).toBe('docker.io/library/actor-scraper');
  });
});

describe('RUNNER_ALLOWED_IMAGES (parseAllowedImages / isImageAllowlisted)', () => {
  const allows = (value: string, ref: string): boolean => {
    const image = parseImageRef(ref);
    if (!image) throw new Error(`bad test ref ${ref}`);
    return isImageAllowlisted(image, parseAllowedImages(value));
  };

  it.each([undefined, '', '   '])('allows every image when unset (%j)', (value) => {
    expect(parseAllowedImages(value)).toBeNull();
    expect(isImageAllowlisted(parseImageRef('evil.example/x:1'), parseAllowedImages(value))).toBe(
      true
    );
  });

  it.each([
    // [RUNNER_ALLOWED_IMAGES, reference, allowed]
    ['ghcr.io/acme/*', 'ghcr.io/acme/scraper:1.0', true],
    ['ghcr.io/acme/*', `ghcr.io/acme/scraper@sha256:${'a'.repeat(64)}`, true],
    ['ghcr.io/acme/*', 'ghcr.io/acme/team/deep:latest', true],
    ['ghcr.io/acme/*', 'ghcr.io/acme:latest', false],
    ['ghcr.io/acme/*', 'ghcr.io/acmeevil/x', false],
    ['ghcr.io/acme/*', 'ghcr.io.evil.example/acme/x', false],
    ['ghcr.io/acme/*', 'evil.example/ghcr.io/acme/x', false],
    // A trailing `/` is a prefix (the form the issue asked for).
    ['ghcr.io/acme/', 'ghcr.io/acme/scraper', true],
    ['ghcr.io/acme/', 'ghcr.io/acme-evil/scraper', false],
    // Exact repository; tag and digest never matter.
    ['ghcr.io/acme/scraper', 'ghcr.io/acme/scraper:v2', true],
    ['ghcr.io/acme/scraper', 'ghcr.io/acme/scraper-2', false],
    // Host-less patterns mean Docker Hub / local names, normalised like refs.
    ['crawlee-cloud/actor-*', 'crawlee-cloud/actor-foo:latest', true],
    ['crawlee-cloud/actor-*', 'docker.io/crawlee-cloud/actor-foo', true],
    ['crawlee-cloud/actor-*', 'ghcr.io/crawlee-cloud/actor-foo', false],
    ['redis', 'redis:7', true],
    ['redis', 'docker.io/library/redis', true],
    ['docker.io/redis', 'index.docker.io/library/redis:7', true],
    ['redis', 'bitnami/redis', false],
    ['apify/*', 'apify/actor-node:20', true],
    // Registry aliases and case.
    ['index.docker.io/apify/*', 'apify/actor-node', true],
    ['GHCR.io/Acme/*', 'ghcr.io/acme/x', true],
    ['localhost:5000/team/*', 'localhost:5000/team/x:1', true],
    ['localhost:5000/team/*', 'localhost:5001/team/x', false],
    // A wildcard in the first component matches the registry host too.
    ['*.example.com/actors/*', 'registry.example.com/actors/x', true],
    ['*.example.com/actors/*', 'example.com/actors/x', false],
    ['*/actor-*', 'ghcr.io/org/actor-x', true],
    ['*/actor-*', 'crawlee-cloud/actor-x', true],
    // `.` is literal.
    ['ghcr.io/a.b/*', 'ghcr.io/axb/x', false],
    // Lists: comma- or whitespace-separated, any match wins.
    ['ghcr.io/acme/*, crawlee-cloud/actor-*', 'crawlee-cloud/actor-x', true],
    ['ghcr.io/acme/*\nlocalhost:5000/*', 'localhost:5000/x', true],
    ['ghcr.io/acme/*,localhost:5000/*', 'quay.io/x/y', false],
  ])('%s: %s → %s', (value, ref, allowed) => {
    expect(allows(value, ref)).toBe(allowed);
  });

  it.each([
    ['*', /can't be "\*"/],
    [',', /lists no images/],
    ['ghcr.io/acme/x:1.0', /has a tag/],
    ['redis:7', /has a tag/],
    ['ghcr.io/acme/x@sha256:abc', /invalid pattern/],
    ['/ghcr.io/x', /invalid pattern/],
    ['ghcr.io/acme/(x|y)', /invalid pattern/],
  ])('refuses %j', (value, message) => {
    expect(() => parseAllowedImages(value)).toThrow(message);
    expect(allowedImagesProblem(value)).toMatch(message);
  });

  it('accepts registry ports and reports no problem for valid lists', () => {
    expect(allowedImagesProblem('localhost:5000/team/*,registry.example.com:443/a/')).toBeNull();
    expect(allowedImagesProblem(undefined)).toBeNull();
  });

  it('names the setting in the refusal', () => {
    expect(describeImageNotAllowlisted('evil.example/x:1')).toBe(
      'Image not allowed by RUNNER_ALLOWED_IMAGES: evil.example/x:1'
    );
  });
});

describe('KEEP-IN-SYNC copies', () => {
  it('are identical apart from the cross-reference line', () => {
    const root = fileURLToPath(new URL('../../../', import.meta.url));
    const read = (p: string) =>
      readFileSync(`${root}${p}`, 'utf8').replace(/^ \* KEEP-IN-SYNC with .*$/m, '');
    expect(read('packages/runner/src/image-policy.ts')).toBe(
      read('packages/api/src/lib/image-policy.ts')
    );
    expect(read('packages/runner/test/image-policy.test.ts')).toBe(
      read('packages/api/test/image-policy.test.ts').replace(
        'src/lib/image-policy.js',
        'src/image-policy.js'
      )
    );
  });
});
