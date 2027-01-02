import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  checkKnownFailures,
  KNOWN_FAILURES_FILE,
  parseKnownFailures,
  scenarioResults,
  type VitestJsonReport,
} from '../src/known-failures.js';

type T = [resource: string, scenario: string, test: string, status: string];

function report(tests: T[], fileMessage = ''): VitestJsonReport {
  return {
    testResults: [
      {
        name: '/suite/x.contract.ts',
        status: 'failed',
        message: fileMessage,
        assertionResults: tests.map(([r, s, title, status]) => ({
          ancestorTitles: [r, `${s}: does things: more`],
          title,
          status,
        })),
      },
    ],
  };
}

const SEM = 'runs and holds its semantics';
const GOLD = 'matches the golden';

describe('parseKnownFailures', () => {
  it('parses the committed list', () => {
    const list = parseKnownFailures(readFileSync(KNOWN_FAILURES_FILE, 'utf8'));
    expect(list.length).toBeGreaterThan(0);
    for (const e of list) expect(e.reason.trim()).not.toBe('');
  });

  it('refuses a non-array, a bad id, an empty reason and a duplicate', () => {
    expect(() => parseKnownFailures('{}')).toThrow(/array/);
    expect(() => parseKnownFailures('[{"id":"crud","reason":"x"}]')).toThrow(/resource/);
    expect(() => parseKnownFailures('[{"id":"a/b","reason":" "}]')).toThrow(/reason/);
    expect(() =>
      parseKnownFailures('[{"id":"a/b","reason":"x"},{"id":"a/b","reason":"y"}]')
    ).toThrow(/duplicate/);
  });
});

describe('scenarioResults', () => {
  it('keys scenarios by resource and id; any failed test fails the scenario', () => {
    const { scenarios, fileErrors } = scenarioResults(
      report([
        ['datasets', 'crud', SEM, 'passed'],
        ['datasets', 'crud', GOLD, 'failed'],
        ['datasets', 'clean', SEM, 'failed'],
        ['datasets', 'clean', GOLD, 'skipped'],
        ['runs', 'sdk-run', SEM, 'skipped'],
        ['runs', 'sdk-run', GOLD, 'skipped'],
        ['kv', 'records', SEM, 'passed'],
        ['kv', 'records', GOLD, 'skipped'],
      ])
    );
    expect(Object.fromEntries(scenarios)).toEqual({
      'datasets/crud': 'failed',
      'datasets/clean': 'failed',
      'runs/sdk-run': 'skipped',
      'kv/records': 'passed',
    });
    expect(fileErrors).toEqual([]);
  });

  it('reports a suite file that failed outside its tests', () => {
    const r = scenarioResults(report([], 'Error: Cannot find module\n  at x'));
    expect(r.fileErrors).toEqual(['/suite/x.contract.ts: Error: Cannot find module']);
  });
});

describe('checkKnownFailures', () => {
  const known = [
    { id: 'datasets/clean', reason: 'r' },
    { id: 'datasets/crud', reason: 'r' },
  ];

  it('passes when exactly the listed scenarios fail', () => {
    const r = checkKnownFailures(
      scenarioResults(
        report([
          ['datasets', 'clean', SEM, 'failed'],
          ['datasets', 'crud', SEM, 'failed'],
          ['kv', 'records', SEM, 'passed'],
          ['runs', 'sdk-run', SEM, 'skipped'],
        ])
      ),
      known,
      true
    );
    expect(r).toEqual({ ok: true, unexpected: [], fixed: [], stale: [], problems: [] });
  });

  it('fails on a failure that is not listed', () => {
    const r = checkKnownFailures(
      scenarioResults(
        report([
          ['datasets', 'clean', SEM, 'failed'],
          ['datasets', 'crud', SEM, 'failed'],
          ['kv', 'records', SEM, 'failed'],
        ])
      ),
      known,
      true
    );
    expect(r.ok).toBe(false);
    expect(r.unexpected).toEqual(['kv/records']);
  });

  it('fails on a listed scenario that now passes, so the list only shrinks', () => {
    const r = checkKnownFailures(
      scenarioResults(
        report([
          ['datasets', 'clean', SEM, 'failed'],
          ['datasets', 'crud', SEM, 'passed'],
        ])
      ),
      known,
      true
    );
    expect(r.ok).toBe(false);
    expect(r.fixed).toEqual(['datasets/crud']);
    expect(r.problems).toEqual(['datasets/crud now passes: remove it from known-failures.json']);
  });

  it('fails on a listed scenario that was skipped or no longer exists', () => {
    const r = checkKnownFailures(
      scenarioResults(
        report([
          ['datasets', 'clean', SEM, 'skipped'],
          ['kv', 'records', SEM, 'passed'],
        ])
      ),
      known,
      false
    );
    expect(r.ok).toBe(false);
    expect(r.stale).toEqual(['datasets/clean', 'datasets/crud']);
    expect(r.problems).toContain(
      'datasets/clean is in known-failures.json but was skipped: remove it'
    );
    expect(r.problems).toContain(
      'datasets/crud is in known-failures.json but is not in the suite: remove it'
    );
  });

  it('fails when no scenario ran, without listing every entry as stale', () => {
    const r = checkKnownFailures(scenarioResults(report([])), known, false);
    expect(r.ok).toBe(false);
    expect(r.problems).toEqual(['no scenario ran: is CONTRACT_BASE_URL set? (see README.md)']);
  });

  it('fails on a suite file error and on a vitest failure no test explains', () => {
    const passing = report([['kv', 'records', SEM, 'passed']]);
    expect(checkKnownFailures(scenarioResults(passing), [], false).ok).toBe(true);
    const unhandled = checkKnownFailures(scenarioResults(passing), [], true);
    expect(unhandled.ok).toBe(false);
    expect(unhandled.problems[0]).toMatch(/without a failing test/);
    const fileError = checkKnownFailures(
      scenarioResults(report([['kv', 'records', SEM, 'passed']], 'SyntaxError: x')),
      [],
      true
    );
    expect(fileError.problems).toEqual(['suite file error: /suite/x.contract.ts: SyntaxError: x']);
  });
});
