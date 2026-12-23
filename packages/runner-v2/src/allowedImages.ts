/**
 * `RUNNER_ALLOWED_IMAGES`: comma-separated image patterns, set on the machine only (the API can't change it). A
 * pattern is matched against the image's repository, without its tag or digest, so `ghcr.io/acme/*` allows
 * `ghcr.io/acme/scraper:1.0` and `ghcr.io/acme/scraper@sha256:...`. `*` matches any characters, `/` included.
 * Registry paths and local names (`crawlee-cloud/actor-*`, images built on this machine) work the same way.
 *
 * A pattern does not decide where an image comes from, the spec's `image.source` does, and the two must agree: an
 * image to be pulled (`registry`) must name a registry host (its first path component has a `.` or a `:`, or is
 * `localhost`). A host-less name such as `crawlee-cloud/actor-x` is a local image only; it would otherwise be
 * pulled from Docker Hub, which the owner never listed.
 */
export interface ImagePattern {
  source: string;
  re: RegExp;
}

export function parseAllowedImages(value: string): ImagePattern[] {
  const parts = value
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  if (!parts.length) throw new Error('RUNNER_ALLOWED_IMAGES lists no images.');
  return parts.map((p) => {
    if (!/^[a-zA-Z0-9*][a-zA-Z0-9._:/*-]*$/.test(p))
      throw new Error(`RUNNER_ALLOWED_IMAGES has an invalid pattern: ${p}`);
    if (p === '*')
      throw new Error(
        'RUNNER_ALLOWED_IMAGES can\'t be "*": name the registry path or local name your images use.'
      );
    const re = new RegExp(`^${p.split('*').map(escape).join('.*')}$`);
    return { source: p, re };
  });
}

/** The repository part of an image ref: no `@digest`, and no `:tag` after the last `/`. */
export function repositoryOf(ref: string): string {
  const noDigest = ref.split('@')[0] ?? ref;
  const slash = noDigest.lastIndexOf('/');
  const colon = noDigest.lastIndexOf(':');
  return colon > slash ? noDigest.slice(0, colon) : noDigest;
}

export function isAllowed(ref: string, patterns: ImagePattern[]): boolean {
  const repo = repositoryOf(ref);
  return patterns.some((p) => p.re.test(repo) || p.re.test(ref));
}

const escape = (s: string) => s.replace(/[.+?^${}()|[\]\\]/g, '\\$&');

/** The registry host of a ref: its first path component when that is a host (`ghcr.io`, `reg:5000`, `localhost`), else null. */
function hostOf(ref: string): string | null {
  const repo = repositoryOf(ref);
  const slash = repo.indexOf('/');
  if (slash < 1) return null;
  const first = repo.slice(0, slash);
  return first === 'localhost' || first.includes('.') || first.includes(':') ? first : null;
}

/** True when the first path component of the repository is a registry host (`ghcr.io`, `reg:5000`, `localhost`). */
export function hasRegistryHost(ref: string): boolean {
  return hostOf(ref) !== null;
}

/** The registry a ref is pulled from: its host, or `docker.io` (Docker Hub) when it names none. */
export function registryHostOf(ref: string): string {
  return hostOf(ref) ?? 'docker.io';
}
