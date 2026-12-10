import { describe, expect, it } from 'vitest';
import {
  assertNoSecrets,
  containsTokenShape,
  normalize,
  PLACEHOLDER,
  SecretLeakError,
} from '../src/normalize.js';

// Token-shaped fixtures are assembled at runtime so that no literal token
// ever appears in the source (secret scanners would flag it).
const fakeApifyToken = ['apify', 'api', 'x'.repeat(30)].join('_');
const fakeJwt = ['eyJhbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJjb250cmFjdCJ9', 'c2lnbmF0dXJlLXZhbHVl'].join(
  '.'
);

describe('normalize', () => {
  it('replaces server ids by key, and the same ids inside URLs and text', () => {
    const out = normalize(
      {
        id: 'WkzbQMuFYuamGv3YF',
        actId: 'moJRLRc85AitArpNN',
        defaultDatasetId: 'aB3dE5fG7hI9jK1lM',
        url: 'https://api.apify.com/v2/datasets/aB3dE5fG7hI9jK1lM/items?format=json',
        note: 'run WkzbQMuFYuamGv3YF finished',
      },
      { baseUrl: 'https://api.apify.com' }
    );
    expect(out).toEqual({
      actId: PLACEHOLDER.id,
      defaultDatasetId: PLACEHOLDER.id,
      id: PLACEHOLDER.id,
      note: 'run <id> finished',
      url: '<base>/v2/datasets/<id>/items?format=json',
    });
  });

  it('keeps ids we chose ourselves (exclusiveStartId) and values that are not ids', () => {
    expect(normalize({ exclusiveStartId: 'abc', n: 3, label: 'x' })).toEqual({
      exclusiveStartId: 'abc',
      label: 'x',
      n: 3,
    });
  });

  it('replaces timestamps by key and inside strings (ISO and RFC 2822)', () => {
    const out = normalize({
      createdAt: '2026-12-10T10:11:12.345Z',
      finishedAt: null,
      lockExpiresAt: 1765361472000,
      text: 'at 2026-12-10T10:11:12Z and Wed, 10 Dec 2026 10:11:12 GMT',
    });
    expect(out).toEqual({
      createdAt: PLACEHOLDER.timestamp,
      finishedAt: null,
      lockExpiresAt: PLACEHOLDER.timestamp,
      text: 'at <timestamp> and <timestamp>',
    });
  });

  it('replaces account identity and secrets everywhere', () => {
    const out = normalize(
      {
        username: 'jane-doe',
        email: 'jane@example.org',
        userId: 'useridvalue000001',
        name: 'jane-doe~my-actor',
        log: `token=${fakeApifyToken} user useridvalue000001`,
      },
      { secrets: [fakeApifyToken, 'useridvalue000001', 'jane-doe', 'jane@example.org'] }
    );
    expect(out).toEqual({
      email: PLACEHOLDER.email,
      log: 'token=<redacted> user <redacted>',
      name: '<redacted>~my-actor',
      userId: PLACEHOLDER.id,
      username: PLACEHOLDER.username,
    });
  });

  it('scrubs token shapes and token/signature query parameters even when not listed as secrets', () => {
    const out = normalize({
      a: `Bearer ${fakeApifyToken}`,
      b: `jwt ${fakeJwt}`,
      c: 'https://x.test/items?token=abc123&signature=s1g2n3',
    }) as Record<string, string>;
    expect(out.a).toBe('Bearer <redacted>');
    expect(out.b).toBe('jwt <redacted>');
    expect(out.c).toBe('https://x.test/items?token=<redacted>&signature=<signature>');
  });

  it('replaces the per-run tag in names and keys', () => {
    expect(
      normalize({ name: 'contract-k3y9a1b2-ds', ['contract-k3y9a1b2-x']: 1 }, { tag: 'k3y9a1b2' })
    ).toEqual({
      'contract-<tag>-x': 1,
      name: 'contract-<tag>-ds',
    });
  });

  it('turns every number under volatile keys into <number>', () => {
    expect(
      normalize({
        itemCount: 3,
        stats: { readCount: 7, nested: { writeCount: 2 }, label: 'x' },
        usage: { ACTOR_COMPUTE_UNITS: 0.01 },
      })
    ).toEqual({
      itemCount: 3,
      stats: {
        label: 'x',
        nested: { writeCount: PLACEHOLDER.number },
        readCount: PLACEHOLDER.number,
      },
      usage: { ACTOR_COMPUTE_UNITS: PLACEHOLDER.number },
    });
  });

  it('replaces error messages (prose) but keeps the error type', () => {
    expect(
      normalize({ error: { type: 'record-not-found', message: 'Dataset was not found' } })
    ).toEqual({
      error: { message: PLACEHOLDER.string, type: 'record-not-found' },
    });
  });

  it('sorts object keys, keeps array order, and maps undefined to null', () => {
    const out = normalize({ b: [3, 1, 2], a: undefined });
    expect(Object.keys(out as object)).toEqual(['a', 'b']);
    expect(out).toEqual({ a: null, b: [3, 1, 2] });
  });

  it('does not modify its input', () => {
    const input = { id: 'AbCdEfGhIjKlMnOpQ', createdAt: '2026-12-10T10:11:12Z' };
    const copy = structuredClone(input);
    normalize(input);
    expect(input).toEqual(copy);
  });

  it('is idempotent', () => {
    const input = {
      id: 'AbCdEfGhIjKlMnOpQ',
      createdAt: '2026-12-10T10:11:12Z',
      url: 'https://api.apify.com/v2/acts/AbCdEfGhIjKlMnOpQ',
      stats: { n: 1 },
    };
    const once = normalize(input, { baseUrl: 'https://api.apify.com' });
    expect(normalize(once, { baseUrl: 'https://api.apify.com' })).toEqual(once);
  });

  it('maps the same scenario from two servers with different ids and hosts to the same golden', () => {
    const apify = normalize(
      {
        id: 'WkzbQMuFYuamGv3YF',
        createdAt: '2026-01-01T00:00:00.000Z',
        name: 'contract-aaaa1111-ds',
        itemCount: 0,
      },
      { tag: 'aaaa1111', baseUrl: 'https://api.apify.com' }
    );
    const other = normalize(
      {
        id: 'V1StGXR8_Z5jdHi6B-myT',
        createdAt: '2026-12-10T09:00:00Z',
        name: 'contract-bbbb2222-ds',
        itemCount: 0,
      },
      { tag: 'bbbb2222', baseUrl: 'http://127.0.0.1:3000' }
    );
    expect(other).toEqual(apify);
  });
});

