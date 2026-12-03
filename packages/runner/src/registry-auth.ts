/**
 * Registry credentials for image pulls.
 *
 * Lookup order for an image reference:
 *   1. IMAGE_REGISTRY / IMAGE_REGISTRY_USER / IMAGE_REGISTRY_TOKEN, only for
 *      images under the IMAGE_REGISTRY path prefix (unchanged behaviour for
 *      existing deployments).
 *   2. Docker's own client config ($DOCKER_CONFIG/config.json, default
 *      ~/.docker/config.json): `credHelpers` for the image's registry host,
 *      then `credsStore`, then a stored `auths` entry. Helpers run at pull
 *      time, so short-lived tokens (ECR, GCP) are always fresh.
 *   3. Nothing: an anonymous pull.
 *
 * Credentials are only ever matched to the image's own registry host, and
 * nothing here logs a credential or a helper's output.
 */

import { execFile } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

export type AuthConfig =
  | { username: string; password: string; serveraddress: string }
  | { identitytoken: string; serveraddress: string };

/** Docker Hub's credential key, as used by `docker login` and credential helpers. */
const DOCKER_HUB_KEY = 'https://index.docker.io/v1/';

/**
 * Registry host of an image reference, following Docker's reference rules:
 * the first path component is a registry host only if it contains '.' or ':'
 * or is 'localhost'; otherwise the image is on Docker Hub.
 */
export function registryHost(image: string): string {
  const first = image.split('/')[0] ?? '';
  const isHost =
    image.includes('/') && (first.includes('.') || first.includes(':') || first === 'localhost');
  if (!isHost) return 'docker.io';
  return first === 'index.docker.io' || first === 'registry-1.docker.io' ? 'docker.io' : first;
}

/**
 * True when `image` sits under `prefix` (e.g. `ghcr.io/acme`): the prefix
 * itself, or the prefix followed by `/`. A plain substring match would also
 * accept `ghcr.io/acme-other/x` or `other.example/ghcr.io/acme/x`.
 */
export function isUnderPrefix(image: string, prefix: string): boolean {
  const p = prefix.replace(/\/+$/, '');
  if (!p) return false;
  const repo = image.replace(/@.*$/, '');
  return (
    repo === p || repo.startsWith(`${p}/`) || new RegExp(`^${escapeRegExp(p)}:[^/]+$`).test(repo)
  );
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

type DockerConfig = {
  auths?: Record<string, { auth?: string; identitytoken?: string }>;
  credHelpers?: Record<string, string>;
  credsStore?: string;
};

export type RegistryAuthDeps = {
  env: { imageRegistry: string; imageRegistryUser: string; imageRegistryToken: string };
  dockerConfigDir?: string;
  readFile?: (file: string) => Promise<string>;
  /** Runs `docker-credential-<helper> get` with `serverKey` on stdin; resolves to stdout. */
  runHelper?: (helper: string, serverKey: string) => Promise<string>;
  warn?: (message: string) => void;
};

/** Helper names come from config.json; only allow what Docker itself allows in a binary suffix. */
const HELPER_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

function defaultRunHelper(helper: string, serverKey: string): Promise<string> {
  return new Promise((resolve, reject) => {
    // execFile, never a shell: the helper name is validated and the host goes on stdin.
    const child = execFile(
      `docker-credential-${helper}`,
      ['get'],
      { timeout: 10_000, maxBuffer: 64 * 1024 },
      (err, stdout) =>
        err
          ? reject(
              new Error(
                `exit ${typeof (err as { code?: unknown }).code === 'number' ? String((err as { code: number }).code) : 'error'}`
              )
            )
          : resolve(stdout)
    );
    child.stdin?.end(serverKey);
  });
}

function keysFor(host: string): string[] {
  return host === 'docker.io'
    ? [DOCKER_HUB_KEY, 'docker.io', 'index.docker.io', 'registry-1.docker.io']
    : [host, `https://${host}`, `http://${host}`];
}

async function fromHelper(
  helper: string,
  host: string,
  run: NonNullable<RegistryAuthDeps['runHelper']>,
  warn: (m: string) => void
): Promise<AuthConfig | undefined> {
  if (!HELPER_NAME.test(helper)) {
    warn(`[registry-auth] Ignoring invalid credential helper name in Docker config`);
    return undefined;
  }
  const serveraddress = host === 'docker.io' ? DOCKER_HUB_KEY : host;
  try {
    const out = JSON.parse(await run(helper, serveraddress)) as {
      Username?: string;
      Secret?: string;
    };
    if (!out.Secret) return undefined;
    // Helpers return Username "<token>" for identity tokens (e.g. Azure ACR, docker login --oauth).
    return out.Username === '<token>'
      ? { identitytoken: out.Secret, serveraddress }
      : { username: out.Username ?? '', password: out.Secret, serveraddress };
  } catch (err) {
    // Not found is normal ("credentials not found in native keychain"). Never echo helper output.
    warn(
      `[registry-auth] docker-credential-${helper} returned no credentials for ${host} (${(err as Error).message.slice(0, 40)})`
    );
    return undefined;
  }
}

/** Credentials for pulling `image`, or undefined for an anonymous pull. */
export async function resolveRegistryAuth(
  image: string,
  deps: RegistryAuthDeps
): Promise<AuthConfig | undefined> {
  const warn = deps.warn ?? ((m: string) => console.warn(m));
  const host = registryHost(image);

  // 1. Explicit env credentials, scoped to the IMAGE_REGISTRY path prefix.
  const { imageRegistry, imageRegistryUser, imageRegistryToken } = deps.env;
  if (imageRegistry && imageRegistryToken && isUnderPrefix(image, imageRegistry)) {
    return {
      username: imageRegistryUser || 'github',
      password: imageRegistryToken,
      serveraddress: registryHost(`${imageRegistry}/x`),
    };
  }

  // 2. Docker's client config.
  const dir =
    deps.dockerConfigDir ?? process.env.DOCKER_CONFIG ?? path.join(os.homedir(), '.docker');
  let cfg: DockerConfig;
  try {
    cfg = JSON.parse(
      await (deps.readFile ?? ((f: string) => readFile(f, 'utf8')))(path.join(dir, 'config.json'))
    ) as DockerConfig;
  } catch {
    return undefined; // No config (or unreadable): anonymous pull.
  }
  const run = deps.runHelper ?? defaultRunHelper;
  const keys = keysFor(host);

  const helper = keys.map((k) => cfg.credHelpers?.[k]).find(Boolean);
  if (helper) return fromHelper(helper, host, run, warn);

  const stored = keys.map((k) => cfg.auths?.[k]).find(Boolean);
  if (cfg.credsStore && !stored?.auth && !stored?.identitytoken) {
    const fromStore = await fromHelper(cfg.credsStore, host, run, warn);
    if (fromStore) return fromStore;
  }

  if (stored?.identitytoken)
    return { identitytoken: stored.identitytoken, serveraddress: keys[0] ?? host };
  if (stored?.auth) {
    const decoded = Buffer.from(stored.auth, 'base64').toString('utf8');
    const i = decoded.indexOf(':');
    if (i > 0)
      return {
        username: decoded.slice(0, i),
        password: decoded.slice(i + 1),
        serveraddress: keys[0] ?? host,
      };
  }
  return undefined;
}
