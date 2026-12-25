import { inspect } from 'node:util';

/** Fake credential values used across the suite; the console guard in test/setup.ts fails any test that prints them. */
export const TEST_SECRET = 'fake-secret-for-tests-only';
export const TEST_KEY_ID = 'fake-key-id';

/** One argument as text: Errors, circular objects and anything else, each in its own try/catch. */
export function render(a: unknown): string {
  try {
    return typeof a === 'string' ? a : inspect(a, { depth: 10 });
  } catch {
    return '[unprintable]';
  }
}

/** The first guarded value found in the rendered calls, or null. */
export function findLeak(calls: unknown[][]): string | null {
  const text = calls.map((c) => c.map(render).join(' ')).join('\n');
  return [TEST_SECRET, TEST_KEY_ID].find((v) => text.includes(v)) ?? null;
}

/** Everything written to the console and to stdout/stderr since the last `clearRecorded`, as call argument lists. */
const recordedCalls: unknown[][] = [];
export const recorded = (): unknown[][] => recordedCalls;
export const clearRecorded = (): void => {
  recordedCalls.length = 0;
};
export const record = (args: unknown[]): void => {
  // rendered now: an object changed or freed later must not hide a leak
  recordedCalls.push([args.map(render).join(' ')]);
};
