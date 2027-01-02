/**
 * Runner protocol v2 cryptography, host side. Everything here mirrors what
 * packages/runner-v2 verifies, byte for byte:
 *
 *  - Connection challenge (runner-v2 identity.ts `challengeText`): the runner
 *    signs `${CHALLENGE_CONTEXT}\n${workspaceId}\n${runnerId}\n${nonce}` with
 *    its Ed25519 key; the host verifies it against the key it enrolled.
 *  - Job spec (runner-v2 jobSpec.ts `openJobSpec`): the spec string is signed
 *    with the host's Ed25519 job-spec key over `crawlee-cloud-jobspec-v1\n` +
 *    spec, then `{spec, sig}` is sealed to the runner's X25519 key: an
 *    ephemeral X25519 key, HKDF-SHA256 (salt = ephemeral public key + runner
 *    public key, info `crawlee-cloud-jobspec-v1`) to an AES-256-GCM key, AAD
 *    `offerAad(runId, epoch)`, the 16-byte tag appended to the ciphertext.
 *
 * Keys travel as raw 32-byte values in standard base64, as POST
 * /runners/enroll takes and returns them.
 */
import {
  createCipheriv,
  createPrivateKey,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  verify,
  type KeyObject,
} from 'node:crypto';
import { CHALLENGE_CONTEXT, type SealedJobSpec } from '@crawlee-cloud/runner-protocol';

export const SPEC_CONTEXT = 'crawlee-cloud-jobspec-v1\n';
export const KDF_INFO = 'crawlee-cloud-jobspec-v1';

const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');
const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
/** PKCS#8 wrapper of a raw 32-byte Ed25519 seed. */
const ED25519_PKCS8_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

/** Standard base64 of exactly 32 bytes (44 characters, one `=`). */
const RAW_KEY_RE = /^[A-Za-z0-9+/]{43}=$/;

export function isRawKey(v: unknown): v is string {
  return typeof v === 'string' && RAW_KEY_RE.test(v);
}

/** The raw 32-byte public key of `k` (public or private), standard base64. */
export function rawPublicKey(k: KeyObject): string {
  return (k.type === 'public' ? k : createPublicKey(k))
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64');
}

/** An Ed25519 public key from its raw base64 form; throws when malformed. */
export function ed25519PublicKey(raw: string): KeyObject {
  if (!isRawKey(raw)) throw new Error('not a raw 32-byte key');
  return createPublicKey({
    key: Buffer.concat([ED25519_SPKI_PREFIX, Buffer.from(raw, 'base64')]),
    format: 'der',
    type: 'spki',
  });
}

/** An X25519 public key from its raw base64 form; throws when malformed. */
export function x25519PublicKey(raw: string): KeyObject {
  if (!isRawKey(raw)) throw new Error('not a raw 32-byte key');
  return createPublicKey({
    key: Buffer.concat([X25519_SPKI_PREFIX, Buffer.from(raw, 'base64')]),
    format: 'der',
    type: 'spki',
  });
}

/** The job-spec signing key from its 32-byte seed (standard base64). Throws when malformed. */
export function signingKeyFromSeed(seed: string): KeyObject {
  if (!isRawKey(seed)) {
    throw new Error('must be the base64 of a 32-byte Ed25519 seed (44 characters)');
  }
  return createPrivateKey({
    key: Buffer.concat([ED25519_PKCS8_PREFIX, Buffer.from(seed, 'base64')]),
    format: 'der',
    type: 'pkcs8',
  });
}

/** A new job-spec signing key, as its seed. */
export function newSigningSeed(): string {
  const k = generateKeyPairSync('ed25519').privateKey;
  return k.export({ format: 'der', type: 'pkcs8' }).subarray(-32).toString('base64');
}

export function challengeText(workspaceId: string, runnerId: string, nonce: string): string {
  return `${CHALLENGE_CONTEXT}\n${workspaceId}\n${runnerId}\n${nonce}`;
}

/** Whether `signature` (base64) is the runner's signature of this connection's challenge. */
export function verifyChallenge(
  signingKeyRaw: string,
  workspaceId: string,
  runnerId: string,
  nonce: string,
  signature: unknown
): boolean {
  if (typeof signature !== 'string' || signature.length > 200) return false;
  try {
    return verify(
      null,
      Buffer.from(challengeText(workspaceId, runnerId, nonce)),
      ed25519PublicKey(signingKeyRaw),
      Buffer.from(signature, 'base64')
    );
  } catch {
    return false;
  }
}

/**
 * Sign `specJson` with the host's key and seal it to the runner's X25519 key,
 * bound to `aad` (`offerAad(runId, epoch)` for an offer).
 */
export function sealJobSpec(
  specJson: string,
  signingKey: KeyObject,
  runnerEncryptionKeyRaw: string,
  aad: string
): SealedJobSpec {
  const sig = sign(null, Buffer.from(SPEC_CONTEXT + specJson), signingKey).toString('base64');
  const runnerPub = x25519PublicKey(runnerEncryptionKeyRaw);
  const runnerRaw = Buffer.from(runnerEncryptionKeyRaw, 'base64');
  const eph = generateKeyPairSync('x25519');
  const epk = Buffer.from(rawPublicKey(eph.publicKey), 'base64');
  const shared = diffieHellman({ privateKey: eph.privateKey, publicKey: runnerPub });
  const key = Buffer.from(
    hkdfSync('sha256', shared, Buffer.concat([epk, runnerRaw]), KDF_INFO, 32)
  );
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([
    c.update(JSON.stringify({ spec: specJson, sig }), 'utf8'),
    c.final(),
    c.getAuthTag(),
  ]);
  return {
    v: 1,
    epk: epk.toString('base64'),
    iv: iv.toString('base64'),
    ct: ct.toString('base64'),
  };
}
