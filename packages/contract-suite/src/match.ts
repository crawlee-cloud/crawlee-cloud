/**
 * Shape-and-semantics comparison of a normalised observation against its
 * golden. Not byte equality:
 *
 * - every key in the golden must be present in the actual value (extra keys
 *   in the actual value are allowed, and reported separately as `extras`);
 * - a placeholder in the golden is a matcher (`<id>` any non-empty string,
 *   `<timestamp>` any date, `<number>` any number, `<string>` any string,
 *   `<username>`/`<email>`/`<redacted>` any string);
 * - any other value must be equal, and arrays must have the same length.
 */
import { PLACEHOLDER } from './normalize.js';

export interface Mismatch {
  path: string;
  expected: unknown;
  actual: unknown;
  reason: string;
}

export interface MatchResult {
  ok: boolean;
  mismatches: Mismatch[];
  /** Paths present in the actual value but not in the golden (informational). */
  extras: string[];
}

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  return typeof v;
}

function matchesPlaceholder(placeholder: string, actual: unknown): boolean | undefined {
  switch (placeholder) {
    case PLACEHOLDER.id:
      return typeof actual === 'string' && actual.length > 0;
    case PLACEHOLDER.timestamp:
      return (
        actual === PLACEHOLDER.timestamp ||
        (typeof actual === 'string' && !Number.isNaN(Date.parse(actual))) ||
        (typeof actual === 'number' && actual > 0)
      );
    case PLACEHOLDER.number:
      return actual === PLACEHOLDER.number || typeof actual === 'number';
    case PLACEHOLDER.string:
    case PLACEHOLDER.username:
    case PLACEHOLDER.email:
    case PLACEHOLDER.redacted:
      return typeof actual === 'string';
    default:
      return undefined;
  }
}

function compare(expected: unknown, actual: unknown, path: string, out: MatchResult): void {
  if (typeof expected === 'string') {
    const p = matchesPlaceholder(expected, actual);
    if (p !== undefined) {
      if (!p) out.mismatches.push({ path, expected, actual, reason: `does not match ${expected}` });
      return;
    }
  }

  const te = typeOf(expected);
  const ta = typeOf(actual);
  if (te !== ta) {
    out.mismatches.push({ path, expected, actual, reason: `type ${ta}, expected ${te}` });
    return;
  }

  if (te === 'array') {
    const e = expected as unknown[];
    const a = actual as unknown[];
    if (e.length !== a.length) {
      out.mismatches.push({
        path,
        expected: e.length,
        actual: a.length,
        reason: `array length ${String(a.length)}, expected ${String(e.length)}`,
      });
      return;
    }
    e.forEach((v, i) => compare(v, a[i], `${path}[${String(i)}]`, out));
    return;
  }

  if (te === 'object') {
    const e = expected as Record<string, unknown>;
    const a = actual as Record<string, unknown>;
    for (const k of Object.keys(e)) {
      const p = path ? `${path}.${k}` : k;
      if (!(k in a)) {
        out.mismatches.push({ path: p, expected: e[k], actual: undefined, reason: 'missing' });
        continue;
      }
      compare(e[k], a[k], p, out);
    }
    for (const k of Object.keys(a)) {
      if (!(k in e)) out.extras.push(path ? `${path}.${k}` : k);
    }
    return;
  }

  if (expected !== actual) {
    out.mismatches.push({ path, expected, actual, reason: 'not equal' });
  }
}

export function matchGolden(golden: unknown, actual: unknown): MatchResult {
  const out: MatchResult = { ok: true, mismatches: [], extras: [] };
  compare(golden, actual, '', out);
  out.ok = out.mismatches.length === 0;
  return out;
}

/** Human-readable report for a failed match (at most `limit` lines). */
export function formatMismatches(result: MatchResult, limit = 40): string {
  const lines = result.mismatches.slice(0, limit).map((m) => {
    const show = (v: unknown) => {
      const s = JSON.stringify(v);
      return s === undefined ? 'undefined' : s.length > 120 ? `${s.slice(0, 117)}...` : s;
    };
    return `  ${m.path || '(root)'}: ${m.reason} (expected ${show(m.expected)}, got ${show(m.actual)})`;
  });
  const more = result.mismatches.length - limit;
  if (more > 0) lines.push(`  ... and ${String(more)} more`);
  return lines.join('\n');
}
