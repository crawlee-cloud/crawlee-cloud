/**
 * Sends the requests of requests.json to both APIs and diffs the answers.
 */

import { diffJson, sha256, stripPaths } from './diff.mjs';

/** Replaces `{{a.b}}` with the seeded id at that path. */
export function fill(template, ids) {
  return template.replace(/\{\{([\w.-]+)\}\}/g, (_, name) => {
    const v = name.split('.').reduce((o, k) => (o == null ? undefined : o[k]), ids);
    if (v === undefined) throw new Error(`requests.json: unknown placeholder {{${name}}}`);
    return encodeURIComponent(String(v));
  });
}

function tokenFor(as, ids, jwt) {
  switch (as ?? 'admin') {
    case 'admin':
      return ids.adminKey;
    case 'adminJwt':
      return jwt;
    case 'user2':
      return ids.user2Key;
    case 'invalid':
      return 'cp_not-a-real-key-0000000000000000';
    case 'none':
      return null;
    default:
      throw new Error(`requests.json: unknown "as": ${as}`);
  }
}

/** API keys always authenticate as role `user`; admin-only routes need a login JWT. */
async function login(base, { email, password }) {
  const r = await fetch(`${base}/v2/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ email, password }),
  });
  if (!r.ok) throw new Error(`login on ${base} failed: ${r.status}`);
  return (await r.json()).data.token;
}

/**
 * `{ status, contentType, body }`: body parsed when JSON, else text, else a
 * hash. The two APIs listen on different ports, so their own base URL (in
 * consoleUrl, recordPublicUrl, ...) is replaced by `{{base}}` first.
 */
async function capture(base, req, ids, jwt) {
  const token = tokenFor(req.as, ids, jwt);
  const r = await fetch(`${base}${fill(req.path, ids)}`, {
    method: req.method ?? 'GET',
    headers: {
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(req.body !== undefined ? { 'content-type': 'application/json' } : {}),
      ...(req.headers ?? {}),
    },
    body: req.body !== undefined ? JSON.stringify(req.body) : undefined,
    redirect: 'manual',
  });
  const contentType = (r.headers.get('content-type') ?? '').replace(/\s+/g, '').toLowerCase();
  const bytes = Buffer.from(await r.arrayBuffer());
  const text = () => bytes.toString('utf8').replaceAll(base, '{{base}}');
  let body;
  if (contentType.includes('json')) {
    try {
      body = JSON.parse(text());
    } catch {
      body = { $invalidJson: bytes.toString('utf8') };
    }
  } else if (contentType.startsWith('text/') || bytes.length === 0) {
    body = text();
  } else {
    body = { $bytes: bytes.length, $sha256: sha256(bytes) };
  }
  return { status: r.status, contentType, body };
}

/**
 * Replays every request against `oldBase` then `newBase` (one at a time, in
 * order) and returns the raw answers plus the diff entries of each.
 */
export async function replay({ requests, ids, oldBase, newBase, volatile, admin }) {
  const oldJwt = await login(oldBase, admin);
  const newJwt = await login(newBase, admin);
  const results = [];
  const diffs = [];
  for (const req of requests) {
    const oldRes = await capture(oldBase, req, ids, oldJwt);
    const newRes = await capture(newBase, req, ids, newJwt);
    const a = stripPaths(oldRes, volatile);
    const b = stripPaths(newRes, volatile);
    const d = diffJson(a, b).map((x) => ({ request: req.id, ...x }));
    results.push({ id: req.id, path: req.path, old: oldRes, new: newRes, diffs: d.length });
    diffs.push(...d);
  }
  return { results, diffs };
}
