/**
 * The env templates must match what the code reads. `.env.example` once
 * shipped `JWT_SECRET` (nothing reads it: JWTs are signed with API_SECRET)
 * and lacked ADMIN_EMAIL / ADMIN_PASSWORD / CORS_ORIGINS / NODE_ENV (#82);
 * `.env.secure.example` listed dozens of settings no code implements. An
 * operator who sets a key the code ignores believes a setting took effect.
 *
 * Both directions are checked against the source of the API, the runner,
 * the dashboard and scripts/:
 * - every key a template documents (set, or commented out as `# KEY=`) is
 *   read somewhere;
 * - every variable the API, the runner and scripts/ read, and every
 *   NEXT_PUBLIC_* the dashboard reads, is documented in `.env.example`,
 *   unless it is listed in UNDOCUMENTED with the reason.
 *
 * A read is `process.env.KEY`, `process.env['KEY']`, or a call to an env
 * helper (`env('KEY')`, `envInt('KEY', ...)`, `intEnv('KEY', ...)`, ...):
 * any function whose name contains "env" called with a string literal.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));

/**
 * Read by the code on purpose but not documented in `.env.example`.
 */
const UNDOCUMENTED: Record<string, string> = {
  API_TOKEN: 'runner: unused, kept so existing configurations still load (docs/runner.md)',
  DIGITALOCEAN_TOKEN: 'alias of DO_TOKEN, named in the DO_TOKEN comment',
  // Documented in .env.example by PR #215 (docs/sync-december). Remove these
  // four entries once it is merged.
  ALLOWED_IMAGE_PREFIXES: 'documented by PR #215',
  IMAGE_OWNER_PREFIX: 'documented by PR #215',
  REGISTRY_AUTH_PREFIXES: 'documented by PR #215',
  WEBHOOK_ALLOW_PRIVATE_CIDRS: 'documented by PR #215',
};

const READ_PATTERNS = [
  /process\.env\.([A-Z][A-Z0-9_]*)/g,
  /process\.env\[\s*['"`]([A-Z][A-Z0-9_]*)['"`]\s*\]/g,
  /\b\w*[eE]nv\w*\(\s*['"`]([A-Z][A-Z0-9_]*)['"`]/g,
];

function sourceFiles(dir: string): string[] {
  return readdirSync(join(ROOT, dir), { recursive: true, encoding: 'utf8' })
    .filter((f) => /\.(ts|tsx|js|mjs)$/.test(f) && !/\.test\.tsx?$/.test(f))
    .filter((f) => !f.split(/[\\/]/).includes('node_modules'))
    .map((f) => join(dir, f));
}

function readsIn(files: string[]): Set<string> {
  const keys = new Set<string>();
  for (const file of files) {
    const text = readFileSync(join(ROOT, file), 'utf8');
    for (const pattern of READ_PATTERNS) {
      for (const match of text.matchAll(pattern)) keys.add(match[1]);
    }
  }
  return keys;
}

/** Keys a template documents: `KEY=...` or commented out as `# KEY=...`. */
function templateKeys(file: string): Set<string> {
  const keys = new Set<string>();
  for (const line of readFileSync(join(ROOT, file), 'utf8').split('\n')) {
    const match = /^#?\s*([A-Z][A-Z0-9_]*)=/.exec(line);
    if (match) keys.add(match[1]);
  }
  return keys;
}

const backend = [
  ...sourceFiles('packages/api/src'),
  ...sourceFiles('packages/runner/src'),
  ...sourceFiles('scripts'),
];
const dashboard = [...sourceFiles('packages/dashboard/src'), 'packages/dashboard/next.config.ts'];
const backendReads = readsIn(backend);
const dashboardReads = readsIn(dashboard);
const allReads = new Set([...backendReads, ...dashboardReads]);

describe('env templates', () => {
  it('finds the reads it is meant to find', () => {
    // Guards the scan itself: an empty or broken scan would pass the checks
    // below vacuously in one direction.
    for (const key of ['API_SECRET', 'NODE_ENV', 'DEFAULT_MEMORY_MB', 'SCALER_RUNNER_MEMORY_MB']) {
      expect(backendReads.has(key), key).toBe(true);
    }
    expect(dashboardReads.has('NEXT_PUBLIC_API_URL')).toBe(true);
  });

  it.each(['.env.example', '.env.secure.example'])(
    '%s documents only keys the code reads',
    (file) => {
      const unread = [...templateKeys(file)].filter((key) => !allReads.has(key));
      expect(unread).toEqual([]);
    }
  );

  it('.env.example documents every variable the API, runner, dashboard and scripts read', () => {
    const documented = templateKeys('.env.example');
    const wanted = [
      ...backendReads,
      ...[...dashboardReads].filter((key) => key.startsWith('NEXT_PUBLIC_')),
    ];
    const missing = wanted.filter((key) => !documented.has(key) && !(key in UNDOCUMENTED));
    expect(missing).toEqual([]);
  });

  it('keeps UNDOCUMENTED to keys the code still reads', () => {
    const stale = Object.keys(UNDOCUMENTED).filter((key) => !allReads.has(key));
    expect(stale).toEqual([]);
  });

  it('has no JWT_SECRET: JWTs are signed with API_SECRET', () => {
    expect(templateKeys('.env.example').has('JWT_SECRET')).toBe(false);
    expect(templateKeys('.env.secure.example').has('JWT_SECRET')).toBe(false);
  });
});
