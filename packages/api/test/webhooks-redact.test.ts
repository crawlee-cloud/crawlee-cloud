/**
 * Stored-copy secret redaction for webhook test dispatch (routes/webhooks.ts).
 * KEEP IN SYNC with packages/runner/test/redact-secrets.test.ts.
 */
import { describe, it, expect } from 'vitest';
import { redactSecretsForStorage } from '../src/routes/webhooks.js';

describe('redactSecretsForStorage (API)', () => {
  it('redacts within a JSON string and returns JSON', () => {
    const input = JSON.stringify({ token: 'tok-abcdefgh-9999', ok: 1 });
    expect(redactSecretsForStorage(input)).toBe('{"token":"••• 9999","ok":1}');
  });

  it('keeps an own "__proto__" key, redacted, in the stored copy', () => {
    const input = '{"__proto__":{"token":"tok-abcdefgh-9999"},"ok":1}';
    expect(redactSecretsForStorage(input)).toBe('{"__proto__":{"token":"••• 9999"},"ok":1}');
  });
});
