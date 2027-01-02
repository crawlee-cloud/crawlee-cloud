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
    include: ['src/**/*.test.ts', 'test/**/*.test.ts'],
    exclude: ['test/integration/**'],
    coverage: {
      provider: 'v8',
      include: ['src/**/*.ts'],
      // Enforced floors, ratcheted up as coverage improves. Set via
      // `npm run test:coverage` in CI; a drop below these fails the build.
      thresholds: {
        lines: 70,
        statements: 70,
        functions: 70,
        branches: 74,
      },
    },
  },
});
