/**
 * Startup checks for settings that are wrong rather than insecure. The
 * runner refuses to start instead of failing every webhook delivery or
 * every run later. KEEP-IN-SYNC with assertPlatformConfig() in
 * packages/api/src/config-validator.ts.
 */
import { parsePrivateAllowlist } from './safe-http.js';
import { imageOwnerPrefixProblem, parseImagePrefixList } from './image-policy.js';

export function platformConfigProblems(cfg: {
  webhookAllowPrivateCidrs: string;
  imageOwnerPrefix: string;
  registryAuthPrefixes: string;
}): string[] {
  const problems: string[] = [];
  try {
    parsePrivateAllowlist(cfg.webhookAllowPrivateCidrs);
  } catch (err) {
    problems.push(`WEBHOOK_ALLOW_PRIVATE_CIDRS: ${(err as Error).message}`);
  }
  const prefixProblem = imageOwnerPrefixProblem(cfg.imageOwnerPrefix);
  if (prefixProblem) problems.push(prefixProblem);
  // A bare registry host would hand the runner's credentials to every
  // repository on it; require at least one path component.
  for (const prefix of parseImagePrefixList(cfg.registryAuthPrefixes)) {
    if (prefix.split('/').length < 2) {
      problems.push(
        `REGISTRY_AUTH_PREFIXES: ${prefix} must name a repository path, not a whole registry`
      );
    }
  }
  return problems;
}

/**
 * Settings that work but leave a multi-user gap: registry credentials
 * without IMAGE_OWNER_PREFIX let any user first-claim an unclaimed
 * repository the credentials can read (docs/runner.md).
 */
export function platformConfigWarnings(cfg: {
  imageRegistry: string;
  imageRegistryToken: string;
  registryAuthPrefixes: string;
  imageOwnerPrefix: string;
}): string[] {
  const hasCredentials =
    (!!cfg.imageRegistry && !!cfg.imageRegistryToken) || !!cfg.registryAuthPrefixes.trim();
  if (hasCredentials && !cfg.imageOwnerPrefix.trim()) {
    return [
      'Registry credentials are configured without IMAGE_OWNER_PREFIX: on a multi-user install, any user can claim an unclaimed repository these credentials can read. Set IMAGE_OWNER_PREFIX (e.g. <registry>/{username}) unless this installation has a single user.',
    ];
  }
  return [];
}
