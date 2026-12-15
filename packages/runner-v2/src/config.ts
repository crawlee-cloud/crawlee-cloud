/**
 * Runner settings, all from the environment (the `docker run -e ...` line the dashboard shows). Nothing here is
 * secret except the one-time enroll token and the optional Access service token, which are never logged.
 */
import { hostname, totalmem } from 'node:os';
import { parseAllowedImages, type ImagePattern } from './allowedImages.js';

export interface RunnerConfig {
  /** API origin, no trailing slash, no `/v2`. */
  apiUrl: string;
  /** Holds identity.json (keys and ids). Keep it between restarts. */
  dataDir: string;
  name: string;
  /** Only needed until the runner has enrolled once. */
  enrollToken: string | null;
  /** Cloudflare Access service-token headers, for an API behind Access (staging). Empty in production. */
  accessHeaders: Record<string, string>;
  allowedImages: ImagePattern[];
  memoryMb: number;
}

export class ConfigError extends Error {}

const LOCAL_HOSTS = new Set(['localhost', '127.0.0.1', '[::1]']);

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

  return {
    apiUrl: url.origin,
    dataDir: env.RUNNER_DATA_DIR?.trim() || '/data',
    name: env.RUNNER_NAME?.trim() || hostname(),
    enrollToken: env.RUNNER_ENROLL_TOKEN?.trim() || null,
    accessHeaders:
      id && secret ? { 'CF-Access-Client-Id': id, 'CF-Access-Client-Secret': secret } : {},
    allowedImages: parseAllowedImages(images),
    memoryMb: mem,
  };
}
