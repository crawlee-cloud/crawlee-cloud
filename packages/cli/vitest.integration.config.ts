import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    globals: true,
    include: ['test/integration/**/*.int.test.ts'],
    testTimeout: 60_000,
    hookTimeout: 60_000,
    pool: 'forks',
    // One file at a time: the suites share one database (vitest 4 replaced
    // poolOptions.forks.singleFork with maxWorkers).
    maxWorkers: 1,
  },
});
