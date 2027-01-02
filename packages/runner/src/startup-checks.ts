/**
 * Startup checks for settings that are wrong rather than insecure. The
 * runner refuses to start instead of failing every webhook delivery or
 * every run later. KEEP-IN-SYNC with assertPlatformConfig() in
 * packages/api/src/config-validator.ts.
 */
import { parsePrivateAllowlist } from './safe-http.js';
import {
  imageOwnerPrefixProblem,
  parseImagePrefixList,
  allowedImagesProblem,
} from './image-policy.js';

export function platformConfigProblems(cfg: {
  webhookAllowPrivateCidrs: string;
  imageOwnerPrefix: string;
  registryAuthPrefixes: string;
  runnerAllowedImages?: string;
}): string[] {
  const problems: string[] = [];
  try {
    parsePrivateAllowlist(cfg.webhookAllowPrivateCidrs);
  } catch (err) {
    problems.push(`WEBHOOK_ALLOW_PRIVATE_CIDRS: ${(err as Error).message}`);
  }
  const prefixProblem = imageOwnerPrefixProblem(cfg.imageOwnerPrefix);
  if (prefixProblem) problems.push(prefixProblem);
  const allowedImages = allowedImagesProblem(cfg.runnerAllowedImages);
  if (allowedImages) problems.push(allowedImages);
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
