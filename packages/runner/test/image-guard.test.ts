/**
 * Runner-side image checks: the claim-time ownership re-check, the fetch
 * plan (digest pinning, registry auth scoping) and cache reuse.
 */
import { describe, it, expect, vi } from 'vitest';
import {
  checkRunImageAllowed,
  resolveRunImage,
  assertImageAllowlisted,
  ImageNotAllowedError,
  planImageFetch,
  ensureImage,
  hasRepoDigest,
  type ImageDeps,
} from '../src/image-guard.js';
import { parseImageRef, parseImagePrefixList } from '../src/image-policy.js';

const D1 = `sha256:${'1'.repeat(64)}`;
const D2 = `sha256:${'2'.repeat(64)}`;

/**
 * Fake pg pool: image_repository_owners rows (mutated by claims) and users.
 */
function fakeDb(owners: Record<string, string[]>, opts: { missingTable?: boolean } = {}) {
  const sqls: string[] = [];
  const query = vi.fn(async (sql: string, params: unknown[] = []) => {
    sqls.push(sql);
    if (sql.includes('INSERT INTO image_repository_owners')) {
      const [repo, user] = params as [string, string];
      owners[repo] = [...(owners[repo] ?? []), user];
      return { rows: [] };
    }
    if (sql.includes('image_repository_owners')) {
      if (opts.missingTable) {
        throw Object.assign(new Error('relation "image_repository_owners" does not exist'), {
          code: '42P01',
        });
      }
      return { rows: (owners[params[0] as string] ?? []).map((user_id) => ({ user_id })) };
    }
    if (sql.includes('FROM users')) {
      const id = params[0] as string;
      return { rows: [{ username: id, role: opts.admins?.includes(id) ? 'admin' : 'user' }] };
    }
    return { rows: [] };
  });
  const release = vi.fn();
  return { query, connect: vi.fn(async () => ({ query, release })), release, sqls, owners };
}

const policy = {
  allowedImagePrefixes: 'apify',
  imageOwnerPrefix: '',
  imageRegistry: 'ghcr.io/org',
};

describe('checkRunImageAllowed', () => {
  it("refuses another user's image", async () => {
    const db = fakeDb({ 'ghcr.io/bob/actor-x': ['bob'] });
    const res = await checkRunImageAllowed(db, 'ghcr.io/bob/actor-x:latest', 'alice', policy);
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.message).toMatch(/owned by another user/);
  });

  it('refuses the name-based fallback when another user owns that repository', async () => {
    // Actor "x" with no image resolves to crawlee-cloud/actor-x:latest.
    const db = fakeDb({ 'docker.io/crawlee-cloud/actor-x': ['bob'] });
    const res = await checkRunImageAllowed(db, 'crawlee-cloud/actor-x:latest', 'alice', policy);
    expect(res.allowed).toBe(false);
  });

  it("allows the run owner's image and unclaimed images", async () => {
    const db = fakeDb({ 'ghcr.io/alice/actor-x': ['alice'] });
    expect(
      (await checkRunImageAllowed(db, 'ghcr.io/alice/actor-x:v3', 'alice', policy)).allowed
    ).toBe(true);
    expect((await checkRunImageAllowed(db, 'ghcr.io/new/thing', 'alice', policy)).allowed).toBe(
      true
    );
  });

  it('allows allowlisted public images without a DB lookup', async () => {
    const db = fakeDb({ 'docker.io/apify/actor-node': ['bob'] });
    const res = await checkRunImageAllowed(db, 'apify/actor-node:20', 'alice', policy);
    expect(res).toMatchObject({ allowed: true, reason: 'public' });
    expect(db.query).not.toHaveBeenCalled();
  });

  it('refuses an unparseable reference', async () => {
    const res = await checkRunImageAllowed(fakeDb({}), 'Bad Ref', 'alice', policy);
    expect(res.allowed).toBe(false);
  });

  it('fails closed with a clear message when the ownership table is missing', async () => {
    const res = await checkRunImageAllowed(
      fakeDb({}, { missingTable: true }),
      'ghcr.io/a/b',
      'alice',
      policy
    );
    expect(res.allowed).toBe(false);
    if (!res.allowed) expect(res.message).toMatch(/migrations/);
  });

  it('a run with no owner may only use unclaimed or public images', async () => {
    const db = fakeDb({ 'ghcr.io/bob/actor-x': ['bob'] });
    expect((await checkRunImageAllowed(db, 'ghcr.io/bob/actor-x', null, policy)).allowed).toBe(
      false
    );
    expect((await checkRunImageAllowed(db, 'ghcr.io/free/x', null, policy)).allowed).toBe(true);
  });

  it('enforces the per-user namespace when IMAGE_OWNER_PREFIX is set', async () => {
    const ns = {
      allowedImagePrefixes: '',
      imageOwnerPrefix: 'registry.example.com/{username}',
      imageRegistry: '',
    };
    const db = fakeDb({});
    expect(
      (await checkRunImageAllowed(db, 'registry.example.com/alice/actor-x', 'alice', ns)).allowed
    ).toBe(true);
    expect(
      (await checkRunImageAllowed(db, 'registry.example.com/bob/actor-x', 'alice', ns)).allowed
    ).toBe(false);
  });
});

