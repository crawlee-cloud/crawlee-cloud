import { generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { JobSpecError, openJobSpec, validateJobSpec, type JobSpec } from '../src/jobSpec.js';
import { newSigner, seal } from './seal.js';

const runner = generateKeyPairSync('x25519').privateKey;
const signer = newSigner();
const offer = { runId: 'run1', epoch: 2 };
const spec = (over: Partial<JobSpec> = {}): JobSpec => ({
  v: 1,
  runId: 'run1',
  epoch: 2,
  workspaceId: 'ws_test',
  runnerId: 'r1',
  issuedAt: new Date(Date.now() - 1000).toISOString(),
  expiresAt: new Date(Date.now() + 60_000).toISOString(),
  image: { ref: 'ghcr.io/acme/actor', digest: `sha256:${'a'.repeat(64)}`, source: 'registry' },
  container: {
    image: `ghcr.io/acme/actor@sha256:${'a'.repeat(64)}`,
    networkMode: 'bridge',
    securityOpt: ['no-new-privileges'],
  },
  memoryMb: 512,
  timeoutSecs: 60,
  env: { APIFY_TOKEN: 'tok' },
  input: null,
  storageMode: 'x',
  ...over,
});
const open = (env: ReturnType<typeof seal>, o = offer, key = signer.publicKey) =>
  openJobSpec(env, { encryptionKey: runner, signingPublicKey: key, ...o });
const reason = (f: () => unknown) => {
  try {
    f();
  } catch (e) {
    return e instanceof JobSpecError ? e.reason : `other:${(e as Error).message}`;
  }
  return 'none';
};

describe('openJobSpec', () => {
  it('opens a sealed, signed spec', () => {
    const s = spec();
    expect(open(seal(s, signer, runner, offer))).toEqual(s);
  });
  it('refuses every kind of tampering with a reason', () => {
    const env = seal(spec(), signer, runner, offer);
    const flip = (b64: string) => {
      const b = Buffer.from(b64, 'base64');
      b[b.length >> 1] ^= 1;
      return b.toString('base64');
    };
    expect(reason(() => open({ ...env, ct: flip(env.ct) }))).toBe('cannot_open');
    expect(reason(() => open({ ...env, iv: flip(env.iv) }))).toBe('cannot_open');
    expect(reason(() => open({ ...env, epk: flip(env.epk) }))).toBe('cannot_open');
    expect(reason(() => open({ ...env, epk: 'AAAA' }))).toBe('cannot_open');
    // moved to another offer: the AAD no longer matches
    expect(reason(() => open(env, { runId: 'run1', epoch: 3 }))).toBe('cannot_open');
    expect(reason(() => open(env, { runId: 'run2', epoch: 2 }))).toBe('cannot_open');
    // sealed to someone else
    const other = generateKeyPairSync('x25519').privateKey;
    expect(
      reason(() =>
        openJobSpec(env, { encryptionKey: other, signingPublicKey: signer.publicKey, ...offer })
      )
    ).toBe('cannot_open');
  });
  it('refuses a spec not signed by the pinned key', () => {
    const rogue = newSigner();
    expect(reason(() => open(seal(spec(), rogue, runner, offer)))).toBe('bad_signature');
    expect(reason(() => open(seal(spec(), signer, runner, offer), offer, rogue.publicKey))).toBe(
      'bad_signature'
    );
    expect(reason(() => open(seal(spec(), signer, runner, offer), offer, 'junk'))).toBe(
      'bad_signing_key'
    );
  });
  it('verifies the exact string that was signed, not a re-serialisation', () => {
    const s = spec();
    const spaced = JSON.stringify(s, null, 2);
    expect(open(seal(spaced, signer, runner, offer))).toEqual(s);
  });
  it('refuses a body that is not a spec', () => {
    expect(reason(() => open(seal('[1,2]', signer, runner, offer)))).toBe('malformed');
    expect(reason(() => open(seal('not json', signer, runner, offer)))).toBe('malformed');
  });
});

describe('validateJobSpec', () => {
  const me = { workspaceId: 'ws_test', runnerId: 'r1', runId: 'run1', epoch: 2 };
  it('passes a spec that is for this runner, this offer and not expired', () => {
    expect(validateJobSpec(spec(), me, Date.now())).toBeNull();
  });
  it('names the first thing wrong', () => {
    const now = Date.now();
    expect(validateJobSpec(spec({ runId: 'x' }), me, now)).toBe('spec_other_offer');
    expect(validateJobSpec(spec({ epoch: 9 }), me, now)).toBe('spec_other_offer');
    expect(validateJobSpec(spec({ workspaceId: 'ws_x' }), me, now)).toBe('spec_other_runner');
    expect(validateJobSpec(spec({ runnerId: 'r9' }), me, now)).toBe('spec_other_runner');
    expect(validateJobSpec(spec({ expiresAt: new Date(now - 1).toISOString() }), me, now)).toBe(
      'spec_expired'
    );
    expect(validateJobSpec(spec({ expiresAt: 'soon' }), me, now)).toBe('spec_expired');
    expect(validateJobSpec(spec({ v: 2 as 1 }), me, now)).toBe('spec_unsupported');
    expect(validateJobSpec(spec({ memoryMb: 0 }), me, now)).toBe('spec_malformed');
    expect(validateJobSpec(spec({ timeoutSecs: -1 }), me, now)).toBe('spec_malformed');
    expect(validateJobSpec(spec({ env: { A: 1 as unknown as string } }), me, now)).toBe(
      'spec_malformed'
    );
    expect(
      validateJobSpec(spec({ image: { ref: 'a', digest: 'nope', source: 'registry' } }), me, now)
    ).toBe('spec_malformed');
  });

  it('checks the storage mode: absent and any string pass, a non-string is malformed', () => {
    const now = Date.now();
    const { storageMode: _drop, ...bare } = spec();
    expect(validateJobSpec(bare, me, now)).toBeNull();
    for (const m of ['linked', 'private', 'anything-else', ''])
      expect(validateJobSpec(spec({ storageMode: m }), me, now)).toBeNull();
    expect(validateJobSpec(spec({ storageMode: 5 as unknown as string }), me, now)).toBe(
      'spec_malformed'
    );
    for (const m of ['Linked', 'LINKED', 'private ', ' linked'])
      expect(validateJobSpec(spec({ storageMode: m }), me, now)).toBe('spec_malformed');
    const withNull: Record<string, unknown> = { ...spec(), storageMode: null };
    expect(validateJobSpec(withNull as unknown as JobSpec, me, now)).toBe('spec_malformed');
  });
});
