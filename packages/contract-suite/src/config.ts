/**
 * Suite configuration, read from the environment. See README.md for the
 * meaning of each variable.
 */
import { existsSync, realpathSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export type Capability = 'actors' | 'webhook-delivery';

export interface ContractConfig {
  baseUrl: string;
  token: string;
  capabilities: Set<Capability>;
  extraHeaders: Record<string, string>;
  /** CONTRACT_EXTRA_HEADERS as given, scrubbed from goldens like the token. */
  extraHeadersRaw?: string;
  record: boolean;
  goldensDir: string;
  webhookUrl: string;
  maxRetries: number;
}

export const APIFY_ORIGIN = 'https://api.apify.com';

export const DEFAULT_GOLDENS_DIR = fileURLToPath(new URL('../goldens', import.meta.url));

export const KNOWN_CAPABILITIES: Capability[] = ['actors', 'webhook-delivery'];

export function parseCapabilities(raw: string | undefined): Set<Capability> {
  const out = new Set<Capability>();
  for (const part of (raw ?? '').split(',')) {
    const c = part.trim();
    if (!c) continue;
    if (!(KNOWN_CAPABILITIES as string[]).includes(c)) {
      throw new Error(
        `Unknown capability "${c}" in CONTRACT_CAPABILITIES (known: ${KNOWN_CAPABILITIES.join(', ')})`
      );
    }
    out.add(c as Capability);
  }
  return out;
}

export function parseExtraHeaders(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // Do not echo the value: it usually carries credentials.
    throw new Error('CONTRACT_EXTRA_HEADERS must be a JSON object of header names to values');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('CONTRACT_EXTRA_HEADERS must be a JSON object of header names to values');
  }
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(parsed)) out[k] = String(v);
  return out;
}

/**
 * Where writes to `dir` really land: symlinks in its existing part resolved,
 * the part that does not exist yet appended as is.
 */
function canonicalDir(dir: string): string {
  let existing = resolve(dir);
  const missing: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    missing.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...missing);
}

/** Returns undefined when no target is configured (the suite then skips). */
export function loadConfig(env: NodeJS.ProcessEnv = process.env): ContractConfig | undefined {
  const baseUrl = env.CONTRACT_BASE_URL?.trim();
  if (!baseUrl) return undefined;
  const token = env.CONTRACT_TOKEN ?? '';
  if (!token) throw new Error('CONTRACT_BASE_URL is set but CONTRACT_TOKEN is empty');
  const normalisedBase = baseUrl.replace(/\/+$/, '').replace(/\/v2$/, '');
  const record = env.CONTRACT_RECORD === '1';
  const goldensDir = env.CONTRACT_GOLDENS_DIR || DEFAULT_GOLDENS_DIR;
  // Goldens in the default directory come from Apify only: CONTRACT_RECORD=1
  // set by hand (bypassing the recorder) cannot write them from another server.
  if (
    record &&
    canonicalDir(goldensDir) === canonicalDir(DEFAULT_GOLDENS_DIR) &&
    normalisedBase !== APIFY_ORIGIN
  ) {
    throw new Error(
      `Refusing to record from ${normalisedBase} into the committed goldens directory: ` +
        'goldens come from Apify. Set CONTRACT_GOLDENS_DIR to a scratch directory to test recording.'
    );
  }
  return {
    baseUrl: normalisedBase,
    token,
    capabilities: parseCapabilities(env.CONTRACT_CAPABILITIES),
    extraHeaders: parseExtraHeaders(env.CONTRACT_EXTRA_HEADERS),
    extraHeadersRaw: env.CONTRACT_EXTRA_HEADERS || undefined,
    record,
    goldensDir,
    webhookUrl: env.CONTRACT_WEBHOOK_URL || 'https://example.com/contract-webhook',
    maxRetries: Number(env.CONTRACT_MAX_RETRIES ?? 2),
  };
}