describe('checkRunImageAllowed: claims and fallback images', () => {
  it('records the run owner as owner of an unclaimed image (first claim)', async () => {
    const db = fakeDb({});
    expect((await checkRunImageAllowed(db, 'ghcr.io/new/thing:1', 'alice', policy)).allowed).toBe(
      true
    );
    expect(db.owners['ghcr.io/new/thing']).toEqual(['alice']);
    expect(db.release).toHaveBeenCalled();
  });

  it('never claims for a run without an owner', async () => {
    const db = fakeDb({});
    await checkRunImageAllowed(db, 'ghcr.io/new/thing:1', null, policy);
    expect(db.owners['ghcr.io/new/thing']).toBeUndefined();
  });

  it("a fallback image recorded for one user (migration) refuses another user's same-named actor", async () => {
    const db = fakeDb({ 'ghcr.io/org/actor-scraper': ['alice'] });
    const bob = await checkRunImageAllowed(db, 'ghcr.io/org/actor-scraper:latest', 'bob', policy);
    expect(bob.allowed).toBe(false);
    const alice = await checkRunImageAllowed(
      db,
      'ghcr.io/org/actor-scraper:latest',
      'alice',
      policy
    );
    expect(alice).toMatchObject({ allowed: true, reason: 'owner' });
  });

  it('an unclaimed fallback is a first claim; ownership never comes from actor names', async () => {
    const db = fakeDb({});
    const res = await checkRunImageAllowed(db, 'crawlee-cloud/actor-scraper:latest', 'bob', {
      ...policy,
      imageRegistry: '',
    });
    expect(res).toMatchObject({ allowed: true, reason: 'unclaimed' });
    expect(db.owners['docker.io/crawlee-cloud/actor-scraper']).toEqual(['bob']);
    expect(db.sqls.some((q) => q.includes('FROM actors'))).toBe(false);
  });
});

describe('checkRunImageAllowed: admins', () => {
  it("an admin's run may use a repository owned by another user, without claiming it", async () => {
    const db = fakeDb({ 'ghcr.io/org/actor-x': ['old-admin'] }, { admins: ['new-admin'] });
    const res = await checkRunImageAllowed(db, 'ghcr.io/org/actor-x:latest', 'new-admin', policy);
    expect(res).toMatchObject({ allowed: true, reason: 'admin' });
    expect(db.owners['ghcr.io/org/actor-x']).toEqual(['old-admin']);
    // A non-admin is still refused.
    const user = await checkRunImageAllowed(db, 'ghcr.io/org/actor-x:latest', 'bob', policy);
    expect(user.allowed).toBe(false);
  });
});

