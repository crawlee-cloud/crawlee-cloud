/** Test-side sealing: what a control plane does to a spec before it rides on an offer. */
import {
  createCipheriv,
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  randomBytes,
  sign,
  type KeyObject,
} from 'node:crypto';
import { metamorphAad, offerAad, type SealedJobSpec } from '@crawlee-cloud/runner-protocol';
import { rawPublicKey } from '../src/identity.js';
import type { JobSpec } from '../src/jobSpec.js';

const X_SPKI = Buffer.from('302a300506032b656e032100', 'hex');

export interface Signer {
  privateKey: KeyObject;
  /** raw base64, as pinned at enrollment */
  publicKey: string;
}
export function newSigner(): Signer {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  return { privateKey, publicKey: rawPublicKey(publicKey) };
}

export function seal(
  spec: JobSpec | string,
  signer: Signer,
  runnerEncryption: KeyObject,
  offer: { runId: string; epoch: number; metamorph?: number }
): SealedJobSpec {
  const json = typeof spec === 'string' ? spec : JSON.stringify(spec);
  const sig = sign(
    null,
    Buffer.from(`crawlee-cloud-jobspec-v1\n${json}`),
    signer.privateKey
  ).toString('base64');
  const runnerPub = Buffer.from(rawPublicKey(createPublicKey(runnerEncryption)), 'base64');
  const eph = generateKeyPairSync('x25519');
  const epk = Buffer.from(rawPublicKey(eph.publicKey), 'base64');
  const shared = diffieHellman({
    privateKey: eph.privateKey,
    publicKey: createPublicKey({
      key: Buffer.concat([X_SPKI, runnerPub]),
      format: 'der',
      type: 'spki',
    }),
  });
  const key = Buffer.from(
    hkdfSync('sha256', shared, Buffer.concat([epk, runnerPub]), 'crawlee-cloud-jobspec-v1', 32)
  );
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(
    Buffer.from(
      offer.metamorph === undefined
        ? offerAad(offer.runId, offer.epoch)
        : metamorphAad(offer.runId, offer.epoch, offer.metamorph)
    )
  );
  const ct = Buffer.concat([
    c.update(JSON.stringify({ spec: json, sig }), 'utf8'),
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
