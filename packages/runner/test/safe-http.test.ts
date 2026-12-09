/**
 * Runs the shared SSRF test vectors against the runner's copy of the
 * outbound HTTP client, and proves the API's copy is byte-identical.
 */
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, it, expect } from 'vitest';
import { runSafeHttpSuite } from './safe-http.suite.js';

runSafeHttpSuite('runner', () => import('../src/safe-http.js'));

describe('safe-http duplication', () => {
  it('is byte-identical to packages/api/src/lib/safe-http.ts', () => {
    const runnerCopy = readFileSync(
      fileURLToPath(new URL('../src/safe-http.ts', import.meta.url)),
      'utf8'
    );
    const apiCopy = readFileSync(
      fileURLToPath(new URL('../../api/src/lib/safe-http.ts', import.meta.url)),
      'utf8'
    );
    expect(runnerCopy).toBe(apiCopy);
  });
});
