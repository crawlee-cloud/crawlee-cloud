import { defineConfig } from 'vitest/config';

// Root `npx vitest run`: each package keeps its own config (aliases,
// environment, include/exclude). `npm test` runs them per package via turbo.
export default defineConfig({
  test: {
    projects: [
      'packages/cli',
      'packages/api',
      'packages/runner',
      'packages/dashboard',
      'packages/contract',
      'packages/runner-protocol',
      'packages/runner-v2',
      'packages/contract-suite',
    ],
  },
});
