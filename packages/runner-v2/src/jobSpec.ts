/**
 * The job spec a run starts from: opened, verified and checked before anything touches Docker.
 *
 * The control plane builds the spec when it offers a run, signs it (Ed25519 over `crawlee-cloud-jobspec-v1\n` + the
 * exact spec string) and seals it to this runner's X25519 key, because it carries the run's INPUT, its secrets and
 * its API token. The sealed envelope rides on the offer; nothing here stores or logs a spec.
 *
 *  - open: X25519 with the envelope's ephemeral key, HKDF-SHA256 (salt = ephemeral public key + this runner's public
 *    key, info = `crawlee-cloud-jobspec-v1`) to an AES-256-GCM key, AAD = `<runId>\n<epoch>` from the OFFER, so an
 *    envelope cannot be moved to another offer. The spec of a metamorph message is sealed with AAD
 *    `<runId>\n<epoch>\nmetamorph:<n>` (see `metamorphAad` / `offerAad` in runner-protocol; and carries `metamorph: n`), so it cannot pass as an offer either.
 *  - verify: the signature is checked over the string as it was received, never over a re-serialisation, against
 *    the key pinned at enrollment.
 */
import {
  createDecipheriv,
  createPublicKey,
  diffieHellman,
  hkdfSync,
  verify,
  type KeyObject,
} from 'node:crypto';
import {
  metamorphAad,
  offerAad,
  parseStorageMode,
  type JobSpecContainer,
  type JobSpecProxy,
  type SealedJobSpec,
} from '@crawlee-cloud/runner-protocol';
import { rawPublicKey } from './identity.js';

export const SPEC_CONTEXT = 'crawlee-cloud-jobspec-v1\n';
export const KDF_INFO = 'crawlee-cloud-jobspec-v1';

export interface JobSpec {
  v: 1;
  runId: string;
  epoch: number;
  workspaceId: string;
  runnerId: string;
  issuedAt: string;
  /** A spec past this instant is not run. */
  expiresAt: string;
  image: { ref: string; digest: string; source: 'registry' | 'local' };
  container: JobSpecContainer;
  memoryMb: number;
  /** Seconds the run may take, or null / 0 for no limit. */
  timeoutSecs: number | null;
  /** The container's whole environment: everything the Actor is given. */
  env: Record<string, string>;
  /** Up to 256 KB, inline. */
  input: { contentType: string; value: string; encoding?: 'base64' } | null;
  /**
   * Where the run's storage lives. Read it with `parseStorageMode`: `linked` and `private` mean the runner uses its own
   * bucket credentials, anything else (or absent) is the host's own storage. The spec carries no bucket or credentials.
   */
  storageMode?: string;
  /** Optional: a per-run proxy gateway. Checked with `checkJobSpecProxy` before anything is reserved. */
  proxy?: JobSpecProxy;
  /** Only on the spec of a metamorph request: the request's number `n`. An offer's spec never carries it. */
  metamorph?: number;
}

/** Why a spec was not accepted. `reason` is a short code safe to send back as the decline reason. */
export class JobSpecError extends Error {
  constructor(readonly reason: string) {
    super(reason);
  }
}

const X25519_SPKI_PREFIX = Buffer.from('302a300506032b656e032100', 'hex');
const ED25519_SPKI_PREFIX = Buffer.from('302a300506032b6570032100', 'hex');

export interface OpenOptions {
  /** This runner's X25519 private key. */
  encryptionKey: KeyObject;
  /** The control plane's Ed25519 public key, raw 32 bytes as base64. */
  signingPublicKey: string;
  /** From the offer, not from the envelope. */
  runId: string;
  epoch: number;
  /**
   * Set to `n` to open the spec of a metamorph request (AAD from `metamorphAad`, and the spec must carry
   * `metamorph: n`). Left out, the envelope is an offer's: AAD from `offerAad`, and the spec must not carry `metamorph`.
   */
  metamorph?: number;
}

