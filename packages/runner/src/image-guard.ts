/**
 * Runner-side image checks.
 *
 * - assertImageAllowlisted: the operator's RUNNER_ALLOWED_IMAGES
 *   allow-list, for every user (admins included), checked by
 *   resolveRunImage before ownership and again by executeRun on the
 *   reference that reaches Docker, before any pull or container create
 *   (a cached image skips the pull, so a pull-time check would not do).
 * - resolveRunImage / checkRunImageAllowed: re-checks, when a run is
 *   claimed, that the run's resolved image is allowed for the run owner
 *   (rule in image-policy.ts), recording first claims like the API.
 *   Defence in depth: the API checks on write, but the database can be
 *   written by older API versions, and the name-based fallback image
 *   (`<IMAGE_REGISTRY>/actor-<name>:latest`, `crawlee-cloud/actor-<name>`)
 *   never passes through the API at all.
 * - planImageFetch / ensureImage: which reference to run, whether the local
 *   image cache may be reused, and whether the registry credential may be
 *   sent. Pure / injectable for tests, like followPull in docker.ts.
 */

import {
  parseImageRef,
  parseImagePrefixList,
  normalizeImagePrefix,
  repositoryHasPrefix,
  isPublicImage,
  parseAllowedImages,
  isImageAllowlisted,
  describeImageNotAllowlisted,
  decideImageAccess,
  describeImageDenial,
  CLAIMING_REASONS,
  type ImageAccessDecision,
} from './image-policy.js';

export interface ImagePolicyConfig {
  /** ALLOWED_IMAGE_PREFIXES (raw env value). */
  allowedImagePrefixes: string;
  /** IMAGE_OWNER_PREFIX template (raw env value). */
  imageOwnerPrefix: string;
  /** IMAGE_REGISTRY (raw env value); empty when not configured. */
  imageRegistry: string;
  /** RUNNER_ALLOWED_IMAGES (raw env value); unset or empty allows every image. */
  runnerAllowedImages?: string;
}

/**
 * The image is outside RUNNER_ALLOWED_IMAGES. A policy refusal, not an
 * infrastructure failure: the message has no "Image pull failed" prefix,
 * so the infra retry floor never re-runs it.
 */
export class ImageNotAllowedError extends Error {
  constructor(ref: string) {
    super(describeImageNotAllowlisted(ref));
    this.name = 'ImageNotAllowedError';
  }
}

/**
 * Throw ImageNotAllowedError unless `ref` matches RUNNER_ALLOWED_IMAGES
 * (raw env value; validated at startup). Unparseable references are left
 * to the ownership check, which refuses them.
 */
export function assertImageAllowlisted(ref: string, runnerAllowedImages: string | undefined): void {
  const patterns = parseAllowedImages(runnerAllowedImages);
  if (patterns === null) return;
  const image = parseImageRef(ref);
  if (!image || !isImageAllowlisted(image, patterns)) throw new ImageNotAllowedError(ref);
}

export type RunImageCheck =
  | { allowed: true; reason: Extract<ImageAccessDecision, { allowed: true }>['reason'] }
  | { allowed: false; message: string };

interface QueryClient {
  query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }>;
}
interface PoolLike extends QueryClient {
  connect: () => Promise<QueryClient & { release: (err?: Error) => void }>;
}

const MISSING_TABLE_MESSAGE =
  'Image ownership table image_repository_owners is missing — run the API database migrations (npm run db:migrate) before starting runs';

/**
 * Whether the run owner may run `ref`, recording the owner when the image
 * was unclaimed (as the API does on write). Same per-repository advisory
 * lock as the API, so a run and an API write can't both claim it.
 */
export async function checkRunImageAllowed(
  db: PoolLike,
  ref: string,
  userId: string | null,
  cfg: ImagePolicyConfig
): Promise<RunImageCheck> {
  const image = parseImageRef(ref);
  if (!image) return { allowed: false, message: describeImageDenial(ref, 'invalid') };

  const allowedPrefixes = parseImagePrefixList(cfg.allowedImagePrefixes);
  if (isPublicImage(image, allowedPrefixes)) return { allowed: true, reason: 'public' };

  let username: string | null = null;
  let isAdmin = false;
  if (userId) {
    const u = await db.query('SELECT username, role FROM users WHERE id = $1', [userId]);
    const row = u.rows[0] as { username?: string | null; role?: string | null } | undefined;
    username = row?.username ?? null;
    isAdmin = row?.role === 'admin';
  }

  const client = await db.connect();
  let releaseError: Error | undefined;
  try {
    await client.query('BEGIN');
    await client.query(`SELECT pg_advisory_xact_lock(hashtextextended($1, 0))`, [
      `image-repo:${image.repository}`,
    ]);
    let owners: string[];
    try {
      const res = await client.query(
        'SELECT user_id FROM image_repository_owners WHERE repository = $1',
        [image.repository]
      );
      owners = (res.rows as { user_id: string }[]).map((r) => r.user_id);
    } catch (err) {
      // Fail closed: without the table there is no ownership to check.
      if ((err as { code?: string }).code === '42P01') {
        await client.query('ROLLBACK');
        return { allowed: false, message: MISSING_TABLE_MESSAGE };
      }
      throw err;
    }

    const decision = decideImageAccess({
      image,
      // A run without an owner (legacy rows) never matches an owner or a
      // namespace: it may only use public or unclaimed images.
      userId: userId ?? '',
      username,
      owners,
      allowedPrefixes,
      ownerPrefixTemplate: cfg.imageOwnerPrefix,
      isAdmin,
    });
    if (decision.allowed && userId && CLAIMING_REASONS.has(decision.reason)) {
      await client.query(
        `INSERT INTO image_repository_owners (repository, user_id, source)
         VALUES ($1, $2, 'claim')
         ON CONFLICT (repository, user_id) DO NOTHING`,
        [image.repository, userId]
      );
    }
    await client.query('COMMIT');
    return decision.allowed
      ? { allowed: true, reason: decision.reason }
      : { allowed: false, message: describeImageDenial(ref, decision.reason) };
  } catch (err) {
    await client.query('ROLLBACK').catch((e: unknown) => {
      releaseError = e as Error;
    });
    throw err;
  } finally {
    client.release(releaseError);
  }
}

