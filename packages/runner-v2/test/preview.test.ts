import { describe, expect, it } from 'vitest';
import {
  PREVIEW_MAX_BYTES,
  PreviewCollector,
  uploadPreview,
  type PreviewTarget,
} from '../src/segments/preview.js';

describe('PreviewCollector', () => {
  it('keeps at most 100 items', () => {
    const c = new PreviewCollector();
    c.add(Array.from({ length: 150 }, (_, n) => ({ n })));
    expect(c.items()).toHaveLength(100);
    expect((c.items()[99] as { n: number }).n).toBe(99);
  });

  it('keeps the JSON list at or under 128 KiB and stops at the first item that does not fit', () => {
    const c = new PreviewCollector();
    const big = (n: number) => ({ n, pad: 'x'.repeat(60 * 1024) });
    c.add([big(0), big(1), big(2)]);
    expect(c.items()).toHaveLength(2);
    expect(Buffer.byteLength(JSON.stringify(c.items()))).toBeLessThanOrEqual(PREVIEW_MAX_BYTES);
    c.add([{ small: true }]);
    expect(c.items()).toHaveLength(2);
  });

  it('counts bytes, not characters', () => {
    const c = new PreviewCollector();
    const wide = (n: number) => ({ n, pad: '€'.repeat(20 * 1024) }); // 3 bytes each
    c.add([wide(0), wide(1), wide(2)]);
    expect(Buffer.byteLength(JSON.stringify(c.items()))).toBeLessThanOrEqual(PREVIEW_MAX_BYTES);
    expect(c.items()).toHaveLength(2);
  });

  it('accepts an item that makes the list exactly 128 KiB and refuses one byte more', () => {
    const fit = new PreviewCollector();
    // [ + {"p":"..."} + ] = 2 + 8 + n bytes of padding
    const pad = 'x'.repeat(PREVIEW_MAX_BYTES - 2 - 8);
    fit.add([{ p: pad }]);
    expect(Buffer.byteLength(JSON.stringify(fit.items()))).toBe(PREVIEW_MAX_BYTES);
    const over = new PreviewCollector();
    over.add([{ p: `${pad}x` }]);
    expect(over.items()).toEqual([]);
  });

  it('stops at an item that cannot be serialised', () => {
    const c = new PreviewCollector();
    const cyc: Record<string, unknown> = {};
    cyc.self = cyc;
    c.add([{ a: 1 }, cyc, { b: 2 }]);
    expect(c.items()).toEqual([{ a: 1 }]);
  });
});

describe('uploadPreview', () => {
  const target = (over: Partial<PreviewTarget> = {}) => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const logs: string[] = [];
    const t: PreviewTarget = {
      apiUrl: 'https://api.example/',
      datasetId: 'ds1',
      token: 'run-token',
      accessHeaders: { 'cf-access-client-id': 'id' },
      items: [{ a: 1 }],
      fetch: (u, init) => {
        calls.push({ url: String(u), init: init ?? {} });
        return Promise.resolve(new Response(null, { status: 200 }));
      },
      log: (m) => logs.push(m),
      ...over,
    };
    return { t, calls, logs };
  };

  it('PUTs {items} to /x/datasets/<id>/preview with the run token and access headers', async () => {
    const { t, calls } = target();
    expect(await uploadPreview(t)).toBe(true);
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe('https://api.example/x/datasets/ds1/preview');
    expect(calls[0].init.method).toBe('PUT');
    expect(calls[0].init.redirect).toBe('error');
    expect(calls[0].init.signal).toBeInstanceOf(AbortSignal);
    expect(calls[0].init.headers).toEqual({
      'cf-access-client-id': 'id',
      authorization: 'Bearer run-token',
      'content-type': 'application/json',
    });
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ items: [{ a: 1 }] });
  });

  it('logs the HTTP status only on a refusal', async () => {
    const { t, logs } = target({
      fetch: () => Promise.resolve(new Response('secret', { status: 413 })),
    });
    expect(await uploadPreview(t)).toBe(false);
    expect(logs).toHaveLength(1);
    expect(logs[0]).toContain('HTTP 413');
    expect(logs.join('')).not.toContain('secret');
  });

  it('never throws and never logs the error text of a failed request', async () => {
    const { t, logs } = target({
      fetch: () =>
        Promise.reject(new Error('connect to https://api.example Bearer run-token failed')),
    });
    expect(await uploadPreview(t)).toBe(false);
    expect(logs.join('')).not.toMatch(/run-token|api\.example|Bearer/);
  });
});
