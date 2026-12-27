/**
 * Runner settings, all from the environment (the `docker run -e ...` line the dashboard shows). Nothing here is
 * secret except the one-time enroll token and the optional Access service token, which are never logged.
 */
import { cpus as osCpus, hostname, totalmem } from 'node:os';
import { inspect } from 'node:util';
import { isRawKey } from './rawKey.js';
import { DEFAULT_NETWORK_POOL, parseNetworkPool } from './proxy/networkPool.js';
import { parseAllowedImages, type ImagePattern } from './allowedImages.js';

export interface RunnerConfig {
  /** API origin, no trailing slash, no `/v2`. */
  apiUrl: string;
  /** Holds identity.json (keys and ids). Keep it between restarts. */
  dataDir: string;
  name: string;
  /** Only needed until the runner has enrolled once. */
  enrollToken: string | null;
  /**
   * The id of the machine this runner is on (`RUNNER_MACHINE_ID`), sent with every enrollment attempt, for a token
   * bound to one machine. Absent when unset.
   */
  machineId?: string;
  /** Cloudflare Access service-token headers, for an API behind Access (staging). Empty in production. */
  accessHeaders: Record<string, string>;
  allowedImages: ImagePattern[];
  memoryMb: number;
  /** How many runs may execute at once. 0 (the default) runs nothing: every offer is declined. */
  slots: number;
  /** Docker Engine API socket the runs are started through. */
  dockerSocket: string;
  /** Process limit given to every run's container. */
  pidsLimit: number;
  /** CPUs the runner shares among its runs, in proportion to each run's memory. */
  cpus: number;
  /** Extra time past the lease before a run the API has not renewed is killed (see the README). */
  leaseGraceSecs: number;
  /** The longest a single image pull may take before the runner gives up on it. */
  pullTimeoutSecs: number;
  /** Raw base64 Ed25519 key that overrides the one pinned at enrollment (rarely needed). */
  jobSpecSigningKey: string | null;
  /**
   * The runner's own container (id or name) when it runs in one, so each run's proxy gateway can be reached on the
   * run's network. Null: detected (see the README, "Proxy gateway").
   */
  selfContainer: string | null;
  /**
   * Whether each run's container reaches the API through the run's local API shim (`RUNNER_API_SHIM=1`, off by
   * default; see the README, "API shim"). Off: the container gets the environment from the job spec as it is.
   */
  apiShim: boolean;
  /**
   * Whether a private run sends the host a dataset preview (`RUNNER_PRIVATE_PREVIEW`, on by default; `0` sends none): at
   * most 100 items and 128 KiB of what the run pushed, once, before the terminal status.
   */
  privatePreview: boolean;
  /**
   * Where each run's network gets its /24 (`RUNNER_NETWORK_POOL`, an IPv4 CIDR from /16 to /24, default
   * 10.213.0.0/16). Pick one that no network, VPN or host route of this machine uses.
   */
  networkPool: string;
  /**
   * Tests and explicit setups only (`RUNNER_APIFY_PROXY_HOST`, `host` or `host:port`): the one other upstream an
   * apify-mode job spec may name, in place of proxy.apify.com:8000. Never set it on a production runner.
   */
  apifyProxyUpstream?: { hostname: string; port: number } | null;
  /** The owner's own S3-compatible bucket, or null when none is configured. */
  bucket: BucketConfig | null;
}

/** The runner's own bucket (`RUNNER_BUCKET_*`). Credentials come only from here and are never logged or sent. */
export interface BucketConfig {
  /** Origin only: scheme, host, optional port. */
  endpoint: string;
  bucket: string;
  region: string;
  pathStyle: boolean;
  /** Always explicit: the runner never uses ambient credentials (environment, profile, instance role). */
  credentials: BucketCredentials;
}

/** Prints and serialises as redacted, so a logged config never carries the secret. */
export class BucketCredentials {
  constructor(
    readonly accessKeyId: string,
    readonly secretAccessKey: string
  ) {}
  toJSON(): string {
    return '[redacted]';
  }
  [inspect.custom](): string {
    return '[redacted]';
  }
}

export class ConfigError extends Error {}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

