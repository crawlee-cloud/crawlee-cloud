/**
 * Actor image references: normalisation and the ownership rule.
 *
 * KEEP-IN-SYNC with packages/api/src/lib/image-policy.ts. The API enforces
 * the rule when an image is written; the runner re-checks it when it claims
 * a run (the database can be written by older API versions, and the
 * runner's name-based fallback image never passes through the API). Both
 * must reach the same decision, so the two copies are identical and share
 * one case table (test/image-policy.test.ts in each package).
 *
 * The rule (first match wins), evaluated on the normalised *repository*
 * (registry host + path; tag and digest stripped, so owning
 * `ghcr.io/org/actor-x` covers every tag and digest of it). Every
 * ownership fact is checked before the caller's namespace, so a namespace
 * that happens to cover someone else's repository (a username such as
 * `library` or `actor-foo`) never overrides it:
 *
 *   1. public  — under a prefix in ALLOWED_IMAGE_PREFIXES: anyone may use
 *                it, and nobody can claim it.
 *   2. owner   — recorded in image_repository_owners for the caller.
 *   3. owned-by-other — recorded for any other user: rejected.
 *   4. fallback-owner — unclaimed, and the repository is the image the
 *                runner derives for an actor without one
 *                (`crawlee-cloud/actor-<name>`, `<IMAGE_REGISTRY>/actor-<name>`):
 *                owned implicitly by the user with the oldest image-less
 *                actor of that name; anyone else is rejected. Names are only
 *                unique per user, so without this a second user's
 *                same-named actor would run the first user's image.
 *   5. fallback-name — an unclaimed fallback repository with no implicit
 *                owner may only be claimed for an actor of that name
 *                (`crc push` of actor `foo` writes `…/actor-foo`); setting
 *                it on any other actor would squat another actor's name.
 *   6. namespace — under the caller's own prefix, IMAGE_OWNER_PREFIX with
 *                `{userId}` / `{username}` expanded (reserved usernames
 *                such as `library` and `crawlee-cloud` have no namespace).
 *   7. outside-namespace — IMAGE_OWNER_PREFIX is set: unclaimed
 *                repositories outside the caller's prefix are rejected.
 *   8. unclaimed — otherwise allowed; the caller is recorded as owner
 *                (first claim).
 */

