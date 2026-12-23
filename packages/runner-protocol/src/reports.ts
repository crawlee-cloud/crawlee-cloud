import { MAX_ID_LENGTH } from './validate.js';

/**
 * Optional runner-to-host frames. A host lists the ones it accepts in `welcome.features`; a runner sends an optional
 * frame only when its feature is listed, so a host that predates a frame never sees it.
 */
export const RUNNER_FEATURES = ['pull_report'] as const;
export type RunnerFeature = (typeof RUNNER_FEATURES)[number];

/** `welcome.features`: at most this many entries, each at most this long. */
export const MAX_FEATURES = 64;
export const MAX_FEATURE_LENGTH = 64;
export const MAX_REPORT_REF_LENGTH = 512;
export const MAX_REPORT_REGISTRY_LENGTH = 255;
export const MAX_REPORT_DETAIL_LENGTH = 512;

/**
 * The feature list of a `welcome`, or `undefined` when the field is absent or not an array (it is then dropped, never
 * fatal). Entries are read one by one: bad ones (not a string, empty, too long) are dropped, the first 64 valid ones
 * kept. Entries this version does not know are kept: callers only ask about the features they know.
 */
export function parseWelcomeFeatures(input: unknown): string[] | undefined {
  if (!Array.isArray(input)) return undefined;
  const out: string[] = [];
  for (const f of input as unknown[]) {
    if (out.length >= MAX_FEATURES) break;
    if (typeof f === 'string' && f.length > 0 && f.length <= MAX_FEATURE_LENGTH) out.push(f);
  }
  return out;
}

export type PullOutcome = 'pulled' | 'cached' | 'denied' | 'refused' | 'failed';
const OUTCOMES: readonly string[] = ['pulled', 'cached', 'denied', 'refused', 'failed'];

/**
 * What happened to a run's image on the runner.
 * `denied`: the registry refused (401, 403, 404). `refused`: the runner's own allowlist refused the image.
 * `failed`: anything else (timeout, network, 5xx). `digest` is null when unknown. `detail` is a short fixed classification text (never text from a registry or daemon).
 */
export interface PullReport {
  type: 'pull_report';
  runId: string;
  epoch: number;
  ref: string;
  digest: string | null;
  registry: string;
  outcome: PullOutcome;
  detail?: string;
  at: number;
}

const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;
const idOk = (v: unknown): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= MAX_ID_LENGTH && v !== '__proto__';
const strMax = (v: unknown, max: number): v is string =>
  typeof v === 'string' && v.length > 0 && v.length <= max;

/** Shared validation for every host: unknown fields are stripped, a non-object is refused, nothing throws. */
export function validatePullReport(
  input: unknown
): { ok: true; value: PullReport } | { ok: false; error: string } {
  try {
    if (typeof input !== 'object' || input === null || Array.isArray(input))
      return { ok: false, error: 'pull_report must be an object' };
    const o = input as Record<string, unknown>;
    if (o.type !== 'pull_report') return { ok: false, error: 'pull_report: wrong type' };
    if (!idOk(o.runId)) return { ok: false, error: 'pull_report: invalid field "runId"' };
    if (typeof o.epoch !== 'number' || !Number.isSafeInteger(o.epoch) || o.epoch < 0)
      return { ok: false, error: 'pull_report: invalid field "epoch"' };
    if (!strMax(o.ref, MAX_REPORT_REF_LENGTH))
      return { ok: false, error: 'pull_report: invalid field "ref"' };
    if (o.digest !== null && !(typeof o.digest === 'string' && DIGEST_RE.test(o.digest)))
      return { ok: false, error: 'pull_report: invalid field "digest"' };
    if (!strMax(o.registry, MAX_REPORT_REGISTRY_LENGTH))
      return { ok: false, error: 'pull_report: invalid field "registry"' };
    if (typeof o.outcome !== 'string' || !OUTCOMES.includes(o.outcome))
      return { ok: false, error: 'pull_report: invalid field "outcome"' };
    if (
      o.detail !== undefined &&
      !(typeof o.detail === 'string' && o.detail.length <= MAX_REPORT_DETAIL_LENGTH)
    )
      return { ok: false, error: 'pull_report: invalid field "detail"' };
    if (typeof o.at !== 'number' || !Number.isFinite(o.at))
      return { ok: false, error: 'pull_report: invalid field "at"' };
    const value: PullReport = {
      type: 'pull_report',
      runId: o.runId,
      epoch: o.epoch,
      ref: o.ref,
      digest: o.digest,
      registry: o.registry,
      outcome: o.outcome as PullOutcome,
      ...(o.detail !== undefined ? { detail: o.detail } : {}),
      at: o.at,
    };
    return { ok: true, value };
  } catch {
    return { ok: false, error: 'pull_report: unreadable' };
  }
}
