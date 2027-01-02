/**
 * Tag → digest, for actors whose image is not pinned (an image set by hand,
 * an image-less actor's default `<IMAGE_REGISTRY>/actor-<name>:latest`, a
 * `crc push` that could not read the digest).
 *
 * Why pin at all: a v2 runner runs exactly the image its signed job spec
 * names, so the spec must name bits, not a tag that can move after
 * signing. runner-protocol's shared `checkJobSpec` refuses an unpinned
 * image (`image_not_pinned`), so the API resolves the tag here, at offer
 * time, with the OCI distribution API (`GET /v2/<name>/manifests/<tag>`,
 * anonymous or basic-auth bearer tokens), and signs the digest it got.
 * The runner then pulls `repo@digest` and checks it, as for a pushed image.
 *
 * Requests to a registry the actor's image names go through safe-http (SSRF
 * guard: public addresses only, https only). The operator's own registries,
 * the host of IMAGE_REGISTRY and the hosts in RUNNER_V2_INSECURE_REGISTRIES,
 * are trusted: they are reached directly (they may be on a private network
 * or on localhost), and only the latter over plain http.
 * IMAGE_REGISTRY_USER / IMAGE_REGISTRY_TOKEN are sent only to the host of
 * IMAGE_REGISTRY. An image that exists only on runner machines (a local
 * build with no recorded image ID) cannot be resolved: the run fails with
 * a message saying to push it with `crc push`.
 */
import { createHash } from 'node:crypto';
import { config } from '../config.js';
import { parseImageRef } from '../lib/image-policy.js';
import { safeRequest, SafeRequestError, type SafeResponse } from '../lib/safe-http.js';

/** safe-http's public messages name webhooks; these name the registry. */
const REASONS: Record<string, string> = {
  INVALID_URL: 'its URL is not usable',
  BLOCKED:
    'it is on a private network (list it in RUNNER_V2_INSECURE_REGISTRIES or IMAGE_REGISTRY)',
  DNS: 'its host could not be resolved',
  TIMEOUT: 'it did not answer in time',
  NETWORK: 'the connection failed',
  TOO_MANY_REDIRECTS: 'it redirected too many times',
};

const DIGEST_RE = /^sha256:[a-f0-9]{64}$/;
const MANIFEST_TYPES = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');
const MAX_MANIFEST_BYTES = 4 * 1024 * 1024;
const TIMEOUT_MS = 15_000;
const CACHE_MS = 30_000;

export class ImageResolveError extends Error {}

type Send = typeof safeRequest;

/**
 * A request to an operator-trusted registry: no address guard (it may be on
 * localhost), same response shape and limits as safe-http.
 */
export const trustedRequest: Send = async (url, o = {}) => {
  let r: Response;
  try {
    r = await fetch(url, {
      method: o.method ?? 'GET',
      headers: o.headers ?? {},
      redirect: 'follow',
      signal: AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS),
    });
  } catch (err) {
    throw new SafeRequestError((err as Error).name === 'TimeoutError' ? 'TIMEOUT' : 'NETWORK');
  }
  const buf = Buffer.from(await r.arrayBuffer());
  const max = o.maxResponseBytes ?? MAX_MANIFEST_BYTES;
  const headers: Record<string, string> = {};
  r.headers.forEach((v, k) => (headers[k] = v));
  return {
    status: r.status,
    ok: r.ok,
    body: buf.subarray(0, max).toString('utf8'),
    truncated: buf.length > max,
    url: r.url,
    headers,
    privateTarget: true,
  };
};

function hostOf(imageRegistry: string): string | null {
  if (!imageRegistry) return null;
  const parsed = parseImageRef(`${imageRegistry.replace(/\/+$/, '')}/x`);
  return parsed?.registry ?? null;
}

const cache = new Map<string, { digest: string; at: number }>();

/** Tests only. */
export function _clearImageResolveCache(): void {
  cache.clear();
}

