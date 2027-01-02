/**
 * Pure helpers shared by the migration check and the HTTP replay: a stable
 * JSON form, a structural diff, and the glob matching used by the intended
 * lists. No I/O, so they are unit-tested on their own (diff.test.mjs).
 */

import { createHash } from 'node:crypto';

/** JSON with object keys sorted at every level, so equal values hash equally. */
export function stableStringify(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map(sortKeys);
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) out[k] = sortKeys(value[k]);
    return out;
  }
  return value;
}

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

/**
 * Structural diff of two JSON values. Returns one entry per leaf difference:
 * `{ path, kind, old, new }`, kind being `added` (only in `b`), `removed`
 * (only in `a`) or `changed`. Paths are dot-separated, array indices
 * included (`data.items.0.id`); the root is `$`.
 */
export function diffJson(a, b, path = '') {
  const here = path || '$';
  if (a === b) return [];
  const bothObjects =
    a &&
    b &&
    typeof a === 'object' &&
    typeof b === 'object' &&
    Array.isArray(a) === Array.isArray(b);
  if (!bothObjects) {
    return [{ path: here, kind: 'changed', old: a, new: b }];
  }
  const out = [];
  const keys = Array.isArray(a)
    ? Array.from({ length: Math.max(a.length, b.length) }, (_, i) => String(i))
    : [...new Set([...Object.keys(a), ...Object.keys(b)])].sort();
  for (const k of keys) {
    const child = path ? `${path}.${k}` : k;
    const inA = Object.prototype.hasOwnProperty.call(a, k);
    const inB = Object.prototype.hasOwnProperty.call(b, k);
    if (inA && !inB) out.push({ path: child, kind: 'removed', old: a[k] });
    else if (!inA && inB) out.push({ path: child, kind: 'added', new: b[k] });
    else out.push(...diffJson(a[k], b[k], child));
  }
  return out;
}

/**
 * Glob over dot-separated paths: `*` matches exactly one segment, `**` any
 * number of segments (including none). Anything else matches literally.
 */
export function pathMatches(pattern, path) {
  return matchSegments(pattern.split('.'), path.split('.'));
}

function matchSegments(p, s) {
  if (p.length === 0) return s.length === 0;
  const [head, ...rest] = p;
  if (head === '**') {
    for (let i = 0; i <= s.length; i++) if (matchSegments(rest, s.slice(i))) return true;
    return false;
  }
  if (s.length === 0) return false;
  if (head !== '*' && head !== s[0]) return false;
  return matchSegments(rest, s.slice(1));
}

/** `*` in a request-id pattern matches any run of characters. */
export function idMatches(pattern, id) {
  const re = new RegExp(
    '^' +
      pattern
        .split('*')
        .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, '\\$&'))
        .join('.*') +
      '$'
  );
  return re.test(id);
}

/** Drops every leaf whose path matches one of `patterns` (volatile fields). */
export function stripPaths(value, patterns, path = '') {
  if (!value || typeof value !== 'object') return value;
  if (Array.isArray(value)) {
    return value.map((v, i) => stripPaths(v, patterns, path ? `${path}.${i}` : String(i)));
  }
  const out = {};
  for (const [k, v] of Object.entries(value)) {
    const child = path ? `${path}.${k}` : k;
    if (patterns.some((p) => pathMatches(p, child))) continue;
    out[k] = stripPaths(v, patterns, child);
  }
  return out;
}

/**
 * Splits `diffs` (each carrying a `request` id) into those an intended entry
 * explains and those none does, and reports the entries that explained
 * nothing (stale: the list must only hold real differences). An entry's
 * `request` is an id pattern or an array of them; `path` a path glob;
 * `kind`, when set, must match too.
 */
export function classify(diffs, intended) {
  const used = new Set();
  const unexplained = [];
  const explained = [];
  for (const d of diffs) {
    const i = intended.findIndex(
      (e) =>
        [e.request].flat().some((r) => idMatches(r, d.request)) &&
        pathMatches(e.path, d.path) &&
        (e.kind === undefined || e.kind === d.kind)
    );
    if (i === -1) unexplained.push(d);
    else {
      used.add(i);
      explained.push({ ...d, reason: intended[i].reason });
    }
  }
  const stale = intended.filter((_, i) => !used.has(i));
  return { explained, unexplained, stale };
}
