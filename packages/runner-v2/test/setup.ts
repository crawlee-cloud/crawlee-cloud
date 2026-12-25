import { afterEach, beforeEach, vi } from 'vitest';
import { findLeak } from './bucketSecrets.js';

// Every test: console output (still passed through) must never contain the fake bucket credentials.
const methods = ['log', 'info', 'warn', 'error', 'debug'] as const;
let spies: ReturnType<typeof vi.spyOn>[] = [];
beforeEach(() => {
  spies = methods.map((m) => vi.spyOn(console, m));
});
afterEach(() => {
  const leak = findLeak(spies.flatMap((s) => s.mock.calls as unknown[][]));
  spies.forEach((s) => s.mockRestore());
  if (leak) throw new Error('a test printed a guarded credential value');
});
