import { mkdirSync, mkdtempSync, realpathSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { matchGolden } from '../src/match.js';
import { normalize, PLACEHOLDER } from '../src/normalize.js';
import { isEntryPoint } from '../src/record.js';
import type { ScenarioContext } from '../src/harness.js';
import { keySet, settledQueue } from '../suite/helpers.js';

describe('ids the scenario created are replaced inside URLs', () => {
  const storeId = 'AbCdEf1234567890';
  const listing = {
    items: [
      {
        key: 'a1',
        recordPublicUrl: `https://api.apify.com/v2/key-value-stores/${storeId}/records/a1?signature=xyz`,
      },
    ],
  };

  it('keeps the raw id when nothing registers it', () => {
    const out = JSON.stringify(normalize(listing));
    expect(out).toContain(storeId);
  });

  it('replaces a registered id, so goldens from two servers agree', () => {
    const a = normalize(listing, { knownIds: [storeId] });
    const b = normalize(JSON.parse(JSON.stringify(listing).replaceAll(storeId, 'zzOtherId999')), {
      knownIds: ['zzOtherId999'],
    });
    expect(JSON.stringify(a)).not.toContain(storeId);
    expect(matchGolden(a, b).ok).toBe(true);
  });
});

describe('buildNumber', () => {
  it('becomes <string> when it is a string such as "0.0.1"', () => {
    expect(normalize({ buildNumber: '0.0.1' })).toEqual({ buildNumber: PLACEHOLDER.string });
    const golden = normalize({ run: { buildNumber: '0.0.1' } });
    expect(matchGolden(golden, normalize({ run: { buildNumber: '0.0.7' } })).ok).toBe(true);
  });

  it('stays volatile when it is a number', () => {
    expect(normalize({ buildNumber: 3 })).toEqual({ buildNumber: PLACEHOLDER.number });
  });
});

describe('webhook URL replacement', () => {
  const webhookUrl = 'https://example.com/';

  it('replaces the whole URL, with or without a trailing slash, and before a query', () => {
    expect(normalize({ u: 'https://example.com' }, { webhookUrl })).toEqual({
      u: PLACEHOLDER.webhookUrl,
    });
    expect(normalize({ u: 'https://example.com/' }, { webhookUrl })).toEqual({
      u: PLACEHOLDER.webhookUrl,
    });
    expect(normalize({ u: 'https://example.com/?a=1' }, { webhookUrl })).toEqual({
      u: `${PLACEHOLDER.webhookUrl}?a=1`,
    });
    expect(
      normalize(
        { t: '{"url":"https://example.com/hook"}' },
        { webhookUrl: 'https://example.com/hook' }
      )
    ).toEqual({ t: `{"url":"${PLACEHOLDER.webhookUrl}"}` });
  });

  it('leaves longer URLs that merely start with it alone', () => {
    expect(normalize({ u: 'https://example.com/contract/1' }, { webhookUrl })).toEqual({
      u: 'https://example.com/contract/1',
    });
    expect(
      normalize({ u: 'https://example.com/hook-2' }, { webhookUrl: 'https://example.com/hook' })
    ).toEqual({ u: 'https://example.com/hook-2' });
  });
});

describe('keySet', () => {
  it('lets a target return more fields than the golden, but not fewer', () => {
    const golden = normalize({ keys: keySet({ id: 1, username: 'u' }) });
    const more = normalize({ keys: keySet({ id: 1, username: 'u', isPaidUser: true }) });
    const fewer = normalize({ keys: keySet({ id: 1 }) });
    const res = matchGolden(golden, more);
    expect(res.ok).toBe(true);
    expect(res.extras).toEqual(['keys.isPaidUser']);
    expect(matchGolden(golden, fewer).ok).toBe(false);
  });

  it('accepts a missing value', () => {
    expect(keySet(undefined)).toEqual({});
    expect(keySet(null)).toEqual({});
  });
});

describe('recorder entry-point check', () => {
  it('runs when the script is reached through a symlinked directory', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'contract-entry-')));
    mkdirSync(join(root, 'real'));
    const script = join(root, 'real', 'record.ts');
    writeFileSync(script, '');
    symlinkSync(join(root, 'real'), join(root, 'link'));
    const moduleUrl = pathToFileURL(script).href;
    expect(isEntryPoint(moduleUrl, join(root, 'link', 'record.ts'))).toBe(true);
    expect(isEntryPoint(moduleUrl, script)).toBe(true);
  });

  it('does not run when imported by another module', () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'contract-entry-')));
    const script = join(root, 'record.ts');
    const other = join(root, 'other.ts');
    writeFileSync(script, '');
    writeFileSync(other, '');
    expect(isEntryPoint(pathToFileURL(script).href, other)).toBe(false);
    expect(isEntryPoint(pathToFileURL(script).href, undefined)).toBe(false);
  });
});

describe('settledQueue', () => {
  type Q = { totalRequestCount: number; handledRequestCount: number; pendingRequestCount: number };
  const q = (total: number, handled: number, pending: number): Q => ({
    totalRequestCount: total,
    handledRequestCount: handled,
    pendingRequestCount: pending,
  });
  /** A context whose eventually polls without waiting, at most `maxReads` times. */
  function fakeCtx(maxReads = 20): ScenarioContext {
    return {
      eventually: async <T>(fn: () => Promise<T>, done: (v: T) => boolean) => {
        let last = await fn();
        for (let i = 1; i < maxReads && !done(last); i++) last = await fn();
        return last;
      },
    } as unknown as ScenarioContext;
  }
  function reads(...answers: Q[]) {
    let i = 0;
    const get = () => Promise.resolve(answers[Math.min(i++, answers.length - 1)]);
    return { get, count: () => i };
  }
  const drained = (v: Q) => v.handledRequestCount >= 1 && v.pendingRequestCount === 0;

  it('waits past stale counters until they are ready and stable', async () => {
    const r = reads(q(0, 0, 0), q(1, 0, 1), q(1, 1, 0));
    expect(await settledQueue(fakeCtx(), r.get, drained)).toEqual(q(1, 1, 0));
    // Three agreeing reads of the final state: the third answer repeated twice more.
    expect(r.count()).toBe(5);
  });

  it('does not accept a ready value on the first read alone', async () => {
    const r = reads(q(1, 1, 0));
    await settledQueue(fakeCtx(), r.get, drained);
    expect(r.count()).toBe(3);
  });

  it('fails when the counters never become ready', async () => {
    const r = reads(q(0, 0, 0));
    await expect(settledQueue(fakeCtx(), r.get, drained)).rejects.toThrow(/did not settle/);
  });

  it('fails when ready values keep changing', async () => {
    let n = 1;
    const get = () => Promise.resolve(q(n, n++, 0));
    await expect(settledQueue(fakeCtx(), get, drained)).rejects.toThrow(/did not settle/);
  });
});
