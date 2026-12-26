/**
 * The runner's identity: an Ed25519 signing key (signs every connection's challenge) and an X25519 encryption key
 * (job specs are sealed to it), made on this machine at first start. The public halves are registered with the
 * one-time enroll token; the private keys never leave `dataDir/identity.json` (mode 0600). Later starts reuse it,
 * so a restart needs no new token. Until the API answers, the keys wait in `dataDir/enroll-pending.json` (0600, bound
 * to the API and the token's hash), so a retry after a lost answer sends the same keys and gets the same runner.
 */
import {
  createHash,
  createPrivateKey,
  createPublicKey,
  generateKeyPairSync,
  sign,
  type KeyObject,
} from 'node:crypto';
import { chmod, mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { CHALLENGE_CONTEXT, PLAIN_ID_RE } from '@crawlee-cloud/runner-protocol';
import type { RunnerConfig } from './config.js';
import { isRawKey } from './rawKey.js';
import { retryAfterMs } from './retryAfter.js';

export interface Identity {
  apiUrl: string;
  workspaceId: string;
  runnerId: string;
  signingKey: KeyObject;
  /** The X25519 private key job specs are sealed to. */
  encryptionKey: KeyObject;
  /**
   * The control plane's job-spec signing key (raw Ed25519, base64), pinned when this runner enrolled. Absent for a
   * runner enrolled before job specs existed: it can't run jobs until it enrolls again.
   */
  jobSpecSigningKey?: string;
  enrolledAt: string;
}

interface Stored {
  v: 1;
  apiUrl: string;
  workspaceId: string;
  runnerId: string;
  signingKeyPem: string;
  encryptionKeyPem: string;
  jobSpecSigningKey?: string;
  /** The machine id sent at enrollment, if one was set. A record only: never read back or sent again. */
  machineId?: string;
  enrolledAt: string;
}

/** The workspace id is the first segment of every bucket key the runner writes: plain, short, no separators. */
const WORKSPACE_ID = PLAIN_ID_RE;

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
    let encryptionKey: KeyObject;
    try {
      encryptionKey = createPrivateKey(stored.encryptionKeyPem);
    } catch {
      throw damagedError(path);
    }
    if (encryptionKey.asymmetricKeyType !== 'x25519') throw damagedError(path);
    return {
      apiUrl: stored.apiUrl,
      workspaceId: stored.workspaceId,
      runnerId: stored.runnerId,
      signingKey,
      encryptionKey,
      ...(isRawKey(stored.jobSpecSigningKey)
        ? { jobSpecSigningKey: stored.jobSpecSigningKey }
        : {}),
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

  // the keys are saved before the token goes out: if the 201 is lost after the API spent the token, the retry sends
  // the same keys, which the API answers with the same runner (a replay) instead of refusing the spent token
  const { ed, x } = await pendingKeys(cfg, log);
  // built outside the try: only a failed request is a network error worth retrying
  const body = JSON.stringify({
    token: cfg.enrollToken,
    signingKey: rawPublicKey(createPublicKey(ed)),
    encryptionKey: rawPublicKey(createPublicKey(x)),
    name: cfg.name,
    ...(cfg.machineId ? { machineId: cfg.machineId } : {}),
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
    data?: { workspaceId?: string; runnerId?: string; jobSpecSigningKey?: string };
    error?: { type?: string; message?: string };
  } | null;
  if (res.status !== 201 || !out?.data?.runnerId) {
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
  if (typeof out.data.workspaceId !== 'string' || !WORKSPACE_ID.test(out.data.workspaceId))
    throw new EnrollError(
      'Enrollment refused: the workspace id the API sent is not 1 to 64 letters, digits, "_" or "-". The runner will not use it.',
      true
    );
  const s: Stored = {
    v: 1,
    apiUrl: cfg.apiUrl,
    workspaceId: out.data.workspaceId,
    runnerId: out.data.runnerId,
    signingKeyPem: pem(ed),
    encryptionKeyPem: pem(x),
    ...(isRawKey(out.data.jobSpecSigningKey)
      ? { jobSpecSigningKey: out.data.jobSpecSigningKey }
      : {}),
    ...(cfg.machineId ? { machineId: cfg.machineId } : {}),
    enrolledAt: new Date().toISOString(),
  };
  await writeSecret(path, JSON.stringify(s));
  // the keys now live in identity.json
  await rm(pendingPath(cfg.dataDir), { force: true });
  // a stop record left by an earlier runner on this volume must never park this one
  await rm(stoppedPath(cfg.dataDir), { force: true });
  log(`enrolled as runner ${s.runnerId} in workspace ${s.workspaceId}`);
  return {
    apiUrl: s.apiUrl,
    workspaceId: s.workspaceId,
    runnerId: s.runnerId,
    signingKey: ed,
    encryptionKey: x,
    ...(s.jobSpecSigningKey ? { jobSpecSigningKey: s.jobSpecSigningKey } : {}),
    enrolledAt: s.enrolledAt,
  };
}

/** Keys made for an enrollment that hasn't been answered yet, bound to the API and the token (by its hash). */
export const pendingPath = (dataDir: string) => join(dataDir, 'enroll-pending.json');

interface Pending {
  v: 1;
  apiUrl: string;
  tokenSha256: string;
  signingKeyPem: string;
  encryptionKeyPem: string;
}

const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');
const pem = (k: KeyObject) => k.export({ format: 'pem', type: 'pkcs8' }).toString();

/**
 * The private keys to enroll with: the pending ones when they were made for this API and this token (a retry), else
 * new ones, saved before they are used. Anything else in the pending file (damaged, another token or API) is replaced.
 */
async function pendingKeys(
  cfg: RunnerConfig,
  log: (m: string) => void
): Promise<{ ed: KeyObject; x: KeyObject }> {
  const p = pendingPath(cfg.dataDir);
  const tokenSha256 = sha256(cfg.enrollToken ?? '');
  let text: string | null = null;
  try {
    text = await readFile(p, 'utf8');
  } catch (err) {
    // only a missing file means "no keys yet"; an I/O error (EACCES, EIO) may pass, and replacing the file now would
    // lose keys the API may already hold for this token, so retry later without touching it
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT')
      throw new EnrollError(`Can't read ${p}: ${(err as Error).message}`, false);
  }
  try {
    const v = (text === null ? null : JSON.parse(text)) as Partial<Pending> | null;
    if (
      v &&
      v.v === 1 &&
      v.apiUrl === cfg.apiUrl &&
      v.tokenSha256 === tokenSha256 &&
      typeof v.signingKeyPem === 'string' &&
      typeof v.encryptionKeyPem === 'string'
    ) {
      const ed = createPrivateKey(v.signingKeyPem);
      const x = createPrivateKey(v.encryptionKeyPem);
      if (ed.asymmetricKeyType === 'ed25519' && x.asymmetricKeyType === 'x25519') {
        log('retrying the enrollment with the keys saved for this token');
        return { ed, x };
      }
    }
  } catch {
    // damaged content: make new keys below
  }
  const ed = generateKeyPairSync('ed25519').privateKey;
  const x = generateKeyPairSync('x25519').privateKey;
  const rec: Pending = {
    v: 1,
    apiUrl: cfg.apiUrl,
    tokenSha256,
    signingKeyPem: pem(ed),
    encryptionKeyPem: pem(x),
  };
  await writeSecret(p, JSON.stringify(rec));
  return { ed, x };
}

/**
 * A private file, written atomically: a leftover (or planted) tmp file or symlink is removed, then created
 * exclusively ('wx' never follows a link, and `mode` applies only to a file this call creates, so the chmod makes
 * 0600 certain), then renamed into place, so a crash never leaves half a file.
 */
async function writeSecret(path: string, content: string): Promise<void> {
  const tmp = `${path}.tmp`;
  await rm(tmp, { force: true });
  await writeFile(tmp, content, { mode: 0o600, flag: 'wx' });
  await chmod(tmp, 0o600);
  await rename(tmp, path);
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
  if (typeof s.workspaceId !== 'string' || !WORKSPACE_ID.test(s.workspaceId))
    throw new EnrollError(
      `${path} names a workspace id that is not 1 to 64 letters, digits, "_" or "-". The runner will not use it.`,
      true
    );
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