/** A parsed, normalised image reference. */
export interface ParsedImageRef {
  /** Registry host (with port), lowercase; Docker Hub is `docker.io`. */
  registry: string;
  /** `registry/path`, lowercase, with Docker Hub's implicit `library/`. */
  repository: string;
  tag?: string;
  /** `sha256:<64 hex>` when the reference is digest-pinned. */
  digest?: string;
}

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const TAG_RE = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
// One path component (Docker distribution grammar): lowercase alnum runs
// joined by `.`, `_`, `__` or dashes.
const PATH_COMPONENT_RE = /^[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*$/;
const HOST_RE = /^[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?(?::[0-9]+)?$/;

const DOCKER_HUB_ALIASES = new Set(['docker.io', 'index.docker.io', 'registry-1.docker.io']);

/** Whether the first path component names a registry host. */
function isRegistryHost(component: string): boolean {
  return component.includes('.') || component.includes(':') || component === 'localhost';
}

function normalizeRegistry(host: string): string {
  const lower = host.toLowerCase();
  return DOCKER_HUB_ALIASES.has(lower) ? 'docker.io' : lower;
}

/**
 * Parse an image reference (`[host[:port]/]path[:tag][@sha256:...]`).
 * Returns null for anything Docker would not accept as a reference.
 */
export function parseImageRef(ref: string): ParsedImageRef | null {
  if (typeof ref !== 'string' || ref.length === 0 || ref.length > 512) return null;
  if (/\s/.test(ref)) return null;

  // Docker resolves `sha256:<hex>` and a bare hex name (6–64 chars) as a
  // local image ID, not a repository: such a reference would bypass the
  // per-repository ownership check against the runner's image cache.
  if (/^sha256:/i.test(ref) || /^[a-f0-9]{6,64}(:[^/]*)?$/i.test(ref)) return null;

  let name = ref;
  let digest: string | undefined;
  const at = name.indexOf('@');
  if (at !== -1) {
    digest = name.slice(at + 1);
    name = name.slice(0, at);
    if (!DIGEST_RE.test(digest)) return null;
  }

  let tag: string | undefined;
  const lastColon = name.lastIndexOf(':');
  if (lastColon > name.lastIndexOf('/')) {
    tag = name.slice(lastColon + 1);
    name = name.slice(0, lastColon);
    if (!TAG_RE.test(tag)) return null;
  }

  const components = name.split('/');
  let registry = 'docker.io';
  if (components.length > 1 && isRegistryHost(components[0]!)) {
    const host = components.shift()!;
    if (!HOST_RE.test(host)) return null;
    registry = normalizeRegistry(host);
  }
  if (registry === 'docker.io' && components.length === 1) components.unshift('library');
  if (components.length === 0 || !components.every((c) => PATH_COMPONENT_RE.test(c))) {
    return null;
  }

  return { registry, repository: `${registry}/${components.join('/')}`, tag, digest };
}

/**
 * Normalise a repository prefix the same way as a reference: lowercase, no
 * trailing slash, `docker.io/` when it names no registry host. Null when
 * empty.
 */
export function normalizeImagePrefix(prefix: string): string | null {
  const trimmed = prefix.trim().replace(/\/+$/, '');
  if (!trimmed) return null;
  const components = trimmed.split('/');
  if (isRegistryHost(components[0]!)) {
    components[0] = normalizeRegistry(components[0]!);
    return components.join('/').toLowerCase();
  }
  return `docker.io/${trimmed}`.toLowerCase();
}

/** A comma- or whitespace-separated prefix list (e.g. ALLOWED_IMAGE_PREFIXES). */
export function parseImagePrefixList(value: string | undefined): string[] {
  if (!value) return [];
  return value
    .split(/[\s,]+/)
    .map(normalizeImagePrefix)
    .filter((p): p is string => p !== null);
}

/** `repository` equals `prefix` or lies under it on a `/` boundary. */
export function repositoryHasPrefix(repository: string, prefix: string): boolean {
  return repository === prefix || repository.startsWith(`${prefix}/`);
}

/** Whether the image is under one of the allowlisted public prefixes. */
export function isPublicImage(image: ParsedImageRef, allowedPrefixes: string[]): boolean {
  return allowedPrefixes.some((p) => repositoryHasPrefix(image.repository, p));
}

/**
 * Usernames that never get an image namespace: their expansion would cover
 * Docker Hub's official images (`docker.io/library`) or the platform's own
 * local images (`crawlee-cloud/actor-<name>`). Also reserved at signup
 * (RESERVED_USERNAMES in the API); listed here too for users created
 * before that.
 */
export const RESERVED_NAMESPACE_USERNAMES: ReadonlySet<string> = new Set([
  'crawlee-cloud',
  'library',
]);

/**
 * Why an IMAGE_OWNER_PREFIX template can't be used, or null if it can (or
 * is empty). It must contain `{username}`: usernames are lowercase slugs
 * that are always valid repository path components. `{userId}` is refused:
 * user IDs are case-sensitive (repositories are lowercase, so two IDs could
 * share a namespace) and may start or end with `-`/`_`, which no
 * repository can. A template without a placeholder would give every user
 * the same namespace. Checked at startup by the API and the runner.
 */
export function imageOwnerPrefixProblem(template: string): string | null {
  if (!template.trim()) return null;
  if (template.includes('{userId}')) {
    return 'IMAGE_OWNER_PREFIX must not use {userId} (user IDs are case-sensitive and not always valid repository names); use {username}';
  }
  if (!template.includes('{username}')) {
    return 'IMAGE_OWNER_PREFIX must contain {username}; without it every user gets the same namespace';
  }
  return null;
}

/** The caller's namespace prefix from an IMAGE_OWNER_PREFIX template. */
export function expandOwnerPrefix(
  template: string,
  userId: string,
  username: string | null
): string | null {
  if (!template.trim()) return null;
  // An unknown identity must never expand to a shorter, shared prefix.
  if (template.includes('{username}') && !username) return null;
  if (template.includes('{username}') && RESERVED_NAMESPACE_USERNAMES.has(username!)) {
    return null;
  }
  if (template.includes('{userId}') && !userId) return null;
  return normalizeImagePrefix(
    template.replaceAll('{userId}', userId).replaceAll('{username}', username ?? '')
  );
}

export type ImageAccessDecision =
  | { allowed: true; reason: 'public' | 'namespace' | 'owner' | 'fallback-owner' | 'unclaimed' }
  | { allowed: false; reason: 'owned-by-other' | 'fallback-name' | 'outside-namespace' };

/** Allowed reasons after which the caller should be recorded as owner. */
export const CLAIMING_REASONS: ReadonlySet<string> = new Set([
  'namespace',
  'fallback-owner',
  'unclaimed',
]);

/**
 * The actor name when `repository` is a runner fallback image
 * (`docker.io/crawlee-cloud/actor-<name>` or `<IMAGE_REGISTRY>/actor-<name>`),
 * else null. Lowercase, like the repository.
 */
export function fallbackActorName(repository: string, imageRegistry: string): string | null {
  const bases = ['docker.io/crawlee-cloud'];
  const registry = imageRegistry ? normalizeImagePrefix(imageRegistry) : null;
  if (registry) bases.push(registry);
  for (const base of bases) {
    const prefix = `${base}/actor-`;
    if (!repository.startsWith(prefix)) continue;
    const name = repository.slice(prefix.length);
    if (name && !name.includes('/')) return name;
  }
  return null;
}

/** The ownership rule (see the module comment). Pure. */
export function decideImageAccess(input: {
  image: ParsedImageRef;
  userId: string;
  username: string | null;
  /** User ids recorded as owners of `image.repository`. */
  owners: string[];
  allowedPrefixes: string[];
  ownerPrefixTemplate: string;
  /**
   * fallbackActorName(image.repository, IMAGE_REGISTRY): the actor name when
   * the repository is a runner fallback image, else null/undefined.
   */
  fallbackName?: string | null;
  /**
   * For a fallback repository, the user owning the oldest image-less actor
   * of that name; null/undefined otherwise.
   */
  implicitOwner?: string | null;
  /** Name of the actor the image is being set on / run for; null if none. */
  actorName: string | null;
}): ImageAccessDecision {
  const { image, userId, username, owners, allowedPrefixes, ownerPrefixTemplate } = input;
  const { fallbackName, implicitOwner, actorName } = input;
  if (isPublicImage(image, allowedPrefixes)) return { allowed: true, reason: 'public' };

  if (owners.includes(userId)) return { allowed: true, reason: 'owner' };
  if (owners.length > 0) return { allowed: false, reason: 'owned-by-other' };
  if (implicitOwner) {
    return implicitOwner === userId
      ? { allowed: true, reason: 'fallback-owner' }
      : { allowed: false, reason: 'owned-by-other' };
  }
  if (fallbackName && actorName?.toLowerCase() !== fallbackName) {
    return { allowed: false, reason: 'fallback-name' };
  }

  const ownPrefix = expandOwnerPrefix(ownerPrefixTemplate, userId, username);
  if (ownPrefix && repositoryHasPrefix(image.repository, ownPrefix)) {
    return { allowed: true, reason: 'namespace' };
  }
  if (ownerPrefixTemplate.trim()) return { allowed: false, reason: 'outside-namespace' };
  return { allowed: true, reason: 'unclaimed' };
}

/** Operator-facing explanation of a rejection. */
export function describeImageDenial(
  ref: string,
  reason: 'owned-by-other' | 'fallback-name' | 'outside-namespace' | 'invalid'
): string {
  switch (reason) {
    case 'invalid':
      return `Invalid image reference: ${ref}`;
    case 'owned-by-other':
      return `Image ${ref} belongs to a repository owned by another user`;
    case 'fallback-name':
      return `Image ${ref} is the platform's default image name for another actor name; it can only be set on your actor of that name`;
    case 'outside-namespace':
      return `Image ${ref} is outside your image namespace (IMAGE_OWNER_PREFIX) and not an allowed public image (ALLOWED_IMAGE_PREFIXES)`;
  }
}