function loadBucketConfig(env: NodeJS.ProcessEnv): BucketConfig | null {
  const get = (k: string) => env[k]?.trim() || undefined;
  const endpoint = get('RUNNER_BUCKET_ENDPOINT');
  const name = get('RUNNER_BUCKET_NAME');
  const keyId = get('RUNNER_BUCKET_ACCESS_KEY_ID');
  const secret = get('RUNNER_BUCKET_SECRET_ACCESS_KEY');
  const region0 = get('RUNNER_BUCKET_REGION');
  const ps0 = get('RUNNER_BUCKET_PATH_STYLE');
  if (!endpoint && !name && !keyId && !secret && !region0 && !ps0) return null;
  // Configured means all four required settings; the message names variables only, never a value.
  const missing = (
    [
      ['RUNNER_BUCKET_ENDPOINT', endpoint],
      ['RUNNER_BUCKET_NAME', name],
      ['RUNNER_BUCKET_ACCESS_KEY_ID', keyId],
      ['RUNNER_BUCKET_SECRET_ACCESS_KEY', secret],
    ] as const
  )
    .filter(([, v]) => !v)
    .map(([k]) => k);
  if (missing.length || !endpoint || !name || !keyId || !secret)
    throw new ConfigError(
      `${missing.join(' and ')} ${missing.length > 1 ? 'are' : 'is'} missing: a bucket needs RUNNER_BUCKET_ENDPOINT, RUNNER_BUCKET_NAME, RUNNER_BUCKET_ACCESS_KEY_ID and RUNNER_BUCKET_SECRET_ACCESS_KEY.`
    );
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    throw new ConfigError('RUNNER_BUCKET_ENDPOINT is not a URL.');
  }
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)))
    throw new ConfigError('RUNNER_BUCKET_ENDPOINT must use https.');
  if (
    (url.pathname !== '/' && url.pathname !== '') ||
    url.search ||
    url.hash ||
    url.username ||
    url.password ||
    /^https?:\/\/[^/]*[?#]/i.test(endpoint)
  )
    throw new ConfigError(
      'RUNNER_BUCKET_ENDPOINT is an origin only: no path, credentials, query or fragment.'
    );
  if (!/^(?!.*\.\.)[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/.test(name))
    throw new ConfigError('RUNNER_BUCKET_NAME is not a valid bucket name.');
  const region = get('RUNNER_BUCKET_REGION') ?? 'us-east-1';
  if (!/^[a-z0-9-]{1,64}$/.test(region))
    throw new ConfigError('RUNNER_BUCKET_REGION must be 1 to 64 characters from a-z 0-9 -.');
  const ps = get('RUNNER_BUCKET_PATH_STYLE') ?? '1';
  if (ps !== '0' && ps !== '1') throw new ConfigError('RUNNER_BUCKET_PATH_STYLE must be 0 or 1.');
  return {
    endpoint: url.origin,
    bucket: name,
    region,
    pathStyle: ps === '1',
    credentials: new BucketCredentials(keyId, secret),
  };
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): RunnerConfig {
  const given = env.RUNNER_API_URL?.trim();
  if (!given)
    throw new ConfigError(
      'RUNNER_API_URL is required: the API origin, for example https://api.example.com.'
    );
  const raw = given.replace(/\/+$/, '');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new ConfigError(`RUNNER_API_URL is not a URL: ${raw}`);
  }
  // plain http only to this machine (tests, a local API); anything else would send the token in clear
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && LOCAL_HOSTS.has(url.hostname)))
    throw new ConfigError('RUNNER_API_URL must use https.');
  if (url.pathname !== '/' && url.pathname !== '')
    throw new ConfigError('RUNNER_API_URL is the API origin only, without a path (no /v2).');

  const id = env.CF_ACCESS_CLIENT_ID?.trim();
  const secret = env.CF_ACCESS_CLIENT_SECRET?.trim();
  if (!!id !== !!secret)
    throw new ConfigError('Set both CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET, or neither.');

  const machineId = env.RUNNER_MACHINE_ID?.trim();
  if (machineId && !/^[A-Za-z0-9._:-]{1,128}$/.test(machineId))
    throw new ConfigError('RUNNER_MACHINE_ID must be 1 to 128 characters from A-Z a-z 0-9 . _ : -');

  const images = env.RUNNER_ALLOWED_IMAGES?.trim();
  if (!images)
    throw new ConfigError(
      'RUNNER_ALLOWED_IMAGES is required: the images this machine may run, for example ghcr.io/acme/* or crawlee-cloud/actor-*.'
    );

  const mem = env.RUNNER_MEMORY_MB
    ? Number(env.RUNNER_MEMORY_MB)
    : Math.floor(totalmem() / (1024 * 1024));
  if (!Number.isInteger(mem) || mem < 128)
    throw new ConfigError('RUNNER_MEMORY_MB must be a whole number of megabytes, at least 128.');

  const slots = env.RUNNER_SLOTS?.trim() ? Number(env.RUNNER_SLOTS) : 0;
  if (!Number.isInteger(slots) || slots < 0 || slots > 256)
    throw new ConfigError('RUNNER_SLOTS must be a whole number from 0 (run nothing) to 256.');
  const pids = env.RUNNER_PIDS_LIMIT?.trim() ? Number(env.RUNNER_PIDS_LIMIT) : 1024;
  if (!Number.isInteger(pids) || pids < 16 || pids > 1_000_000)
    throw new ConfigError('RUNNER_PIDS_LIMIT must be a whole number, at least 16.');
  const cpus = env.RUNNER_CPUS?.trim() ? Number(env.RUNNER_CPUS) : Math.max(1, osCpus().length);
  if (!Number.isFinite(cpus) || cpus <= 0 || cpus > 4096)
    throw new ConfigError('RUNNER_CPUS must be a number above 0.');
  const grace = env.RUNNER_LEASE_GRACE_SECS?.trim() ? Number(env.RUNNER_LEASE_GRACE_SECS) : 900;
  if (!Number.isInteger(grace) || grace < 0 || grace > 86_400)
    throw new ConfigError('RUNNER_LEASE_GRACE_SECS must be a whole number of seconds, 0 to 86400.');
  const pull = env.RUNNER_PULL_TIMEOUT_SECS?.trim() ? Number(env.RUNNER_PULL_TIMEOUT_SECS) : 1800;
  if (!Number.isInteger(pull) || pull < 10 || pull > 86_400)
    throw new ConfigError(
      'RUNNER_PULL_TIMEOUT_SECS must be a whole number of seconds, 10 to 86400.'
    );
  const specKey = env.RUNNER_JOBSPEC_SIGNING_KEY?.trim() || null;
  if (specKey !== null && !isRawKey(specKey))
    throw new ConfigError(
      'RUNNER_JOBSPEC_SIGNING_KEY must be a raw 32-byte Ed25519 public key as base64.'
    );

  const self = env.RUNNER_SELF_CONTAINER?.trim() || null;
  if (self !== null && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}$/.test(self))
    throw new ConfigError('RUNNER_SELF_CONTAINER must be a container id or name.');

  const apifyHost = env.RUNNER_APIFY_PROXY_HOST?.trim();
  let apifyProxyUpstream: { hostname: string; port: number } | null = null;
  if (apifyHost) {
    const m = /^([A-Za-z0-9.-]+|\[[0-9A-Fa-f:.]+\])(?::(\d{1,5}))?$/.exec(apifyHost);
    const port = m?.[2] ? Number(m[2]) : 8000;
    if (!m?.[1] || port < 1 || port > 65535)
      throw new ConfigError('RUNNER_APIFY_PROXY_HOST must be host or host:port.');
    // the bare address: an IPv6 literal is bracketed again where a URL needs it
    apifyProxyUpstream = { hostname: m[1].replace(/^\[|\]$/g, ''), port };
  }

  const privatePreview = env.RUNNER_PRIVATE_PREVIEW?.trim() || '1';
  if (privatePreview !== '0' && privatePreview !== '1')
    throw new ConfigError('RUNNER_PRIVATE_PREVIEW must be 0 or 1.');

  const networkPool = env.RUNNER_NETWORK_POOL?.trim() || DEFAULT_NETWORK_POOL;
  try {
    parseNetworkPool(networkPool);
  } catch (e) {
    throw new ConfigError(e instanceof Error ? e.message : 'RUNNER_NETWORK_POOL is not valid.');
  }

  return {
    apiUrl: url.origin,
    dataDir: env.RUNNER_DATA_DIR?.trim() || '/data',
    name: env.RUNNER_NAME?.trim() || hostname(),
    enrollToken: env.RUNNER_ENROLL_TOKEN?.trim() || null,
    ...(machineId ? { machineId } : {}),
    accessHeaders:
      id && secret ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } : {},
    allowedImages: parseAllowedImages(images),
    memoryMb: mem,
    slots,
    dockerSocket: env.RUNNER_DOCKER_SOCKET?.trim() || '/var/run/docker.sock',
    pidsLimit: pids,
    cpus,
    leaseGraceSecs: grace,
    pullTimeoutSecs: pull,
    jobSpecSigningKey: specKey,
    selfContainer: self,
    apiShim: env.RUNNER_API_SHIM?.trim() === '1',
    privatePreview: privatePreview === '1',
    networkPool,
    apifyProxyUpstream,
    bucket: loadBucketConfig(env),
  };
}
