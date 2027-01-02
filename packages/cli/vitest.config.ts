import { defineConfig } from 'vitest/config';

// CLI integration tests live under test/integration/ and require a running
// API server at localhost:3000. They're invoked via the dedicated
// `test:integration` script (see vitest.integration.config.ts) — exclude
// them from the default discovery so a plain `vitest run` (CI's unit-tests
// job, contributors running `npm test` without infra up) doesn't try to
// hit the network.
export default defineConfig({
  test: {
    globals: true,
    include: ['test/**/*.test.ts'],
    exclude: ['test/integration/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Enforced floors, ratcheted up as coverage improves (set just below
      // the measured 73.6% lines / 73.6% statements / 81.7% functions /
      // 69.0% branches, once login, init, dev and run got unit tests).
      thresholds: {
        lines: 73,
        statements: 73,
        functions: 81,
        branches: 68,
      },
    },
  },
});
