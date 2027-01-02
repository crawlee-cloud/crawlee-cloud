import { readdirSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { readGolden } from '../src/goldens.js';
import { OBSERVED_SHAPES, shapeMismatches } from '../src/shapes.js';

const GOLDENS = fileURLToPath(new URL('../goldens', import.meta.url));
const SUITE = fileURLToPath(new URL('../suite', import.meta.url));

describe('shapeMismatches', () => {
  it('passes an observation that has every required key', () => {
    expect(
      shapeMismatches('request-queues', 'requests', {
        addFirst: { requestId: 'a', wasAlreadyPresent: false, wasAlreadyHandled: false },
        addDuplicate: { requestId: 'a', wasAlreadyPresent: true, wasAlreadyHandled: null },
        get: { id: 'a', uniqueKey: 'one', url: 'https://example.com', extra: 1 },
        other: 'not checked',
      })
    ).toEqual([]);
  });

  it('names each missing key and each label not observed', () => {
    expect(
      shapeMismatches('request-queues', 'requests', {
        addFirst: { requestId: 'a', wasAlreadyPresent: false },
        get: null,
      })
    ).toEqual([
      'addFirst: no "wasAlreadyHandled" (required of requestRegistration)',
      'addDuplicate: not observed',
      'get: no "id" (required of queueRequest)',
      'get: no "uniqueKey" (required of queueRequest)',
      'get: no "url" (required of queueRequest)',
    ]);
  });

  it('checks nothing for a scenario with no object observations', () => {
    expect(shapeMismatches('datasets', 'download-formats', {})).toEqual([]);
  });

  it('names only scenarios and labels the suite has', () => {
    const sources = readdirSync(SUITE)
      .filter((f) => f.endsWith('.contract.ts'))
      .map((f) => readFileSync(`${SUITE}/${f}`, 'utf8'));
    for (const [key, labels] of Object.entries(OBSERVED_SHAPES)) {
      const [resource, scenario] = key.split('/') as [string, string];
      const source = sources.find((text) => text.includes(`defineContractSuite('${resource}'`));
      expect(source, key).toBeDefined();
      expect(source, key).toContain(`id: '${scenario}'`);
      for (const label of Object.keys(labels)) {
        expect(source, `${key} ${label}`).toContain(`ctx.observe('${label}'`);
      }
    }
  });
});

describe('recorded goldens', () => {
  const recorded = Object.keys(OBSERVED_SHAPES)
    .map((key) => {
      const [resource, scenario] = key.split('/') as [string, string];
      return { key, golden: readGolden(GOLDENS, resource, scenario) };
    })
    .filter((r) => r.golden !== undefined);

  it.skipIf(recorded.length === 0)('have every key apify-client 3 requires', () => {
    for (const { key, golden } of recorded) {
      const [resource, scenario] = key.split('/') as [string, string];
      expect(
        shapeMismatches(resource, scenario, golden.observation as Record<string, unknown>),
        key
      ).toEqual([]);
    }
  });
});
