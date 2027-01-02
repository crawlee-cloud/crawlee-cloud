import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    // Matches the default discovery this package relied on before this
    // config existed: unit tests live in test/*.test.ts.
    include: ['test/**/*.test.ts'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // The entrypoint wires signal handlers and calls main() at import
      // time — it is exercised by running the service, not unit tests.
      exclude: ['src/index.ts'],
      // Enforced floors, ratcheted up as coverage improves (set just below
      // the measured 75.1% lines / 74.9% statements / 71.6% functions /
      // 75.1% branches under vitest 4's AST-based v8 remapping).
      thresholds: {
        lines: 74,
        statements: 74,
        functions: 71,
        branches: 74,
      },
    },
  },
});