describe('resolveRunImage', () => {
  const actor = (name: string, dro: Record<string, string> | null = null) => ({
    name,
    default_run_options: dro,
  });

  it('refuses a run whose explicit image belongs to another user', async () => {
    const db = fakeDb({ 'ghcr.io/bob/secret': ['bob'] });
    await expect(
      resolveRunImage(actor('x', { image: 'ghcr.io/bob/secret:latest' }), 'alice', db, policy)
    ).rejects.toThrow(/Image not allowed/);
  });

  it('refuses the name-based fallback when another user owns it', async () => {
    const db = fakeDb({ 'ghcr.io/org/actor-scraper': ['alice'] });
    await expect(resolveRunImage(actor('scraper'), 'bob', db, policy)).rejects.toThrow(
      /Image not allowed/
    );
  });

  it('uses the registry fallback, then the local convention, without a recorded digest', async () => {
    expect(await resolveRunImage(actor('scraper'), 'alice', fakeDb({}), policy)).toEqual({
      image: 'ghcr.io/org/actor-scraper:latest',
    });
    expect(
      await resolveRunImage(actor('scraper'), 'alice', fakeDb({}), { ...policy, imageRegistry: '' })
    ).toEqual({ image: 'crawlee-cloud/actor-scraper:latest' });
    // Docker repositories are lowercase: an uppercase actor name is refused
    // up front rather than failing later at the pull.
    await expect(resolveRunImage(actor('Scraper'), 'alice', fakeDb({}), policy)).rejects.toThrow(
      /Invalid image reference/
    );
  });

  it('passes the recorded digest / image ID through for an explicit image', async () => {
    const db = fakeDb({ 'ghcr.io/alice/x': ['alice'] });
    expect(
      await resolveRunImage(
        actor('x', { image: 'ghcr.io/alice/x:1', imageDigest: D1, imageId: D2 }),
        'alice',
        db,
        policy
      )
    ).toEqual({ image: 'ghcr.io/alice/x:1', imageDigest: D1, imageId: D2 });
  });
});

describe('RUNNER_ALLOWED_IMAGES', () => {
  const actor = (name: string, dro: Record<string, string> | null = null) => ({
    name,
    default_run_options: dro,
  });
  const allowlisted = { ...policy, runnerAllowedImages: 'ghcr.io/org/*,apify/*' };

  it('refuses an explicit image outside the list before any ownership query or claim', async () => {
    const db = fakeDb({});
    const err = await resolveRunImage(
      actor('x', { image: 'evil.example/miner:latest' }),
      'alice',
      db,
      allowlisted
    ).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ImageNotAllowedError);
    expect((err as Error).message).toBe(
      'Image not allowed by RUNNER_ALLOWED_IMAGES: evil.example/miner:latest'
    );
    expect(db.sqls).toEqual([]);
    expect(db.owners).toEqual({});
  });

  it('applies to admins too', async () => {
    const db = fakeDb({}, { admins: ['root'] });
    await expect(
      resolveRunImage(actor('x', { image: 'docker.io/evil/x' }), 'root', db, allowlisted)
    ).rejects.toThrow(/not allowed by RUNNER_ALLOWED_IMAGES/);
    expect(db.sqls).toEqual([]);
  });

  it('checks the name-derived fallback image', async () => {
    // No IMAGE_REGISTRY: the local crawlee-cloud/actor-<name> fallback.
    await expect(
      resolveRunImage(actor('scraper'), 'alice', fakeDb({}), {
        ...allowlisted,
        imageRegistry: '',
      })
    ).rejects.toThrow(
      'Image not allowed by RUNNER_ALLOWED_IMAGES: crawlee-cloud/actor-scraper:latest'
    );
    expect(
      await resolveRunImage(actor('scraper'), 'alice', fakeDb({}), {
        ...allowlisted,
        imageRegistry: '',
        runnerAllowedImages: 'crawlee-cloud/actor-*',
      })
    ).toEqual({ image: 'crawlee-cloud/actor-scraper:latest' });
    // With IMAGE_REGISTRY: <registry>/actor-<name>.
    expect(await resolveRunImage(actor('scraper'), 'alice', fakeDb({}), allowlisted)).toEqual({
      image: 'ghcr.io/org/actor-scraper:latest',
    });
  });

  it('still applies the ownership rule to allow-listed images', async () => {
    const db = fakeDb({ 'ghcr.io/org/actor-x': ['bob'] });
    await expect(
      resolveRunImage(actor('x', { image: 'ghcr.io/org/actor-x:1' }), 'alice', db, allowlisted)
    ).rejects.toThrow(/owned by another user/);
  });

  it('allows everything when unset, as before', async () => {
    expect(
      await resolveRunImage(actor('x', { image: 'evil.example/x:1' }), 'alice', fakeDb({}), policy)
    ).toEqual({ image: 'evil.example/x:1' });
    expect(() => assertImageAllowlisted('evil.example/x:1', '')).not.toThrow();
    expect(() => assertImageAllowlisted('evil.example/x:1', undefined)).not.toThrow();
  });

  it('checks the digest-pinned reference that reaches Docker', () => {
    const plan = planImageFetch({
      ref: 'ghcr.io/org/actor-x:latest',
      imageDigest: D1,
      imageRegistry: 'ghcr.io/org',
      isPublic: false,
    });
    expect(() => assertImageAllowlisted(plan.runRef, 'ghcr.io/org/*')).not.toThrow();
    expect(() => assertImageAllowlisted(plan.runRef, 'ghcr.io/other/*')).toThrow(
      ImageNotAllowedError
    );
    // An unparseable reference is never allow-listed.
    expect(() => assertImageAllowlisted(`sha256:${'1'.repeat(64)}`, 'ghcr.io/org/*')).toThrow(
      ImageNotAllowedError
    );
  });
});

