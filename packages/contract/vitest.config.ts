import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

export default defineConfig({
  // The run status test reads the runner protocol's source, so it needs no
  // prior build of that package.
  resolve: {
    alias: {
      '@crawlee-cloud/runner-protocol': fileURLToPath(
        new URL('../runner-protocol/src/index.ts', import.meta.url)
      ),
    },
  },
  test: {
    include: ['test/**/*.test.ts'],
  },
});
