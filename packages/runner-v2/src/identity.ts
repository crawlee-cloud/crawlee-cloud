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
import { retryAfterMs } from './retryAfter.js';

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
    readonly fatal: boolean,
    /** For a retryable refusal: how long to wait before the next try (else the caller's own backoff). */
    readonly retryMs?: number
  ) {
    super(message);
  }
}

/** A refused enrollment that keeps the token unspent is retried at most this slowly (the token lasts 15 minutes). */
export const ENROLL_SLOW_RETRY_MS = 5 * 60_000;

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
    // every field present but a key that doesn't load (or isn't Ed25519) is damaged too, not a raw stack trace
    let signingKey: KeyObject;
    try {
      signingKey = createPrivateKey(stored.signingKeyPem);
    } catch {
      throw damagedError(path);
    }
    if (signingKey.asymmetricKeyType !== 'ed25519') throw damagedError(path);
    return {
      apiUrl: stored.apiUrl,
      workspaceId: stored.workspaceId,
      runnerId: stored.runnerId,
      signingKey,
      enrolledAt: stored.enrolledAt,
    };
  }
  if (!cfg.enrollToken)
    throw new EnrollError(
      `Not enrolled yet (no ${path}). Set RUNNER_ENROLL_TOKEN to the token from the dashboard.`,
      true
    );

  // ready the folder first, and prove it is writable, so a token is never spent on keys that can't be saved
  await prepareDataDir(cfg.dataDir);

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
    error?: { type?: string; message?: string };
  } | null;
  if (res.status !== 201 || !out?.data?.workspaceId || !out.data.runnerId) {
    const why = out?.error?.message ?? `HTTP ${res.status}`;
    // refusals that leave the token unspent: retry the same token instead of asking for a new one
    if (res.status === 429) {
      const ra = retryAfterMs(res.headers.get('retry-after'));
      const ms = Math.min(Math.max(ra ?? 60_000, 5_000), ENROLL_SLOW_RETRY_MS);
      throw new EnrollError(`Enrollment rate-limited: ${why}`, false, ms);
    }
    if (res.status === 403 && out?.error?.type === 'plan-limit-reached')
      throw new EnrollError(
        `Enrollment refused: ${why} The token stays valid until it expires`,
        false,
        ENROLL_SLOW_RETRY_MS
      );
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
  const tmp = `${path}.tmp`;
  // a leftover (or planted) tmp file or symlink is removed, then created exclusively: 'wx' never follows a link,
  // and `mode` applies only to a file this call creates, so the chmod makes 0600 certain
  await rm(tmp, { force: true });
  await writeFile(tmp, JSON.stringify(s), { mode: 0o600, flag: 'wx' });
  await chmod(tmp, 0o600);
  await rename(tmp, path); // atomic: a crash never leaves half a file
  // a stop record left by an earlier runner on this volume must never park this one
  await rm(stoppedPath(cfg.dataDir), { force: true });
  log(`enrolled as runner ${s.runnerId} in workspace ${s.workspaceId}`);
  return {
    apiUrl: s.apiUrl,
    workspaceId: s.workspaceId,
    runnerId: s.runnerId,
    signingKey: ed.privateKey,
    enrolledAt: s.enrolledAt,
  };
}

const damagedError = (path: string) =>
  new EnrollError(`${path} is damaged. Remove it and enroll again with a new token.`, true);