describe('assertNoSecrets', () => {
  it('passes clean text', () => {
    expect(() => assertNoSecrets('{"id":"<id>"}', ['s3cret-value'])).not.toThrow();
  });

  it('throws on a listed secret without echoing it', () => {
    let err: unknown;
    try {
      assertNoSecrets('{"x":"has s3cret-value inside"}', ['s3cret-value']);
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(SecretLeakError);
    expect((err as Error).message).not.toContain('s3cret-value');
  });

  it('throws on token shapes', () => {
    expect(() => assertNoSecrets(`{"t":"${fakeApifyToken}"}`)).toThrow(SecretLeakError);
    expect(() => assertNoSecrets(`{"t":"${fakeJwt}"}`)).toThrow(SecretLeakError);
  });

  it('ignores secrets too short to be meaningful', () => {
    expect(() => assertNoSecrets('abc', ['ab'])).not.toThrow();
  });

  it('containsTokenShape is stateless across calls', () => {
    expect(containsTokenShape(fakeApifyToken)).toBe(true);
    expect(containsTokenShape(fakeApifyToken)).toBe(true);
    expect(containsTokenShape('nothing here')).toBe(false);
  });
});

describe('normalize: Date values (apify-client parses *At fields into Date)', () => {
  it('maps a valid Date to <timestamp>, under any key', () => {
    const out = normalize({
      ds: { createdAt: new Date('2026-01-01T00:00:00Z'), id: 'aB3dE5fG7hI9jK1lM' },
      nested: [new Date(1_700_000_000_000)],
    });
    expect(out).toEqual({
      ds: { createdAt: PLACEHOLDER.timestamp, id: PLACEHOLDER.id },
      nested: [PLACEHOLDER.timestamp],
    });
  });

  it('keeps an invalid Date distinguishable from a timestamp and from {}', () => {
    expect(normalize({ modifiedAt: new Date('nope') })).toEqual({ modifiedAt: 'Invalid Date' });
  });
});
