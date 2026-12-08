/**
 * Image reference normalisation and the image ownership rule.
 *
 * KEEP-IN-SYNC with packages/runner/test/image-policy.test.ts: both
 * packages carry a copy of src/image-policy.ts and must agree on every case.
 */
import { describe, it, expect } from 'vitest';
import {
  parseImageRef,
  normalizeImagePrefix,
  repositoryHasPrefix,
  parseImagePrefixList,
  decideImageAccess,
  isPublicImage,
  fallbackActorName,
  expandOwnerPrefix,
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
    actorName: null,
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
          actorName: 'foo',
          image: repo('crawlee-cloud/actor-foo'),
          fallbackName: 'foo',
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

describe('fallbackActorName', () => {
  const repo = (ref: string) => parseImageRef(ref).repository;

  it('recognises the runner fallbacks for actors without an image', () => {
    expect(fallbackActorName(repo('crawlee-cloud/actor-foo:latest'), '')).toBe('foo');
    expect(fallbackActorName(repo('ghcr.io/org/actor-foo.bar:latest'), 'ghcr.io/org')).toBe(
      'foo.bar'
    );
    expect(fallbackActorName(repo('ghcr.io/org/actor-foo'), 'GHCR.io/org/')).toBe('foo');
  });

  it('ignores other repositories', () => {
    expect(fallbackActorName(repo('ghcr.io/org/actor-foo'), '')).toBeNull();
    expect(fallbackActorName(repo('ghcr.io/org/sub/actor-foo'), 'ghcr.io/org')).toBeNull();
    expect(fallbackActorName(repo('crawlee-cloud/foo'), '')).toBeNull();
    expect(fallbackActorName('ghcr.io/org/actor-', 'ghcr.io/org')).toBeNull();
  });
});

describe('decideImageAccess with an implicit fallback owner', () => {
  const image = parseImageRef('crawlee-cloud/actor-foo:latest');
  const base = {
    image,
    username: null,
    owners: [] as string[],
    allowedPrefixes: [] as string[],
    ownerPrefixTemplate: '',
    fallbackName: 'foo',
    actorName: 'foo',
  };

  it('refuses an unclaimed fallback repository whose implicit owner is someone else', () => {
    expect(decideImageAccess({ ...base, userId: 'bob', implicitOwner: 'alice' })).toEqual({
      allowed: false,
      reason: 'owned-by-other',
    });
  });

  it('lets the implicit owner use (and claim) it, even under a namespace policy', () => {
    expect(decideImageAccess({ ...base, userId: 'alice', implicitOwner: 'alice' })).toEqual({
      allowed: true,
      reason: 'fallback-owner',
    });
    expect(
      decideImageAccess({
        ...base,
        userId: 'alice',
        implicitOwner: 'alice',
        ownerPrefixTemplate: 'registry.example.com/{userId}',
      })
    ).toEqual({ allowed: true, reason: 'fallback-owner' });
  });

  it('recorded owners take precedence over the implicit owner', () => {
    expect(
      decideImageAccess({ ...base, userId: 'alice', owners: ['bob'], implicitOwner: 'alice' })
    ).toEqual({ allowed: false, reason: 'owned-by-other' });
  });
});

describe('decideImageAccess: fallback repository names', () => {
  const image = parseImageRef('ghcr.io/org/actor-foo:latest');
  const base = {
    image,
    userId: 'alice',
    username: 'alice',
    owners: [] as string[],
    allowedPrefixes: [] as string[],
    ownerPrefixTemplate: '',
    fallbackName: 'foo',
    implicitOwner: null,
  };

  it('an unclaimed fallback name can be claimed for an actor of that name (crc push)', () => {
    expect(decideImageAccess({ ...base, actorName: 'foo' })).toEqual({
      allowed: true,
      reason: 'unclaimed',
    });
    // Actor names may be mixed case; repositories are lowercase.
    expect(decideImageAccess({ ...base, actorName: 'Foo' })).toEqual({
      allowed: true,
      reason: 'unclaimed',
    });
  });

  it("refuses to squat another actor name's fallback image", () => {
    expect(decideImageAccess({ ...base, actorName: 'bar' })).toEqual({
      allowed: false,
      reason: 'fallback-name',
    });
    expect(decideImageAccess({ ...base, actorName: null })).toEqual({
      allowed: false,
      reason: 'fallback-name',
    });
  });

  it("a namespace that equals a fallback repository doesn't bypass the name check", () => {
    // IMAGE_OWNER_PREFIX=ghcr.io/org/{username} and username `actor-foo`.
    const ns = { ...base, username: 'actor-foo', ownerPrefixTemplate: 'ghcr.io/org/{username}' };
    expect(decideImageAccess({ ...ns, actorName: 'bar' })).toEqual({
      allowed: false,
      reason: 'fallback-name',
    });
  });

  it('a recorded owner keeps the fallback image whatever the actor is called now', () => {
    expect(decideImageAccess({ ...base, owners: ['alice'], actorName: 'renamed' })).toEqual({
      allowed: true,
      reason: 'owner',
    });
  });
});
