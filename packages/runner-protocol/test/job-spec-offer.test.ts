import { describe, expect, it } from 'vitest';
import { parseServerMessage } from '../src/runner-guards.js';

const base = { type: 'offer', runId: 'r1', epoch: 1, leaseTtlMs: 180_000 };
const env = { v: 1, epk: 'AAAA', iv: 'BBBB', ct: 'CCCC' };

describe('offer with a job spec envelope', () => {
  it('passes a well-formed envelope through and still accepts an offer without one', () => {
    const r = parseServerMessage({ ...base, jobSpec: env });
    expect(r.ok && r.message).toEqual({ ...base, jobSpec: env });
    const bare = parseServerMessage(base);
    expect(bare.ok && 'jobSpec' in bare.message).toBe(false);
  });
  it('strips unknown fields inside the envelope', () => {
    const r = parseServerMessage({ ...base, jobSpec: { ...env, extra: 1 } });
    expect(r.ok && r.message).toEqual({ ...base, jobSpec: env });
  });
  it('takes the largest sealed spec the sender produces (3 MiB of ciphertext chars: a 256 KB spec that escapes heavily seals to about 1.4 M)', () => {
    for (const n of [1_400_000, 3 * 1024 * 1024, 4 * 1024 * 1024]) {
      const r = parseServerMessage({ ...base, jobSpec: { ...env, ct: 'A'.repeat(n) } });
      expect(r.ok, String(n)).toBe(true);
    }
  });
  it('rejects a malformed envelope', () => {
    for (const bad of [
      { ...env, v: 2 },
      { ...env, epk: 5 },
      { ...env, iv: '' },
      { ...env, ct: 'x'.repeat(4 * 1024 * 1024 + 1) },
      'str',
      null,
      [],
    ]) {
      expect(parseServerMessage({ ...base, jobSpec: bad }).ok).toBe(false);
    }
  });
});
