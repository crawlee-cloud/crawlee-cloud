import { defineConfig } from 'vitest/config';

// Unit tests of the suite's own machinery (normaliser, matcher, recorder
// guards). They need no server. The contract suite itself has its own config
// (vitest.contract.config.ts) and runs only through `npm run contract`.
export default defineConfig({
  test: {
    include: ['test/**/*.test.ts'],
  },
});