describe('planImageFetch', () => {
  const registry = 'ghcr.io/org';

  it('pins to the recorded registry digest', () => {
    const plan = planImageFetch({
      ref: 'ghcr.io/org/actor-x:latest',
      imageDigest: D1,
      imageRegistry: registry,
      isPublic: false,
    });
    expect(plan).toMatchObject({ runRef: `ghcr.io/org/actor-x@${D1}`, mode: 'digest' });
  });

  it('keeps a digest already in the reference', () => {
    const plan = planImageFetch({
      ref: `ghcr.io/org/actor-x:v1@${D2}`,
      imageRegistry: registry,
      isPublic: false,
    });
    expect(plan).toMatchObject({ runRef: `ghcr.io/org/actor-x@${D2}`, mode: 'digest' });
  });

  it('verifies a recorded local image ID when there is no digest', () => {
    const plan = planImageFetch({
      ref: 'crawlee-cloud/actor-x:latest',
      imageId: D1,
      imageRegistry: '',
      isPublic: false,
    });
    expect(plan).toMatchObject({
      runRef: 'crawlee-cloud/actor-x:latest',
      mode: 'verify-id',
      expectedId: D1,
    });
  });

  it('legacy: registry images are always pulled, others reuse the tag cache', () => {
    expect(
      planImageFetch({
        ref: 'ghcr.io/org/actor-x:latest',
        imageRegistry: registry,
        isPublic: false,
      }).mode
    ).toBe('always-pull');
    expect(
      planImageFetch({
        ref: 'crawlee-cloud/actor-x:latest',
        imageRegistry: registry,
        isPublic: false,
      }).mode
    ).toBe('tag-cache');
    expect(planImageFetch({ ref: 'node:20', imageRegistry: '', isPublic: true }).mode).toBe(
      'tag-cache'
    );
  });

  it('looks cached images up with an explicit tag, never as a bare (ID-like) name', () => {
    expect(
      planImageFetch({ ref: 'crawlee-cloud/actor-x', imageRegistry: '', isPublic: false }).runRef
    ).toBe('crawlee-cloud/actor-x:latest');
    expect(planImageFetch({ ref: 'node:20', imageRegistry: '', isPublic: true }).runRef).toBe(
      'node:20'
    );
    expect(
      planImageFetch({
        ref: 'localhost:5000/a',
        imageRegistry: '',
        isPublic: false,
        imageId: 'sha256:x',
      }).runRef
    ).toBe('localhost:5000/a:latest');
  });

  it('only resolves credentials under IMAGE_REGISTRY or REGISTRY_AUTH_PREFIXES', () => {
    const ecr = parseImagePrefixList('123.dkr.ecr.eu-west-1.amazonaws.com/team');
    const auth = (ref: string, isPublic = false) =>
      planImageFetch({ ref, imageRegistry: registry, registryAuthPrefixes: ecr, isPublic })
        .useRegistryAuth;
    expect(auth('ghcr.io/org/actor-x')).toBe(true);
    expect(auth('ghcr.io/org-evil/actor-x')).toBe(false);
    expect(auth('evil.example.com/ghcr.io/org/actor-x')).toBe(false);
    // Docker config / credential helpers for another registry (#156), opted in.
    expect(auth('123.dkr.ecr.eu-west-1.amazonaws.com/team/actor-x')).toBe(true);
    // Same host, outside the configured prefix: anonymous.
    expect(auth('123.dkr.ecr.eu-west-1.amazonaws.com/other/private')).toBe(false);
    expect(
      planImageFetch({ ref: 'ghcr.io/org/x', imageRegistry: '', isPublic: false }).useRegistryAuth
    ).toBe(false);
    // Public images never get credentials.
    expect(auth('ghcr.io/org/base', true)).toBe(false);
  });

  it('parses the ref the same way as the policy', () => {
    expect(parseImageRef('ghcr.io/org/actor-x').registry).toBe('ghcr.io');
  });
});