/** The actor fields image resolution reads. */
export interface RunImageActor {
  name: string;
  default_run_options: { image?: string; imageDigest?: string; imageId?: string } | null;
}

/**
 * The image a run uses — the actor's explicit image, else
 * `<IMAGE_REGISTRY>/actor-<name>:latest`, else the local
 * `crawlee-cloud/actor-<name>:latest` — after checking it against
 * RUNNER_ALLOWED_IMAGES (ImageNotAllowedError) and that it is allowed for
 * the run owner (`Image not allowed: …`). The recorded
 * digest/ID only ever describe the explicit image.
 */
export async function resolveRunImage(
  actor: RunImageActor,
  userId: string | null,
  db: PoolLike,
  cfg: ImagePolicyConfig
): Promise<{ image: string; imageDigest?: string; imageId?: string }> {
  const dro = actor.default_run_options;
  let image: string;
  if (dro?.image) {
    image = dro.image;
  } else if (cfg.imageRegistry) {
    // The `actor-` prefix matches what `crc push` writes (local and GHCR).
    image = `${cfg.imageRegistry}/actor-${actor.name}:latest`;
  } else {
    image = `crawlee-cloud/actor-${actor.name}:latest`;
  }

  // Before ownership, so a refused image is never claimed.
  assertImageAllowlisted(image, cfg.runnerAllowedImages);
  const check = await checkRunImageAllowed(db, image, userId, cfg);
  if (!check.allowed) throw new Error(`Image not allowed: ${check.message}`);

  if (!dro?.image) return { image };
  return {
    image,
    ...(dro.imageDigest ? { imageDigest: dro.imageDigest } : {}),
    ...(dro.imageId ? { imageId: dro.imageId } : {}),
  };
}

/**
 * How to obtain the image for a run:
 * - digest:      run `repository@digest`; a cached image is reused only
 *                when its RepoDigests record that exact repository@digest
 *                (hasRepoDigest), else it is pulled.
 * - verify-id:   run the tag, but only if the local image's ID equals the
 *                one `crc push` recorded (pulling once if it doesn't).
 * - always-pull: legacy (no digest recorded), image under IMAGE_REGISTRY —
 *                pulled every run, as before.
 * - tag-cache:   legacy (no digest recorded), any other image — reuse the
 *                cached tag if present, else pull. Locally built images
 *                without a registry can only run this way.
 */
export interface ImageFetchPlan {
  runRef: string;
  mode: 'digest' | 'verify-id' | 'always-pull' | 'tag-cache';
  expectedId?: string;
  /** Resolve registry credentials for the pull (registry-auth.ts). */
  useRegistryAuth: boolean;
}

/** The reference as written, without its tag and digest. */
function stripTagAndDigest(ref: string): string {
  const name = ref.split('@')[0]!;
  const lastColon = name.lastIndexOf(':');
  return lastColon > name.lastIndexOf('/') ? name.slice(0, lastColon) : name;
}

export function planImageFetch(input: {
  ref: string;
  imageDigest?: string;
  imageId?: string;
  /** IMAGE_REGISTRY (e.g. `ghcr.io/org`); empty when not configured. */
  imageRegistry: string;
  /** Normalised REGISTRY_AUTH_PREFIXES (parseImagePrefixList). */
  registryAuthPrefixes?: string[];
  isPublic: boolean;
}): ImageFetchPlan {
  const parsed = parseImageRef(input.ref);
  const registryPrefix = input.imageRegistry ? normalizeImagePrefix(input.imageRegistry) : null;
  const underRegistry =
    !!parsed && !!registryPrefix && repositoryHasPrefix(parsed.repository, registryPrefix);
  // Credentials only for repositories the operator configured for them:
  // under IMAGE_REGISTRY or a REGISTRY_AUTH_PREFIXES entry — never for
  // public images, nor for arbitrary repositories on a host the runner's
  // Docker config happens to hold credentials for (a user could otherwise
  // first-claim a private repository the runner can read). Which
  // credential is used is resolved per registry by resolveRegistryAuth.
  const underAuthPrefix =
    !!parsed &&
    (input.registryAuthPrefixes ?? []).some((p) => repositoryHasPrefix(parsed.repository, p));
  const useRegistryAuth = !input.isPublic && (underRegistry || underAuthPrefix);

  const digest = parsed?.digest ?? input.imageDigest;
  if (digest) {
    return { runRef: `${stripTagAndDigest(input.ref)}@${digest}`, mode: 'digest', useRegistryAuth };
  }
  if (input.imageId) {
    return {
      runRef: withExplicitTag(input.ref),
      mode: 'verify-id',
      expectedId: input.imageId,
      useRegistryAuth,
    };
  }
  return {
    runRef: withExplicitTag(input.ref),
    mode: underRegistry ? 'always-pull' : 'tag-cache',
    useRegistryAuth,
  };
}