/** The digest `image` (a tagged reference) names now; throws ImageResolveError. */
export async function resolveImageDigest(
  image: string,
  send?: Send,
  now: () => number = Date.now
): Promise<string> {
  const hit = cache.get(image);
  if (hit && now() - hit.at < CACHE_MS) return hit.digest;
  const parsed = parseImageRef(image);
  if (!parsed) throw new ImageResolveError(`${image} is not a valid image reference`);
  if (parsed.digest) return parsed.digest;
  const registry = parsed.registry;
  const apiHost = registry === 'docker.io' ? 'registry-1.docker.io' : registry;
  const name = parsed.repository.slice(registry.length + 1);
  const tag = parsed.tag ?? 'latest';
  const trustedHost = hostOf(config.imageRegistry);
  const insecure = config.runnerV2InsecureRegistries.includes(registry);
  const trusted = registry === trustedHost || insecure;
  const scheme = insecure ? 'http' : 'https';
  const basic =
    registry === trustedHost && config.imageRegistryUser && config.imageRegistryToken
      ? 'Basic ' +
        Buffer.from(`${config.imageRegistryUser}:${config.imageRegistryToken}`).toString('base64')
      : null;
  send ??= trusted ? trustedRequest : safeRequest;
  const opts = { timeoutMs: TIMEOUT_MS, maxResponseBytes: MAX_MANIFEST_BYTES, maxRedirects: 3 };
  const manifestUrl = `${scheme}://${apiHost}/v2/${name}/manifests/${encodeURIComponent(tag)}`;
  const get = (auth: string | null): Promise<SafeResponse> =>
    send(manifestUrl, {
      ...opts,
      method: 'GET',
      headers: { Accept: MANIFEST_TYPES, ...(auth ? { Authorization: auth } : {}) },
    });

  let res: SafeResponse;
  try {
    res = await get(basic);
    if (res.status === 401) {
      const token = await bearerToken(res.headers['www-authenticate'], basic, send, opts);
      if (token) res = await get(`Bearer ${token}`);
    }
  } catch (err) {
    const why = err instanceof SafeRequestError ? REASONS[err.reason] : 'the request failed';
    throw new ImageResolveError(`could not reach the registry of ${image}: ${why}`);
  }
  if (!res.ok) {
    throw new ImageResolveError(
      res.status === 404
        ? `${image} was not found in its registry`
        : `the registry of ${image} answered ${res.status} when asked for its digest`
    );
  }
  let digest = res.headers['docker-content-digest']?.trim();
  if (!digest || !DIGEST_RE.test(digest)) {
    if (res.truncated) throw new ImageResolveError(`the manifest of ${image} is too large`);
    digest = `sha256:${createHash('sha256').update(res.body, 'utf8').digest('hex')}`;
  }
  cache.set(image, { digest, at: now() });
  return digest;
}

/** The bearer token flow of the distribution spec (`WWW-Authenticate: Bearer realm=…,service=…,scope=…`). */
async function bearerToken(
  challenge: string | undefined,
  basic: string | null,
  send: Send,
  opts: Parameters<Send>[1]
): Promise<string | null> {
  if (!challenge || !/^bearer\s/i.test(challenge)) return null;
  const params: Record<string, string> = {};
  for (const m of challenge.slice(7).matchAll(/([a-z]+)="([^"]*)"/gi)) {
    params[m[1]!.toLowerCase()] = m[2]!;
  }
  if (!params.realm) return null;
  const url = new URL(params.realm);
  if (params.service) url.searchParams.set('service', params.service);
  if (params.scope) url.searchParams.set('scope', params.scope);
  const res = await send(url.toString(), {
    ...opts,
    maxResponseBytes: 64 * 1024,
    method: 'GET',
    headers: basic ? { Authorization: basic } : {},
  });
  if (!res.ok) return null;
  try {
    const body = JSON.parse(res.body) as { token?: unknown; access_token?: unknown };
    const token = body.token ?? body.access_token;
    return typeof token === 'string' && token ? token : null;
  } catch {
    return null;
  }
}
