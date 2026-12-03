/**
 * Runs the shared SSRF test vectors (owned by the runner package, see
 * packages/runner/test/safe-http.suite.ts) against the API's copy of the
 * outbound HTTP client, and proves the runner's copy is byte-identical.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { runSafeHttpSuite } from '../../runner/test/safe-http.suite.js';

runSafeHttpSuite('api', () => import('../src/lib/safe-http.js'));

describe('safe-http duplication', () => {
  it('is byte-identical to packages/runner/src/safe-http.ts', () => {
    const apiCopy = readFileSync(
      fileURLToPath(new URL('../src/lib/safe-http.ts', import.meta.url)),
      'utf8'
    );
    const runnerCopy = readFileSync(
      fileURLToPath(new URL('../../runner/src/safe-http.ts', import.meta.url)),
      'utf8'
    );
    expect(apiCopy).toBe(runnerCopy);
  });
});
