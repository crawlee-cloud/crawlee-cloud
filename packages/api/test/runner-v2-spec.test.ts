/**
 * The host's job specs and crypto, checked against packages/runner-v2's own
 * verifier (openJobSpec, validateJobSpec): what the API seals is what a
 * runner opens.
 */
import { generateKeyPairSync, sign } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { offerAad } from '@crawlee-cloud/runner-protocol';
import {
  challengeText,
  ed25519PublicKey,
  isRawKey,
  newSigningSeed,
  rawPublicKey,
  sealJobSpec,
  signingKeyFromSeed,
  verifyChallenge,
  x25519PublicKey,
} from '../src/runner-v2/crypto.js';
import { buildJobSpec, pinActorImage, SPEC_VALIDITY_MS } from '../src/runner-v2/job-spec.js';
import { openJobSpec, validateJobSpec } from '../../runner-v2/src/jobSpec.js';

const D = `sha256:${'a'.repeat(64)}`;

const run = {
  id: 'run1',
  actor_id: 'act1',
  user_id: 'user1',
  default_dataset_id: 'ds1',
  default_key_value_store_id: 'kv1',
  default_request_queue_id: 'rq1',
  timeout_secs: 120,
  memory_mbytes: 512,
};

describe('crypto', () => {
  it('round-trips raw keys and seeds', () => {
    const seed = newSigningSeed();
    const k = signingKeyFromSeed(seed);
    expect(isRawKey(rawPublicKey(k))).toBe(true);
    expect(rawPublicKey(signingKeyFromSeed(seed))).toBe(rawPublicKey(k));
    expect(() => ed25519PublicKey(rawPublicKey(k))).not.toThrow();
    expect(() => signingKeyFromSeed('short')).toThrow();
    expect(isRawKey('abc')).toBe(false);
    expect(isRawKey(42)).toBe(false);
    expect(() => x25519PublicKey('nope')).toThrow();
  });

  it('verifies the challenge signature runner-v2 makes, and nothing else', () => {
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const raw = rawPublicKey(publicKey);
    const sig = sign(null, Buffer.from(challengeText('ws', 'r1', 'n1')), privateKey).toString(
      'base64'
    );
    expect(verifyChallenge(raw, 'ws', 'r1', 'n1', sig)).toBe(true);
    expect(verifyChallenge(raw, 'ws', 'r1', 'n2', sig)).toBe(false);
    expect(verifyChallenge(raw, 'ws', 'r2', 'n1', sig)).toBe(false);
    expect(verifyChallenge(raw, 'ws', 'r1', 'n1', 12)).toBe(false);
    expect(verifyChallenge(raw, 'ws', 'r1', 'n1', 'x'.repeat(300))).toBe(false);
    expect(verifyChallenge('bad', 'ws', 'r1', 'n1', sig)).toBe(false);
  });

  it('seals a spec that the runner opens and accepts', () => {
    const host = signingKeyFromSeed(newSigningSeed());
    const runnerEnc = generateKeyPairSync('x25519');
    const image = pinActorImage({ image: 'ghcr.io/acme/a:1', imageDigest: D });
    if ('error' in image) throw new Error(image.error);
    const now = Date.now();
    const { spec } = buildJobSpec({
      run,
      epoch: 3,
      workspaceId: 'default',
      runnerId: 'rn1',
      image,
      token: 'cpr_x',
      apiBaseUrl: 'http://api:3000',
      actorEnv: { FOO: 'bar' },
      runtimeEnv: { BAZ: 'qux' },
      defaultMemoryMb: 1024,
      now,
    });
    const sealed = sealJobSpec(
      JSON.stringify(spec),
      host,
      rawPublicKey(runnerEnc.publicKey),
      offerAad('run1', 3)
    );
    const opened = openJobSpec(sealed, {
      encryptionKey: runnerEnc.privateKey,
      signingPublicKey: rawPublicKey(host),
      runId: 'run1',
      epoch: 3,
    });
    expect(
      validateJobSpec(
        opened,
        { workspaceId: 'default', runnerId: 'rn1', runId: 'run1', epoch: 3 },
        now
      )
    ).toBeNull();
    expect(opened.env).toMatchObject({
      FOO: 'bar',
      BAZ: 'qux',
      APIFY_TOKEN: 'cpr_x',
      APIFY_ACTOR_RUN_ID: 'run1',
      APIFY_API_BASE_URL: 'http://api:3000',
      APIFY_DEFAULT_DATASET_ID: 'ds1',
    });
    // another offer (epoch) or another signing key: refused
    expect(() =>
      openJobSpec(sealed, {
        encryptionKey: runnerEnc.privateKey,
        signingPublicKey: rawPublicKey(host),
        runId: 'run1',
        epoch: 4,
      })
    ).toThrow();
    expect(() =>
      openJobSpec(sealed, {
        encryptionKey: runnerEnc.privateKey,
        signingPublicKey: rawPublicKey(signingKeyFromSeed(newSigningSeed())),
        runId: 'run1',
        epoch: 3,
      })
    ).toThrow();
  });
});

