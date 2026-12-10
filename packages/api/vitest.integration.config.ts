import { defineConfig } from 'vitest/config';

export default defineConfig({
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
