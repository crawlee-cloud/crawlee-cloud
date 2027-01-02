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
 * `ghcr.io/org/actor-x` covers every tag and digest of it). Ownership is
 * checked before the caller's namespace, so a namespace that happens to
 * cover someone else's repository (a username such as `library` or
 * `actor-foo`) never overrides it:
 *
 *   1. public  — under a prefix in ALLOWED_IMAGE_PREFIXES: anyone may use
 *                it, and nobody can claim it.
 *   2. owner   — recorded in image_repository_owners for the caller.
 *   3. owned-by-other — recorded for any other user: rejected.
 *   4. namespace — under the caller's own prefix, IMAGE_OWNER_PREFIX with
 *                `{username}` expanded (reserved usernames such as
 *                `library` and `crawlee-cloud` have no namespace).
 *   5. outside-namespace — IMAGE_OWNER_PREFIX is set: unclaimed
 *                repositories outside the caller's prefix are rejected.
 *   6. unclaimed — otherwise allowed; the caller is recorded as owner
 *                (first claim).
 *
 * The runner's name-derived fallback images (`crawlee-cloud/actor-<name>`,
 * `<IMAGE_REGISTRY>/actor-<name>`) follow the same rule. Their owners at
 * upgrade time were recorded once by the migration (fallbackRepositories,
 * migrateImageOwnership in the API); ownership is never inferred from
 * actor names at run time, since names are only unique per user and can
 * be changed.
 *
 * Before the rule, the optional operator allow-list RUNNER_ALLOWED_IMAGES
 * (parseAllowedImages) applies to every user, admins included: an image
 * outside it is refused and never claimed.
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
 * RUNNER_ALLOWED_IMAGES: the operator's allow-list of actor images.
 * Optional; unset (or empty) allows every image, as before. When set, an
 * image must match one of its patterns whoever uses it, admins included,
 * and it is checked before the ownership rule (a refused image is never
 * claimed). The same variable and `*` syntax as runner-v2's (required
 * there; packages/runner-v2/src/allowedImages.ts), except that patterns
 * are normalised like references and ones with a tag are refused:
 *
 *   - Comma- (or whitespace-) separated. `*` matches any characters, `/`
 *     included; anything else is literal. A pattern ending in `/` is a
 *     prefix: `ghcr.io/acme/` means `ghcr.io/acme/*`.
 *   - Matched against the normalised *repository* (tag and digest
 *     stripped), so `ghcr.io/acme/*` allows `ghcr.io/acme/x:1.0` and
 *     `ghcr.io/acme/x@sha256:…`. A pattern is normalised the same way as a
 *     reference (lowercase, Docker Hub aliases, `docker.io/` when the
 *     first component names no registry host, `library/` for one-name
 *     Docker Hub images): `redis`, `docker.io/redis` and
 *     `docker.io/library/redis` are one pattern, and
 *     `crawlee-cloud/actor-*` matches the runner's local fallback images.
 *     A pattern whose first component contains `*` is matched as written
 *     against the whole repository, registry host included
 *     (`*.example.com/actors/*`).
 *   - Patterns name repositories: one with a tag or digest is refused, as
 *     is a bare `*` (leave the variable unset to allow everything).
 */
export interface ImageAllowPattern {
  /** The pattern as configured. */
  source: string;
  re: RegExp;
}

