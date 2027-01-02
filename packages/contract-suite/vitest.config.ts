import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// Unit tests of the suite's own machinery (normaliser, matcher, recorder
// guards). They need no server. The contract suite itself has its own config
// (vitest.contract.config.ts) and runs only through `npm run contract`.
export default defineConfig({
  // The contract's source, so no prior build is needed (zod-free entry).
  resolve: {
    alias: {
      '@crawlee-cloud/contract/helpers': fileURLToPath(
        new URL('../contract/src/helpers.ts', import.meta.url)
      ),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      thresholds: {
        statements: 70,
        branches: 72,
        functions: 70,
        lines: 70,
      },
    },
  },
});
