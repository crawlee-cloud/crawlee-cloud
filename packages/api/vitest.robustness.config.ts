import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Input robustness suite (test/robustness/, #217). Needs a prior `npm run
// build` (it starts dist/index.js) and the integration-test infrastructure.
export default defineConfig({
  resolve: {
    alias: {
      '@crawlee-cloud/contract': fileURLToPath(
        new URL('../contract/src/index.ts', import.meta.url)
      ),
    },
  },
  test: {
    globals: true,
    include: ['test/robustness/**/*.robustness.ts'],
    testTimeout: 60_000,
    hookTimeout: 180_000,
    pool: 'forks',
    maxWorkers: 1,
  },
});
