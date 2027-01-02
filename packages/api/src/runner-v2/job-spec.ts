/**
 * The job spec a v2 runner starts a run from (see packages/runner-v2,
 * "Running Actors", and its jobSpec.ts `JobSpec` / `validateJobSpec`).
 *
 * The spec names a digest-pinned image only: a v2 runner never runs a tag.
 * An actor's image is pinned when `crc push` recorded its registry digest
 * (`imageDigest`, or a `@sha256:` reference) or, for an image that exists
 * only on the runner's machine, its local image ID (`imageId`). An actor
 * without either cannot run on a v2 runner; such a run fails at once.
 *
 * The environment is the v1 runner's, built by the same code
 * (lib/actor-env.ts, a byte-identical copy of the runner's): platform
 * variables with a fresh per-run token (auth/run-tokens.ts mintRunToken),
 * then actor env, then runtime env, reserved platform variables protected.
 * The run's INPUT is already in its default key-value store (the API wrote
 * it when the run was created), so `input` is null.
 */
import { buildPlatformEnv, mergeActorEnv } from '../lib/actor-env.js';
import type { JobSpecProxy } from '@crawlee-cloud/runner-protocol';
import { parseImageRef } from '../lib/image-policy.js';

/** Mirrors packages/runner-v2/src/jobSpec.ts `JobSpec` (the fields this host sets). */
export interface JobSpec {
  v: 1;
  runId: string;
  epoch: number;
  workspaceId: string;
  runnerId: string;
  issuedAt: string;
  expiresAt: string;
  image: { ref: string; digest: string; source: 'registry' | 'local' };
  container: { image: string };
  memoryMb: number;
  timeoutSecs: number | null;
  env: Record<string, string>;
  input: null;
  storageMode: 'host';
  /** Set when the run has proxy credentials (proxy.ts): the runner's per-run gateway. */
  proxy?: JobSpecProxy;
}

/** How long an issued spec stays valid: well past the 10 s offer timeout, short enough to be useless later. */
export const SPEC_VALIDITY_MS = 60_000;

export interface PinnedImage {
  /** The image as written, without tag or digest (what the runner pulls, or finds by tag). */
  ref: string;
  digest: string;
  source: 'registry' | 'local';
  /** The reference the image policy is checked against. */
  policyRef: string;
}

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const ENV_NAME_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** `ghcr.io/a/b:1@sha256:..` → `ghcr.io/a/b`. */
function stripTagAndDigest(ref: string): string {
  const name = ref.split('@')[0]!;
  const lastColon = name.lastIndexOf(':');
  return lastColon > name.lastIndexOf('/') ? name.slice(0, lastColon) : name;
}

/**
 * The digest-pinned image of an actor, or a reason it has none. Prefers the
 * registry digest (the runner pulls it and checks RepoDigests) over the
 * local image ID (the runner runs it only if its machine already holds that
 * image under the same repository).
 */
export function pinActorImage(
  dro: { image?: string; imageDigest?: string; imageId?: string } | null | undefined,
  fallbackImage?: string
): PinnedImage | { error: string; unpinned?: { image: string; ref: string } } {
  // an image-less actor runs its default image, as on v1 runners (image-guard.ts)
  const image = dro?.image ?? fallbackImage;
  if (!image) {
    return {
      error:
        'runner protocol v2 runs only actors with an image (push the actor with crc push, or set IMAGE_REGISTRY)',
    };
  }
  const parsed = parseImageRef(image);
  if (!parsed) return { error: `the actor's image ${image} is not a valid image reference` };
  const ref = stripTagAndDigest(image);
  const digest = parsed.digest ?? (dro?.image ? dro.imageDigest : undefined);
  if (digest && DIGEST_RE.test(digest)) {
    return { ref, digest, source: 'registry', policyRef: image };
  }
  if (dro?.image && dro.imageId && DIGEST_RE.test(dro.imageId)) {
    return { ref, digest: dro.imageId, source: 'local', policyRef: image };
  }
  return {
    error: `the actor's image ${image} is not pinned: runner protocol v2 needs its registry digest or local image ID (push the actor with crc push)`,
    unpinned: { image, ref },
  };
}

export interface RunForSpec {
  id: string;
  actor_id: string;
  user_id: string | null;
  default_dataset_id: string;
  default_key_value_store_id: string;
  default_request_queue_id: string;
  timeout_secs: number | null;
  memory_mbytes: number | null;
}

/** Pure: the spec for one offer, from what the host looked up. */
export function buildJobSpec(input: {
  run: RunForSpec;
  epoch: number;
  workspaceId: string;
  runnerId: string;
  image: PinnedImage;
  token: string;
  apiBaseUrl: string;
  actorEnv: Record<string, string>;
  runtimeEnv: Record<string, string>;
  defaultMemoryMb: number;
  now: number;
  proxy?: JobSpecProxy | null;
}): { spec: JobSpec; blocked: string[] } {
  const { run, image } = input;
  const memoryMb = run.memory_mbytes ?? input.defaultMemoryMb;
  // 0 (or unset) is no limit, as in Apify; the platform env still needs a
  // deadline, and the v1 runner's default is an hour.
  const timeoutSecs = run.timeout_secs && run.timeout_secs > 0 ? run.timeout_secs : null;
  const platformEnv = buildPlatformEnv({
    runId: run.id,
    actorId: run.actor_id,
    ...(run.user_id ? { userId: run.user_id } : {}),
    apiBaseUrl: input.apiBaseUrl,
    token: input.token,
    defaultDatasetId: run.default_dataset_id,
    defaultKeyValueStoreId: run.default_key_value_store_id,
    defaultRequestQueueId: run.default_request_queue_id,
    memoryMbytes: memoryMb,
    timeoutSecs: timeoutSecs ?? 3600,
    now: input.now,
  });
  const merged = mergeActorEnv(platformEnv, input.actorEnv, input.runtimeEnv);
  // A v2 runner declines a spec with a name it can't pass to Docker, or a value that isn't a string
  // (runner-v2 validateJobSpec): such variables are left out, and reported like reserved ones.
  const env: Record<string, string> = {};
  const blocked = [...merged.blocked];
  for (const [key, value] of Object.entries(merged.env)) {
    if (ENV_NAME_RE.test(key) && typeof value === 'string') env[key] = value;
    else blocked.push(key);
  }
  return {
    spec: {
      v: 1,
      runId: run.id,
      epoch: input.epoch,
      workspaceId: input.workspaceId,
      runnerId: input.runnerId,
      issuedAt: new Date(input.now).toISOString(),
      expiresAt: new Date(input.now + SPEC_VALIDITY_MS).toISOString(),
      image: { ref: image.ref, digest: image.digest, source: image.source },
      container: { image: `${image.ref}@${image.digest}` },
      memoryMb,
      timeoutSecs,
      env,
      input: null,
      storageMode: 'host',
      // the runner sets APIFY_PROXY_* to its gateway; the account's password never enters the env
      ...(input.proxy ? { proxy: input.proxy } : {}),
    },
    blocked,
  };
}