async function readStored(path: string): Promise<Stored | null> {
  let text: string;
  try {
    text = await readFile(path, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    v = null;
  }
  // anything but an object (bad JSON, null, a number, an array) is damaged content, like a missing field
  const s = (typeof v === 'object' && v !== null && !Array.isArray(v) ? v : {}) as Partial<Stored>;
  if (
    s.v !== 1 ||
    !s.apiUrl ||
    !s.workspaceId ||
    !s.runnerId ||
    !s.signingKeyPem ||
    !s.encryptionKeyPem ||
    !s.enrolledAt
  )
    throw damagedError(path);
  return s as Stored;
}

async function prepareDataDir(dataDir: string): Promise<void> {
  try {
    await mkdir(dataDir, { recursive: true, mode: 0o700 });
    await chmod(dataDir, 0o700); // mkdir's mode is masked by the umask and ignored for an existing folder
    const probe = join(dataDir, '.write-test');
    await rm(probe, { force: true });
    await writeFile(probe, '', { flag: 'wx', mode: 0o600 });
    await rm(probe, { force: true });
  } catch (err) {
    throw new EnrollError(
      `Can't write to ${dataDir} (${(err as Error).message}). Mount a writable volume there; the token was not used.`,
      true
    );
  }
}

/**
 * A runner the API refused for good (revoked, removed, or its key no longer matches) records why in
 * `dataDir/stopped.json`. A restart (Docker's `unless-stopped`) then reads it and waits instead of reconnecting.
 */
export const stoppedPath = (dataDir: string) => join(dataDir, 'stopped.json');

export interface StoppedRecord {
  reason: string;
  at: string;
  apiUrl: string;
  runnerId: string;
}

/** Written like identity.json: stale file or link removed, created exclusively, 0600. */
export async function markStopped(
  dataDir: string,
  id: Pick<Identity, 'apiUrl' | 'runnerId'>,
  reason: string
): Promise<void> {
  const p = stoppedPath(dataDir);
  const rec: StoppedRecord = {
    reason,
    at: new Date().toISOString(),
    apiUrl: id.apiUrl,
    runnerId: id.runnerId,
  };
  await rm(p, { force: true });
  await writeFile(p, JSON.stringify(rec), { mode: 0o600, flag: 'wx' });
  await chmod(p, 0o600);
}

/**
 * The stop record, honoured only if it is well formed and names the runner saved in identity.json; anything else
 * (damaged, another runner's, no identity) is ignored and reported through `log`, so a stray file can't park a runner.
 * A well-formed record is still honoured when identity.json is damaged (its content, not an I/O error, which is
 * thrown): the runner couldn't start anyway, and exiting would only make Docker restart it in a loop. That record
 * can't be checked against the runner, only against `apiUrl`; writing it takes write access to the 0700 data folder,
 * which could do worse. Enrolling removes any old record, so one left by an earlier runner never applies.
 */
export async function readStopped(
  dataDir: string,
  log: (m: string) => void = () => {},
  /** The configured API: with a damaged identity, only a record for this API is honoured. */
  apiUrl?: string
): Promise<StoppedRecord | null> {
  let text: string;
  try {
    text = await readFile(stoppedPath(dataDir), 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw err;
  }
  let rec: Partial<StoppedRecord> | null = null;
  try {
    const v: unknown = JSON.parse(text);
    if (typeof v === 'object' && v !== null && !Array.isArray(v)) rec = v;
  } catch {
    rec = null;
  }
  let stored: Stored | null = null;
  let damaged = false;
  try {
    stored = await readStored(identityPath(dataDir));
  } catch (err) {
    // only damaged content counts (a missing file reads as null); an I/O error such as EACCES or EIO may pass, so it
    // is thrown rather than parking the runner on a record that can't be checked against the identity
    if (!(err instanceof EnrollError)) throw err;
    damaged = true;
  }
  const valid =
    rec !== null &&
    typeof rec.reason === 'string' &&
    typeof rec.at === 'string' &&
    typeof rec.apiUrl === 'string' &&
    typeof rec.runnerId === 'string' &&
    ((damaged && (apiUrl === undefined || rec.apiUrl === apiUrl)) ||
      (stored !== null && rec.runnerId === stored.runnerId && rec.apiUrl === stored.apiUrl));
  if (valid && damaged)
    log(`${identityPath(dataDir)} is damaged; honouring ${stoppedPath(dataDir)} anyway`);
  if (!valid) {
    log(
      `ignoring ${stoppedPath(dataDir)}: damaged, or not about the runner saved in ${identityPath(dataDir)}`
    );
    return null;
  }
  return rec as StoppedRecord;
}
