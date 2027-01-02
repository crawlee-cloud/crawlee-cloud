import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

// The contract suite: runs against CONTRACT_BASE_URL over HTTP. See README.md.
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
    include: ['suite/**/*.contract.ts'],
    // Actor builds and runs on a real platform take minutes.
    testTimeout: 600_000,
    hookTimeout: 120_000,
    // One file at a time: the target is a shared, live server and recording
    // against a real account should be gentle with its rate limits.
    fileParallelism: false,
    reporters: ['verbose'],
  },
});