describe('pinActorImage', () => {
  it('prefers a registry digest, then a local image id', () => {
    expect(pinActorImage({ image: `ghcr.io/acme/a@${D}` })).toMatchObject({
      ref: 'ghcr.io/acme/a',
      digest: D,
      source: 'registry',
    });
    expect(pinActorImage({ image: 'ghcr.io/acme/a:1', imageDigest: D, imageId: D })).toMatchObject({
      source: 'registry',
    });
    expect(pinActorImage({ image: 'my-actor:latest', imageId: D })).toMatchObject({
      ref: 'my-actor',
      digest: D,
      source: 'local',
      policyRef: 'my-actor:latest',
    });
  });

  it('refuses an actor with no image, a bad reference, or no pin', () => {
    expect(pinActorImage(null)).toHaveProperty(
      'error',
      expect.stringMatching(/only actors with an image/)
    );
    expect(pinActorImage({ image: 'UPPER CASE' })).toHaveProperty(
      'error',
      expect.stringMatching(/not a valid/)
    );
    expect(pinActorImage({ image: 'a:1' })).toHaveProperty(
      'error',
      expect.stringMatching(/not pinned/)
    );
    expect(pinActorImage({ image: 'a:1', imageDigest: 'sha256:short' })).toHaveProperty('error');
    // a tag is reported for resolution (image-resolve.ts)
    expect(pinActorImage({ image: 'ghcr.io/acme/a:1' })).toMatchObject({
      unpinned: { image: 'ghcr.io/acme/a:1', ref: 'ghcr.io/acme/a' },
    });
  });

  it('uses the default image of an image-less actor, never its stale pins', () => {
    expect(pinActorImage({ imageDigest: D }, 'reg.example.com/actor-x:latest')).toMatchObject({
      unpinned: { image: 'reg.example.com/actor-x:latest', ref: 'reg.example.com/actor-x' },
    });
    expect(pinActorImage(null, `reg.example.com/actor-x@${D}`)).toMatchObject({
      digest: D,
      source: 'registry',
    });
  });
});

describe('buildJobSpec', () => {
  const base = {
    epoch: 1,
    workspaceId: 'default',
    runnerId: 'rn1',
    image: { ref: 'a', digest: D, source: 'local' as const, policyRef: 'a:1' },
    token: 'cpr_t',
    apiBaseUrl: 'http://api:3000',
    actorEnv: {},
    runtimeEnv: {},
    defaultMemoryMb: 1024,
    now: 1_000_000,
  };

  it('keeps the platform variables, drops reserved and invalid names, and reports them', () => {
    const { spec, blocked } = buildJobSpec({
      ...base,
      run,
      actorEnv: { APIFY_TOKEN: 'stolen', 'BAD-NAME': 'x', OK: 'y' },
      runtimeEnv: { APIFY_ACTOR_RUN_ID: 'other', OK: 'z' },
    });
    expect(spec.env.APIFY_TOKEN).toBe('cpr_t');
    expect(spec.env.APIFY_ACTOR_RUN_ID).toBe('run1');
    expect(spec.env.OK).toBe('z');
    expect(spec.env['BAD-NAME']).toBeUndefined();
    expect(blocked).toEqual(
      expect.arrayContaining(['APIFY_TOKEN', 'APIFY_ACTOR_RUN_ID', 'BAD-NAME'])
    );
    expect(spec).toMatchObject({
      v: 1,
      runId: 'run1',
      epoch: 1,
      memoryMb: 512,
      timeoutSecs: 120,
      input: null,
      storageMode: 'host',
      container: { image: `a@${D}` },
      issuedAt: new Date(1_000_000).toISOString(),
      expiresAt: new Date(1_000_000 + SPEC_VALIDITY_MS).toISOString(),
    });
  });

  it('carries the proxy, and keeps the account password out of the env', () => {
    const proxy = { mode: 'apify' as const, apifyPassword: 'pw-123456' };
    const { spec } = buildJobSpec({ ...base, run, proxy });
    expect(spec.proxy).toEqual(proxy);
    expect(JSON.stringify(spec.env)).not.toContain('pw-123456');
    expect(buildJobSpec({ ...base, run }).spec).not.toHaveProperty('proxy');
  });

  it('uses the default memory and no deadline when the run sets none', () => {
    const { spec } = buildJobSpec({
      ...base,
      run: { ...run, memory_mbytes: null, timeout_secs: 0 },
    });
    expect(spec.memoryMb).toBe(1024);
    expect(spec.timeoutSecs).toBeNull();
    expect(spec.env.APIFY_TIMEOUT_AT).toBeDefined();
  });
});
