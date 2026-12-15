/**
 * The runner's identity: an Ed25519 signing key (signs every connection's challenge) and an X25519 encryption key
 * (job specs will be sealed to it), made on this machine at first start. The public halves are registered with the
 * one-time enroll token; the private keys never leave `dataDir/identity.json` (mode 0600). Later starts reuse it,
 * so a restart needs no new token.
 */
import {
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CHALLENGE_CONTEXT } from '@crawlee-cloud/runner-protocol';
import type { RunnerConfig } from './config.js';

export interface Identity {
  apiUrl: string;
  workspaceId: string;
  runnerId: string;
  signingKey: KeyObject;
  enrolledAt: string;
}

interface Stored {
  v: 1;
  apiUrl: string;
  workspaceId: string;
  runnerId: string;
  signingKeyPem: string;
  encryptionKeyPem: string;
  enrolledAt: string;
}

export class EnrollError extends Error {
  constructor(
    message: string,
    readonly fatal: boolean
  ) {
    super(message);
  }
}

export const identityPath = (dataDir: string) => join(dataDir, 'identity.json');

/** The raw 32-byte public key, standard base64, as `POST /runners/enroll` takes it. */
export const rawPublicKey = (k: KeyObject) =>
  (k.type === 'public' ? k : createPublicKey(k))
    .export({ format: 'der', type: 'spki' })
    .subarray(-32)
    .toString('base64');

export function challengeText(workspaceId: string, runnerId: string, nonce: string): string {
  return `${CHALLENGE_CONTEXT}\n${workspaceId}\n${runnerId}\n${nonce}`;
}

export const signChallenge = (id: Identity, nonce: string) =>
  sign(
    null,
    Buffer.from(challengeText(id.workspaceId, id.runnerId, nonce)),
    id.signingKey
  ).toString('base64');

export async function loadOrEnroll(
  cfg: RunnerConfig,
  fetchImpl: typeof fetch = fetch,
  log: (m: string) => void = () => {}
): Promise<Identity> {
  const path = identityPath(cfg.dataDir);
  const stored = await readStored(path);
  if (stored) {
    if (stored.apiUrl !== cfg.apiUrl)
      throw new EnrollError(
        `${path} belongs to ${stored.apiUrl}, not ${cfg.apiUrl}. Use another data volume, or remove it to enroll again.`,
        true
      );
    return {
      apiUrl: stored.apiUrl,
      workspaceId: stored.workspaceId,
      runnerId: stored.runnerId,
      signingKey: createPrivateKey(stored.signingKeyPem),
      enrolledAt: stored.enrolledAt,
    };
  }
  if (!cfg.enrollToken)
    throw new EnrollError(
      `Not enrolled yet (no ${path}). Set RUNNER_ENROLL_TOKEN to the token from the dashboard.`,
      true
    );

  const ed = generateKeyPairSync('ed25519');
  const x = generateKeyPairSync('x25519');
  // built outside the try: only a failed request is a network error worth retrying
  const body = JSON.stringify({
    token: cfg.enrollToken,
    signingKey: rawPublicKey(ed.publicKey),
    encryptionKey: rawPublicKey(x.publicKey),
    name: cfg.name,
  });
  let res: Response;
  try {
    res = await fetchImpl(`${cfg.apiUrl}/runners/enroll`, {
      method: 'POST',
      redirect: 'manual',
      headers: { 'content-type': 'application/json', ...cfg.accessHeaders },
      body,
    });
  } catch (err) {
    throw new EnrollError(`Can't reach ${cfg.apiUrl}: ${(err as Error).message}`, false);
  }
  if (res.status >= 300 && res.status < 400)
    throw new EnrollError(
      `${cfg.apiUrl} redirected the enrollment (${res.status}). Behind Cloudflare Access, set CF_ACCESS_CLIENT_ID and CF_ACCESS_CLIENT_SECRET.`,
      true
    );
  const out = (await res.json().catch(() => null)) as {
    data?: { workspaceId?: string; runnerId?: string };
    error?: { message?: string };
  } | null;
  if (res.status !== 201 || !out?.data?.workspaceId || !out.data.runnerId) {
    const why = out?.error?.message ?? `HTTP ${res.status}`;
    // 4xx: the token is wrong, used or expired; retrying the same one can't help
    throw new EnrollError(
      `Enrollment refused: ${why}${res.status < 500 ? ' Make a new token in the dashboard.' : ''}`,
      res.status < 500
    );
  }
  const s: Stored = {
    v: 1,
    apiUrl: cfg.apiUrl,
    workspaceId: out.data.workspaceId,
    runnerId: out.data.runnerId,
    signingKeyPem: ed.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    encryptionKeyPem: x.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
    enrolledAt: new Date().toISOString(),
  };
  await mkdir(cfg.dataDir, { recursive: true, mode: 0o700 });
  await chmod(cfg.dataDir, 0o700); // mkdir's mode is masked by the umask and ignored for an existing folder
  const tmp = `${path}.tmp`;
  // a leftover (or planted) tmp file or symlink is removed, then created exclusively: 'wx' never follows a link,
  // and `mode` applies only to a file this call creates, so the chmod makes 0600 certain
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
  await chmod(tmp, 0o600);
  await rename(tmp, path); // atomic: a crash never leaves half a file
  log(`enrolled as runner ${s.runnerId} in workspace ${s.workspaceId}`);
  return {
    apiUrl: s.apiUrl,
    workspaceId: s.workspaceId,
    runnerId: s.runnerId,
    signingKey: ed.privateKey,
    enrolledAt: s.enrolledAt,
  };
}

async function readStored(path: string): Promise<Stored | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  const s = JSON.parse(text) as Partial<Stored>;
  if (
    s.v !== 1 ||
    !s.apiUrl ||
    !s.workspaceId ||
    !s.runnerId ||
    !s.signingKeyPem ||
    !s.encryptionKeyPem ||
    !s.enrolledAt
  )
    throw new EnrollError(`${path} is damaged. Remove it and enroll again with a new token.`, true);
  return s as Stored;
}
