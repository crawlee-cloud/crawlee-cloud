import { describe, expect, it } from 'vitest';
import {
  MAX_ID_LENGTH,
  RUNNER_FEATURES,
  isPullReportDetail,
  parseServerMessage,
  parseWelcomeFeatures,
  validatePullReport,
} from '../src/index.js';

const DIGEST = `sha256:${'a'.repeat(64)}`;
const good = () => ({
  type: 'pull_report',
  runId: 'run1',
  epoch: 2,
  ref: `ghcr.io/acme/actor@${DIGEST}`,
  digest: DIGEST,
  registry: 'ghcr.io',
  outcome: 'pulled',
  at: 1_700_000_000_000,
});

describe('validatePullReport', () => {
  it('accepts a well-formed report and strips unknown fields', () => {
    const r = validatePullReport({ ...good(), extra: 'x', detail: 'pull failed' });
    expect(r).toEqual({ ok: true, value: { ...good(), detail: 'pull failed' } });
  });
  it('accepts a null digest and every outcome', () => {
    for (const outcome of ['pulled', 'cached', 'denied', 'refused', 'failed'])
      expect(validatePullReport({ ...good(), outcome, digest: null }).ok).toBe(true);
  });
  it.each([
    ['bad outcome', { outcome: 'weird' }],
    ['missing outcome', { outcome: undefined }],
    ['short digest', { digest: 'sha256:abc' }],
    ['uppercase digest', { digest: `sha256:${'A'.repeat(64)}` }],
    ['no digest prefix', { digest: 'a'.repeat(64) }],
    ['undefined digest', { digest: undefined }],
    ['long runId', { runId: 'x'.repeat(MAX_ID_LENGTH + 1) }],
    ['empty runId', { runId: '' }],
    ['proto runId', { runId: '__proto__' }],
    ['float epoch', { epoch: 1.5 }],
    ['negative epoch', { epoch: -1 }],
    ['long ref', { ref: 'x'.repeat(513) }],
    ['empty ref', { ref: '' }],
    ['long registry', { registry: 'x'.repeat(256) }],
    ['empty registry', { registry: '' }],
    ['NaN at', { at: NaN }],
    ['Infinity at', { at: Infinity }],
    ['string at', { at: '1' }],
    ['long detail', { detail: 'x'.repeat(513) }],
    ['free-text detail (N2)', { detail: 'denied: Bearer abc123 for user bob' }],
    ['multi-line detail (N2)', { detail: 'pull failed\nBearer abc123' }],
    ['a known text with a tail (N2)', { detail: 'pull failed: password=hunter2' }],
    ['a daemon status out of range', { detail: 'the docker daemon returned 999' }],
    ['ref with a newline (N2)', { ref: 'ghcr.io/acme/x\nBearer abc' }],
    ['ref with a control character (N2)', { ref: 'ghcr.io/acme/x\u0000y' }],
    ['registry with a newline (N2)', { registry: 'ghcr.io\nx' }],
    ['registry with a control character (N2)', { registry: 'ghcr.io\u001b[31m' }],
    ['non-string detail', { detail: 5 }],
    ['wrong type', { type: 'other' }],
  ])('rejects %s', (_n, over) => {
    const r = validatePullReport({ ...good(), ...over });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(typeof r.error).toBe('string');
  });
  it.each([
    'registry refused the pull',
    'pull timed out',
    'pull failed',
    "image not in the runner's allowlist",
    'the pulled image does not match the digest in the spec',
    'the docker daemon returned 401',
    'the docker daemon returned 503',
    'pull timed out after 1800s',
    'network error (ECONNRESET)',
  ])('accepts the fixed detail %s', (detail) => {
    expect(validatePullReport({ ...good(), detail }).ok).toBe(true);
    expect(isPullReportDetail(detail)).toBe(true);
  });
  it('accepts the longest ref and registry', () => {
    expect(
      validatePullReport({
        ...good(),
        ref: 'x'.repeat(512),
        registry: 'r'.repeat(255),
      }).ok
    ).toBe(true);
  });
  it.each([null, undefined, 'x', 5, [], [good()], true])('rejects non-object %s', (v) => {
    expect(validatePullReport(v).ok).toBe(false);
  });
  it('does not throw on hostile input', () => {
    const hostile = new Proxy(
      {},
      {
        get() {
          throw new Error('boom');
        },
      }
    );
    expect(() => validatePullReport(hostile)).not.toThrow();
    expect(validatePullReport(hostile).ok).toBe(false);
  });
});

describe('features in welcome', () => {
  it('lists pull_report as a runner feature', () => {
    expect(RUNNER_FEATURES).toContain('pull_report');
  });
  it('parseWelcomeFeatures keeps strings and ignores unknown ones by passing them through', () => {
    expect(parseWelcomeFeatures(['pull_report', 'future'])).toEqual(['pull_report', 'future']);
  });
  it.each([
    ['not an array', 'pull_report'],
    ['object', { a: 1 }],
    ['number', 3],
    ['null', null],
  ])('drops %s', (_n, v) => {
    expect(parseWelcomeFeatures(v)).toBeUndefined();
  });
  it('drops bad entries one by one and keeps the valid ones', () => {
    expect(parseWelcomeFeatures(['pull_report', '', 'x'.repeat(65)])).toEqual(['pull_report']);
    expect(parseWelcomeFeatures(['pull_report', 5, null, 'b'])).toEqual(['pull_report', 'b']);
    expect(parseWelcomeFeatures([''])).toEqual([]);
  });
  it('keeps the first 64 valid entries of a longer list', () => {
    const v = ['', ...Array.from({ length: 70 }, (_, i) => `f${i}`)];
    const out = parseWelcomeFeatures(v);
    expect(out).toHaveLength(64);
    expect(out?.[0]).toBe('f0');
    expect(out?.[63]).toBe('f63');
  });
  it('accepts exactly 64 entries of 64 chars', () => {
    const v = Array.from({ length: 64 }, (_, i) => String(i).padStart(64, 'x'));
    expect(parseWelcomeFeatures(v)).toEqual(v);
  });
  it('parseServerMessage reads welcome and never fails on bad features', () => {
    const ok = parseServerMessage({ type: 'welcome', features: ['pull_report'], junk: 1 });
    expect(ok).toEqual({ ok: true, message: { type: 'welcome', features: ['pull_report'] } });
    const bad = parseServerMessage({ type: 'welcome', features: 'nope' });
    expect(bad).toEqual({ ok: true, message: { type: 'welcome' } });
    expect(parseServerMessage({ type: 'welcome' })).toEqual({
      ok: true,
      message: { type: 'welcome' },
    });
  });
});