describe('ensureImage (cache reuse)', () => {
  type Local = string | { Id: string; RepoDigests: string[] };
  function deps(local: Record<string, Local>, pulled: Record<string, string> = {}) {
    const store: Record<string, Local> = { ...local };
    const d: ImageDeps & { pulls: string[] } = {
      pulls: [],
      inspect: vi.fn(async (ref: string) => {
        const entry = store[ref];
        if (!entry) throw new Error('no such image');
        // A plain ID behaves like a pulled image: digest refs record themselves.
        if (typeof entry === 'string') {
          return { Id: entry, RepoDigests: ref.includes('@') ? [ref] : [] };
        }
        return entry;
      }),
      pull: vi.fn(async (ref: string) => {
        d.pulls.push(ref);
        if (pulled[ref]) store[ref] = pulled[ref]!;
      }),
      log: vi.fn(async () => undefined),
    };
    return d;
  }

  it('digest mode reuses a cached image only under the same repository@digest', async () => {
    const d = deps({ [`ghcr.io/org/actor-x@${D1}`]: 'sha256:img' });
    await ensureImage(d, {
      runRef: `ghcr.io/org/actor-x@${D1}`,
      mode: 'digest',
      useRegistryAuth: true,
    });
    expect(d.pulls).toEqual([]);

    const d2 = deps({ 'ghcr.io/org/actor-x:latest': 'sha256:img' });
    await ensureImage(d2, {
      runRef: `ghcr.io/org/actor-x@${D1}`,
      mode: 'digest',
      useRegistryAuth: true,
    });
    expect(d2.pulls).toEqual([`ghcr.io/org/actor-x@${D1}`]);
  });

  it('digest mode pulls when the cached hit is not recorded for this repository', async () => {
    // Classic image store: `<other-repo>@sha256:<id>` resolves by image ID
    // to another repository's private image. Must not be reused.
    const d = deps({
      [`attacker/x@${D1}`]: { Id: D1, RepoDigests: [`ghcr.io/victim/private@${D1}`] },
    });
    await ensureImage(d, { runRef: `attacker/x@${D1}`, mode: 'digest', useRegistryAuth: false });
    expect(d.pulls).toEqual([`attacker/x@${D1}`]);

    // Same repository, different digest recorded: also a miss.
    const d2 = deps({
      [`ghcr.io/org/actor-x@${D1}`]: { Id: D1, RepoDigests: [`ghcr.io/org/actor-x@${D2}`] },
    });
    await ensureImage(d2, {
      runRef: `ghcr.io/org/actor-x@${D1}`,
      mode: 'digest',
      useRegistryAuth: true,
    });
    expect(d2.pulls).toEqual([`ghcr.io/org/actor-x@${D1}`]);
  });

  it('hasRepoDigest compares normalised names (Docker reports familiar form)', async () => {
    const d = deps({
      [`docker.io/library/redis@${D1}`]: { Id: 'sha256:img', RepoDigests: [`redis@${D1}`] },
      [`index.docker.io/acme/x@${D2}`]: { Id: 'sha256:img2', RepoDigests: [`acme/x@${D2}`] },
    });
    expect(await hasRepoDigest(d, `docker.io/library/redis@${D1}`)).toBe(true);
    expect(await hasRepoDigest(d, `index.docker.io/acme/x@${D2}`)).toBe(true);
    expect(await hasRepoDigest(d, 'ghcr.io/org/x:latest')).toBe(false);
    expect(await hasRepoDigest(d, `ghcr.io/none@${D1}`)).toBe(false);
  });

  it('tags a digest-pulled image so the dangling prune keeps it (best effort)', async () => {
    const d = deps({}, { [`ghcr.io/org/actor-x@${D1}`]: 'sha256:img' });
    d.tagPinned = vi.fn(async () => {
      throw new Error('tag failed');
    });
    await ensureImage(d, {
      runRef: `ghcr.io/org/actor-x@${D1}`,
      mode: 'digest',
      useRegistryAuth: true,
    });
    expect(d.tagPinned).toHaveBeenCalledWith(`ghcr.io/org/actor-x@${D1}`);
    expect(d.log).toHaveBeenCalledWith('WARN', expect.stringMatching(/Could not tag/));
  });

  it('verify-id reuses the cache only when the local image ID matches', async () => {
    const ok = deps({ 'crawlee-cloud/actor-x:latest': D1 });
    await ensureImage(ok, {
      runRef: 'crawlee-cloud/actor-x:latest',
      mode: 'verify-id',
      expectedId: D1,
      useRegistryAuth: false,
    });
    expect(ok.pulls).toEqual([]);

    // A different image under the same tag (another build, another user's
    // push): pull, and refuse if it still doesn't match.
    const bad = deps({ 'crawlee-cloud/actor-x:latest': D2 });
    await expect(
      ensureImage(bad, {
        runRef: 'crawlee-cloud/actor-x:latest',
        mode: 'verify-id',
        expectedId: D1,
        useRegistryAuth: false,
      })
    ).rejects.toThrow(/does not match/);
  });

  it('verify-id accepts a pulled image whose ID matches', async () => {
    const d = deps({}, { 'ghcr.io/org/x:latest': D1 });
    await ensureImage(d, {
      runRef: 'ghcr.io/org/x:latest',
      mode: 'verify-id',
      expectedId: D1,
      useRegistryAuth: true,
    });
    expect(d.pulls).toEqual(['ghcr.io/org/x:latest']);
  });

  it('always-pull never reuses the tag cache', async () => {
    const d = deps({ 'ghcr.io/org/x:latest': D1 }, { 'ghcr.io/org/x:latest': D1 });
    await ensureImage(d, {
      runRef: 'ghcr.io/org/x:latest',
      mode: 'always-pull',
      useRegistryAuth: true,
    });
    expect(d.pulls).toEqual(['ghcr.io/org/x:latest']);
  });

  it('tag-cache reuses a present image and pulls a missing one', async () => {
    const d = deps({ 'node:20': D1 }, { 'apify/actor-node:20': D2 });
    await ensureImage(d, { runRef: 'node:20', mode: 'tag-cache', useRegistryAuth: false });
    await ensureImage(d, {
      runRef: 'apify/actor-node:20',
      mode: 'tag-cache',
      useRegistryAuth: false,
    });
    expect(d.pulls).toEqual(['apify/actor-node:20']);
  });

  it('passes the auth decision through to pull', async () => {
    const d = deps({}, { 'ghcr.io/org/x:1': D1 });
    await ensureImage(d, {
      runRef: 'ghcr.io/org/x:1',
      mode: 'always-pull',
      useRegistryAuth: false,
    });
    expect(d.pull).toHaveBeenCalledWith('ghcr.io/org/x:1', false);
  });
});