/**
 * The local image is not the one recorded at push time. Not an
 * infrastructure failure: retrying on another host would not help.
 */
export class ImageMismatchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageMismatchError';
  }
}

/** Docker operations ensureImage needs (injectable for tests). */
export interface ImageDeps {
  inspect: (ref: string) => Promise<{ Id: string; RepoDigests?: string[] | null }>;
  pull: (ref: string, useRegistryAuth: boolean) => Promise<void>;
  log: (level: 'INFO' | 'WARN', message: string) => Promise<void>;
  /** Give a digest-pulled image a tag so the dangling prune keeps it. */
  tagPinned?: (digestRef: string) => Promise<void>;
}

async function localId(deps: ImageDeps, ref: string): Promise<string | null> {
  try {
    return (await deps.inspect(ref)).Id;
  } catch {
    return null;
  }
}

/**
 * Whether the daemon has `repository@digest` as *that repository's* image:
 * its RepoDigests (familiar form, e.g. `redis@sha256:…`) must name the same
 * normalised repository and digest. A bare inspect hit is not enough: with
 * the classic (graphdriver) image store a digest reference can resolve by
 * image ID, so `<any-repo>@sha256:<id>` would reuse another user's cached
 * private image without a pull — and without the registry checking that
 * the repository is readable.
 */
export async function hasRepoDigest(deps: ImageDeps, digestRef: string): Promise<boolean> {
  const wanted = parseImageRef(digestRef);
  if (!wanted?.digest) return false;
  let repoDigests: string[];
  try {
    repoDigests = (await deps.inspect(digestRef)).RepoDigests ?? [];
  } catch {
    return false;
  }
  return repoDigests.some((entry) => {
    const have = parseImageRef(entry);
    return have?.repository === wanted.repository && have.digest === wanted.digest;
  });
}

/**
 * `name` → `name:latest`. A reference with an explicit tag is always looked
 * up by name; without one, Docker may resolve a hex-like name as an image ID
 * and hit another repository's cached image.
 */
export function withExplicitTag(ref: string): string {
  if (ref.includes('@')) return ref;
  const lastColon = ref.lastIndexOf(':');
  return lastColon > ref.lastIndexOf('/') ? ref : `${ref}:latest`;
}

/** Make the plan's image available locally, honouring its cache policy. */
export async function ensureImage(deps: ImageDeps, plan: ImageFetchPlan): Promise<void> {
  const { runRef } = plan;
  switch (plan.mode) {
    case 'digest':
    case 'tag-cache': {
      // Tag references are resolved by name (withExplicitTag); a digest hit
      // must also be recorded for this repository (hasRepoDigest).
      const cached =
        plan.mode === 'digest'
          ? await hasRepoDigest(deps, runRef)
          : (await localId(deps, runRef)) !== null;
      if (cached) {
        await deps.log('INFO', `Image ${runRef} already exists locally`);
        return;
      }
      await deps.pull(runRef, plan.useRegistryAuth);
      if (plan.mode === 'digest' && deps.tagPinned) {
        try {
          await deps.tagPinned(runRef);
        } catch (err) {
          await deps.log('WARN', `Could not tag pinned image ${runRef}: ${(err as Error).message}`);
        }
      }
      return;
    }
    case 'always-pull':
      await deps.pull(runRef, plan.useRegistryAuth);
      return;
    case 'verify-id': {
      if ((await localId(deps, runRef)) === plan.expectedId) {
        await deps.log(
          'INFO',
          `Image ${runRef} already exists locally (ID matches the pushed build)`
        );
        return;
      }
      await deps.log(
        'WARN',
        `Local image ${runRef} is missing or differs from the build recorded by crc push; pulling`
      );
      try {
        await deps.pull(runRef, plan.useRegistryAuth);
      } catch {
        // Not pullable (local-only build): fall through to the mismatch error.
      }
      const id = await localId(deps, runRef);
      if (id !== plan.expectedId) {
        throw new ImageMismatchError(
          `Image ${runRef} does not match the build recorded by crc push (expected ID ${String(plan.expectedId)}, found ${id ?? 'none'}). Re-run crc push for this actor.`
        );
      }
      return;
    }
  }
}