const ALLOW_PATTERN_RE = /^[a-zA-Z0-9*][a-zA-Z0-9._:/*-]*$/;

function escapeRegExp(s: string): string {
  return s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');
}

function normalizeAllowPattern(pattern: string): string {
  const components = pattern.replace(/\/$/, '/*').toLowerCase().split('/');
  if (components[0]!.includes('*')) return components.join('/');
  let registry = 'docker.io';
  if (components.length > 1 && isRegistryHost(components[0]!)) {
    registry = normalizeRegistry(components.shift()!);
  }
  if (registry === 'docker.io' && components.length === 1) components.unshift('library');
  return `${registry}/${components.join('/')}`;
}

/**
 * Parse RUNNER_ALLOWED_IMAGES. Null when unset or empty (every image is
 * allowed); throws on an invalid pattern (see allowedImagesProblem).
 */
export function parseAllowedImages(value: string | undefined): ImageAllowPattern[] | null {
  if (!value || !value.trim()) return null;
  const parts = value.split(/[\s,]+/).filter(Boolean);
  if (parts.length === 0) throw new Error('RUNNER_ALLOWED_IMAGES lists no images');
  return parts.map((source) => {
    if (!ALLOW_PATTERN_RE.test(source)) {
      throw new Error(`RUNNER_ALLOWED_IMAGES has an invalid pattern: ${source}`);
    }
    if (source === '*') {
      throw new Error(
        'RUNNER_ALLOWED_IMAGES can\'t be "*": leave it unset to allow every image, or name the registry paths your images use'
      );
    }
    const normalized = normalizeAllowPattern(source);
    // A ':' after the registry host is a tag: patterns name repositories.
    const path = normalized.slice(normalized.indexOf('/') + 1);
    if (path.includes(':')) {
      throw new Error(
        `RUNNER_ALLOWED_IMAGES pattern ${source} has a tag; patterns name repositories (tag and digest are not matched)`
      );
    }
    const re = new RegExp(`^${normalized.split('*').map(escapeRegExp).join('.*')}$`);
    return { source, re };
  });
}

/** Why a RUNNER_ALLOWED_IMAGES value can't be used, or null if it can. */
export function allowedImagesProblem(value: string | undefined): string | null {
  try {
    parseAllowedImages(value);
    return null;
  } catch (err) {
    return (err as Error).message;
  }
}

/** Whether the allow-list admits the image (null: no allow-list, all allowed). */
export function isImageAllowlisted(
  image: ParsedImageRef,
  patterns: ImageAllowPattern[] | null
): boolean {
  if (patterns === null) return true;
  return patterns.some((p) => p.re.test(image.repository));
}

/** Operator-facing explanation of an allow-list refusal. */
export function describeImageNotAllowlisted(ref: string): string {
  return `Image not allowed by RUNNER_ALLOWED_IMAGES: ${ref}`;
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
  // A repository prefix: no tag or digest. Judged on a sample expansion:
  // a ':' in the first component is a registry port only when that
  // component is a host (has a '.' or is localhost), e.g.
  // `{username}.registry.example:5000/team`.
  const components = template
    .trim()
    .replace(/\/+$/, '')
    .replaceAll('{username}', 'user')
    .split('/');
  const hasTag = components.some((c, i) => {
    if (!c.includes(':')) return false;
    if (i > 0) return true;
    const host = c.slice(0, c.indexOf(':'));
    return !(host.includes('.') || host === 'localhost');
  });
  if (hasTag || template.includes('@')) {
    return 'IMAGE_OWNER_PREFIX must be a repository prefix without a tag or digest, e.g. registry.example.com/{username}';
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
  // `actor-*` would make the namespace a runner fallback repository
  // (<registry>/actor-<name>), i.e. another actor's default image.
  if (
    template.includes('{username}') &&
    (RESERVED_NAMESPACE_USERNAMES.has(username!) || username!.startsWith('actor-'))
  ) {
    return null;
  }
  if (template.includes('{userId}') && !userId) return null;
  return normalizeImagePrefix(
    template.replaceAll('{userId}', userId).replaceAll('{username}', username ?? '')
  );
}

export type ImageAccessDecision =
  | { allowed: true; reason: 'public' | 'namespace' | 'owner' | 'unclaimed' | 'admin' }
  | { allowed: false; reason: 'owned-by-other' | 'outside-namespace' };

/** Allowed reasons after which the caller should be recorded as owner. */
export const CLAIMING_REASONS: ReadonlySet<string> = new Set(['namespace', 'unclaimed']);

/**
 * The repositories of the runner's fallback images for an actor without
 * an image (`crawlee-cloud/actor-<name>`, plus `<IMAGE_REGISTRY>/actor-<name>`
 * when a registry is set), normalised like parseImageRef. Used once, by
 * the ownership migration, to record who already ran those images.
 */
export function fallbackRepositories(actorName: string, imageRegistry: string): string[] {
  const name = actorName.toLowerCase();
  const repositories = [`docker.io/crawlee-cloud/actor-${name}`];
  const registry = imageRegistry ? normalizeImagePrefix(imageRegistry) : null;
  // Parsed like the runner's reference, so a host-only Docker Hub registry
  // (`docker.io`) gets its implicit `library/` as well.
  const parsed = registry ? parseImageRef(`${registry}/actor-${name}:latest`) : null;
  if (parsed) repositories.push(parsed.repository);
  return repositories;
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
   * The caller has the admin role (the operator). Admins may use any
   * image; they still claim unclaimed ones so that a later non-admin user
   * can't take them over.
   */
  isAdmin?: boolean;
}): ImageAccessDecision {
  const { image, userId, username, owners, allowedPrefixes, ownerPrefixTemplate } = input;
  const isAdmin = input.isAdmin === true;
  if (isPublicImage(image, allowedPrefixes)) return { allowed: true, reason: 'public' };

  if (owners.includes(userId)) return { allowed: true, reason: 'owner' };
  if (owners.length > 0) {
    return isAdmin
      ? { allowed: true, reason: 'admin' }
      : { allowed: false, reason: 'owned-by-other' };
  }

  const ownPrefix = expandOwnerPrefix(ownerPrefixTemplate, userId, username);
  if (ownPrefix && repositoryHasPrefix(image.repository, ownPrefix)) {
    return { allowed: true, reason: 'namespace' };
  }
  if (ownerPrefixTemplate.trim() && !isAdmin) {
    return { allowed: false, reason: 'outside-namespace' };
  }
  return { allowed: true, reason: 'unclaimed' };
}

/** Operator-facing explanation of a rejection. */
export function describeImageDenial(
  ref: string,
  reason: 'owned-by-other' | 'outside-namespace' | 'invalid'
): string {
  switch (reason) {
    case 'invalid':
      return `Invalid image reference: ${ref}`;
    case 'owned-by-other':
      return `Image ${ref} belongs to a repository owned by another user`;
    case 'outside-namespace':
      return `Image ${ref} is outside your image namespace (IMAGE_OWNER_PREFIX) and not an allowed public image (ALLOWED_IMAGE_PREFIXES)`;
  }
}
