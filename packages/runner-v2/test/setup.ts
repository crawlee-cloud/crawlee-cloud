import { afterEach, beforeEach } from 'vitest';
import { clearRecorded, findLeak, record, recorded } from './bucketSecrets.js';

// Every test: console and stdout/stderr output (still passed through) must never contain the fake bucket
// credentials. The recorders sit behind accessors, so a test that re-spies a method keeps being recorded.
function wrap(target: object, name: string): void {
  const own = Object.getOwnPropertyDescriptor(target, name);
  let current = (own?.value ?? (target as Record<string, unknown>)[name]) as (
    ...a: unknown[]
  ) => unknown;
  const recording = (fn: (...a: unknown[]) => unknown) =>
    function (this: unknown, ...args: unknown[]) {
      record(args);
      return fn.apply(this, args);
    };
  let installed = recording(current);
  Object.defineProperty(target, name, {
    configurable: true,
    enumerable: own?.enumerable ?? true,
    get: () => installed,
    set: (v: (...a: unknown[]) => unknown) => {
      current = v;
      installed = recording(v);
    },
  });
}

for (const m of ['log', 'info', 'warn', 'error', 'debug']) wrap(console, m);
wrap(process.stdout, 'write');
wrap(process.stderr, 'write');

beforeEach(() => clearRecorded());
afterEach(() => {
  const leak = findLeak(recorded());
  clearRecorded();
  if (leak) throw new Error('a test printed a guarded credential value');
});
