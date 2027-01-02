import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // Tests read the contract's source, so they need no prior build and never
  // run against a stale dist.
  resolve: {
    alias: {
      '@crawlee-cloud/contract': fileURLToPath(
        new URL('../contract/src/index.ts', import.meta.url)
      ),
      '@crawlee-cloud/runner-protocol': fileURLToPath(
        new URL('../runner-protocol/src/index.ts', import.meta.url)
      ),
    },
  },
  test: {
    globals: true,
    include: ['test/integration/**/*.int.test.ts', 'test/integration/**/*.integration.test.ts'],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    pool: 'forks',
    // One file at a time: the suites share one database (vitest 4 replaced
    // poolOptions.forks.singleFork with maxWorkers).
    maxWorkers: 1,
  },
});
