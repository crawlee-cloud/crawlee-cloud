import { describe, it, expect } from 'vitest';
import { platformConfigProblems } from '../src/startup-checks.js';

const ok = { webhookAllowPrivateCidrs: '', imageOwnerPrefix: '', registryAuthPrefixes: '' };

describe('platformConfigProblems', () => {
  it('accepts the defaults and valid values', () => {
    expect(platformConfigProblems(ok)).toEqual([]);
    expect(
      platformConfigProblems({
        webhookAllowPrivateCidrs: '172.18.0.0/16',
        imageOwnerPrefix: 'ghcr.io/org/{username}',
        registryAuthPrefixes: '123.dkr.ecr.eu-west-1.amazonaws.com/actors, acme',
      })
    ).toEqual([]);
  });

  it('refuses a malformed or too-wide WEBHOOK_ALLOW_PRIVATE_CIDRS', () => {
    for (const cidrs of ['not-a-cidr', '10.0.0.0/4', '127.0.0.0/8']) {
      expect(platformConfigProblems({ ...ok, webhookAllowPrivateCidrs: cidrs })).toEqual([
        expect.stringMatching(/^WEBHOOK_ALLOW_PRIVATE_CIDRS:/),
      ]);
    }
  });

  it('refuses IMAGE_OWNER_PREFIX templates without {username} or with {userId}', () => {
    expect(platformConfigProblems({ ...ok, imageOwnerPrefix: 'ghcr.io/org' })).toEqual([
      expect.stringMatching(/must contain \{username\}/),
    ]);
    expect(platformConfigProblems({ ...ok, imageOwnerPrefix: 'ghcr.io/org/{userId}' })).toEqual([
      expect.stringMatching(/must not use \{userId\}/),
    ]);
  });

  it('accepts an unset or valid RUNNER_ALLOWED_IMAGES and refuses a malformed one', () => {
    expect(platformConfigProblems({ ...ok, runnerAllowedImages: '' })).toEqual([]);
    expect(
      platformConfigProblems({ ...ok, runnerAllowedImages: 'ghcr.io/acme/*,crawlee-cloud/actor-*' })
    ).toEqual([]);
    expect(platformConfigProblems({ ...ok, runnerAllowedImages: '*' })).toEqual([
      expect.stringMatching(/^RUNNER_ALLOWED_IMAGES can't be "\*"/),
    ]);
    expect(platformConfigProblems({ ...ok, runnerAllowedImages: 'ghcr.io/acme/x:1' })).toEqual([
      expect.stringMatching(/^RUNNER_ALLOWED_IMAGES pattern ghcr.io\/acme\/x:1 has a tag/),
    ]);
  });

  it('refuses a REGISTRY_AUTH_PREFIXES entry that is a whole registry', () => {
    expect(platformConfigProblems({ ...ok, registryAuthPrefixes: 'ghcr.io' })).toEqual([
      expect.stringMatching(/^REGISTRY_AUTH_PREFIXES: ghcr.io must name a repository path/),
    ]);
  });
});