export function openJobSpec(env: SealedJobSpec, o: OpenOptions): JobSpec {
  let signingKey: KeyObject;
  try {
    const raw = Buffer.from(o.signingPublicKey, 'base64');
    if (raw.length !== 32) throw new Error('length');
    signingKey = createPublicKey({
      key: Buffer.concat([ED25519_SPKI_PREFIX, raw]),
      format: 'der',
      type: 'spki',
    });
  } catch {
    throw new JobSpecError('bad_signing_key');
  }
  let plain: Buffer;
  try {
    const epk = Buffer.from(env.epk, 'base64');
    const iv = Buffer.from(env.iv, 'base64');
    const ct = Buffer.from(env.ct, 'base64');
    if (epk.length !== 32 || iv.length !== 12 || ct.length < 16) throw new Error('shape');
    const runnerPub = Buffer.from(rawPublicKey(o.encryptionKey), 'base64');
    const shared = diffieHellman({
      privateKey: o.encryptionKey,
      publicKey: createPublicKey({
        key: Buffer.concat([X25519_SPKI_PREFIX, epk]),
        format: 'der',
        type: 'spki',
      }),
    });
    const key = Buffer.from(
      hkdfSync('sha256', shared, Buffer.concat([epk, runnerPub]), KDF_INFO, 32)
    );
    const d = createDecipheriv('aes-256-gcm', key, iv);
    d.setAAD(
      Buffer.from(
        o.metamorph === undefined
          ? offerAad(o.runId, o.epoch)
          : metamorphAad(o.runId, o.epoch, o.metamorph)
      )
    );
    d.setAuthTag(ct.subarray(ct.length - 16));
    plain = Buffer.concat([d.update(ct.subarray(0, ct.length - 16)), d.final()]);
  } catch {
    throw new JobSpecError('cannot_open');
  }
  let body: unknown;
  try {
    body = JSON.parse(plain.toString('utf8'));
  } catch {
    throw new JobSpecError('malformed');
  }
  const b = body as { spec?: unknown; sig?: unknown } | null;
  if (
    typeof b !== 'object' ||
    b === null ||
    typeof b.spec !== 'string' ||
    typeof b.sig !== 'string'
  )
    throw new JobSpecError('malformed');
  const ok = verify(
    null,
    Buffer.from(SPEC_CONTEXT + b.spec),
    signingKey,
    Buffer.from(b.sig, 'base64')
  );
  if (!ok) throw new JobSpecError('bad_signature');
  let spec: unknown;
  try {
    spec = JSON.parse(b.spec);
  } catch {
    throw new JobSpecError('malformed');
  }
  if (typeof spec !== 'object' || spec === null || Array.isArray(spec))
    throw new JobSpecError('malformed');
  const carried = (spec as { metamorph?: unknown }).metamorph;
  if (o.metamorph === undefined) {
    if (carried !== undefined) throw new JobSpecError('spec_has_metamorph');
  } else if (carried !== o.metamorph) throw new JobSpecError('spec_metamorph_mismatch');
  return spec as JobSpec;
}

const isObj = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);
const DIGEST = /^sha256:[a-f0-9]{64}$/;

/**
 * Whether a verified spec is for this runner and this offer, still valid and shaped as expected. Returns a decline
 * reason, or null if it is fine. This is about identity and sanity; what the container may be is `checkJobSpec`'s.
 */
export function validateJobSpec(
  spec: JobSpec,
  me: { workspaceId: string; runnerId: string; runId: string; epoch: number },
  now: number
): string | null {
  if (spec.v !== 1) return 'spec_unsupported';
  if (spec.runId !== me.runId || spec.epoch !== me.epoch) return 'spec_other_offer';
  if (spec.workspaceId !== me.workspaceId || spec.runnerId !== me.runnerId)
    return 'spec_other_runner';
  const exp = Date.parse(spec.expiresAt);
  if (!Number.isFinite(exp) || exp <= now) return 'spec_expired';
  const img = spec.image;
  if (
    !isObj(img) ||
    typeof img.ref !== 'string' ||
    !DIGEST.test(String(img.digest)) ||
    (img.source !== 'registry' && img.source !== 'local') ||
    !isObj(spec.container) ||
    spec.container.image !== `${img.ref}@${img.digest}`
  )
    return 'spec_malformed';
  if (!Number.isSafeInteger(spec.memoryMb) || spec.memoryMb < 1) return 'spec_malformed';
  if (
    spec.timeoutSecs !== null &&
    (!Number.isSafeInteger(spec.timeoutSecs) || spec.timeoutSecs < 0)
  )
    return 'spec_malformed';
  if (!isObj(spec.env) || Object.values(spec.env).some((v) => typeof v !== 'string'))
    return 'spec_malformed';
  if (Object.keys(spec.env).some((k) => !/^[A-Za-z_][A-Za-z0-9_]*$/.test(k)))
    return 'spec_malformed';
  if (parseStorageMode(spec.storageMode) === null) return 'spec_malformed';
  const inp = spec.input;
  if (
    inp !== null &&
    (!isObj(inp) ||
      typeof inp.contentType !== 'string' ||
      typeof inp.value !== 'string' ||
      (inp.encoding !== undefined && inp.encoding !== 'base64'))
  )
    return 'spec_malformed';
  return null;
}
