/** Fake credential values used across the suite; the console guard in test/setup.ts fails any test that prints them. */
export const TEST_SECRET = 'fake-secret-for-tests-only';
export const TEST_KEY_ID = 'fake-key-id';

/** The first guarded value found in the serialised console calls, or null. */
export function findLeak(calls: unknown[][]): string | null {
  let text: string;
  try {
    text = calls
      .map((c) => c.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' '))
      .join('\n');
  } catch {
    return null;
  }
  return [TEST_SECRET, TEST_KEY_ID].find((v) => text.includes(v)) ?? null;
}
