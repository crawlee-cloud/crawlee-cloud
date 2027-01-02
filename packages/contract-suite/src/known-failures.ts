/**
 * CI ratchet for the contract suite: runs it and compares the failing
 * scenarios with `known-failures.json`.
 *
 *   npm run contract:ci --workspace=@crawlee-cloud/contract-suite
 *
 * It fails (exit 1) when
 *
 * - a scenario fails that is not in the list (a regression, or a new
 *   scenario the target does not pass: fix it, or list it with a reason),
 * - a listed scenario did not fail: it passed, was skipped, or no longer
 *   exists (remove it from the list, so the list only shrinks),
 * - a suite file could not run, or vitest failed without any failing test
 *   (an unhandled error),
 * - no scenario ran at all (no target: CONTRACT_BASE_URL is not set).
 *
 * A scenario is `<resource>/<scenario id>` (the first `describe` of its file
 * and its id); it fails when any of its tests fails. Extra arguments are
 * passed to vitest. The comparison is pure and unit tested; main() only
 * spawns vitest with a JSON reporter and reads its report.
 */
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isEntryPoint } from './record.js';

export const KNOWN_FAILURES_FILE = fileURLToPath(
  new URL('../known-failures.json', import.meta.url)
);

export interface KnownFailure {
  /** `<resource>/<scenario id>`, e.g. `datasets/crud`. */
  id: string;
  /** Why the target fails it (one line), so the entry can be checked off. */
  reason: string;
}

export type ScenarioStatus = 'passed' | 'failed' | 'skipped';

/** The parts of vitest's JSON reporter output this check reads. */
export interface VitestJsonReport {
  success?: boolean;
  testResults: {
    name: string;
    status?: string;
    message?: string;
    assertionResults: { ancestorTitles: string[]; title: string; status: string }[];
  }[];
}

export interface SuiteResults {
  scenarios: Map<string, ScenarioStatus>;
  /** Suite files that failed outside any test (import or collection errors). */
  fileErrors: string[];
}

export interface RatchetResult {
  ok: boolean;
  /** Failed and not listed. */
  unexpected: string[];
  /** Listed and passed: remove them from the list. */
  fixed: string[];
  /** Listed but skipped or not in the suite at all: remove them from the list. */
  stale: string[];
  /** Everything that makes the check fail, one line each. */
  problems: string[];
}

const ID_PATTERN = /^[a-z0-9][a-z0-9-]*\/[a-z0-9][a-z0-9-]*$/;

/** Parse and validate `known-failures.json` (an array of `{ id, reason }`). */
export function parseKnownFailures(text: string): KnownFailure[] {
  const data: unknown = JSON.parse(text);
  if (!Array.isArray(data)) throw new Error('known-failures.json must be a JSON array');
  const seen = new Set<string>();
  return data.map((entry: unknown, i) => {
    const e = entry as Partial<KnownFailure> | null;
    if (typeof e?.id !== 'string' || !ID_PATTERN.test(e.id)) {
      throw new Error(`known-failures.json[${i}]: id must be "<resource>/<scenario id>"`);
    }
    if (typeof e.reason !== 'string' || !e.reason.trim()) {
      throw new Error(`known-failures.json[${i}] (${e.id}): reason must be a non-empty string`);
    }
    if (seen.has(e.id)) throw new Error(`known-failures.json: duplicate id ${e.id}`);
    seen.add(e.id);
    return { id: e.id, reason: e.reason };
  });
}

/**
 * Per-scenario status from a vitest JSON report. The harness nests each test
 * as `<resource> > <scenario id>: <title> > <test>`.
 */
export function scenarioResults(report: VitestJsonReport): SuiteResults {
  const scenarios = new Map<string, ScenarioStatus>();
  const fileErrors: string[] = [];
  for (const file of report.testResults) {
    if (file.message?.trim())
      fileErrors.push(`${file.name}: ${file.message.trim().split('\n')[0]}`);
    for (const t of file.assertionResults) {
      const [resource, scenario] = t.ancestorTitles;
      if (!resource || !scenario) continue;
      const colon = scenario.indexOf(': ');
      const id = `${resource}/${colon === -1 ? scenario : scenario.slice(0, colon)}`;
      const status: ScenarioStatus =
        t.status === 'failed' ? 'failed' : t.status === 'passed' ? 'passed' : 'skipped';
      const prev = scenarios.get(id);
      if (prev === 'failed' || (prev === 'passed' && status === 'skipped')) continue;
      scenarios.set(id, status);
    }
  }
  return { scenarios, fileErrors };
}

/**
 * Compare the suite's results with the known failures. `vitestFailed` is
 * vitest's own verdict (non-zero exit), used to catch errors that no test
 * reports.
 */
export function checkKnownFailures(
  results: SuiteResults,
  known: KnownFailure[],
  vitestFailed: boolean
): RatchetResult {
  const listed = new Set(known.map((k) => k.id));
  const unexpected: string[] = [];
  const fixed: string[] = [];
  const stale: string[] = [];
  let failed = 0;
  let ran = 0;
  for (const [id, status] of results.scenarios) {
    if (status !== 'skipped') ran++;
    if (status === 'failed') {
      failed++;
      if (!listed.has(id)) unexpected.push(id);
    }
  }
  for (const { id } of known) {
    const status = results.scenarios.get(id);
    if (status === 'passed') fixed.push(id);
    else if (status !== 'failed') stale.push(id);
  }

  const problems: string[] = [];
  for (const e of results.fileErrors) problems.push(`suite file error: ${e}`);
  if (ran === 0) {
    // Nothing to compare: every listed entry would read as stale.
    problems.push('no scenario ran: is CONTRACT_BASE_URL set? (see README.md)');
    return { ok: false, unexpected, fixed, stale, problems };
  }
  for (const id of unexpected) {
    problems.push(`${id} failed and is not in known-failures.json (a regression?)`);
  }
  for (const id of fixed) {
    problems.push(`${id} now passes: remove it from known-failures.json`);
  }
  for (const id of stale) {
    const why = results.scenarios.has(id) ? 'was skipped' : 'is not in the suite';
    problems.push(`${id} is in known-failures.json but ${why}: remove it`);
  }
  if (vitestFailed && failed === 0 && results.fileErrors.length === 0) {
    problems.push('vitest failed without a failing test (an unhandled error? see its output)');
  }
  return { ok: problems.length === 0, unexpected, fixed, stale, problems };
}

function main(): void {
  const known = parseKnownFailures(readFileSync(KNOWN_FAILURES_FILE, 'utf8'));
  const dir = mkdtempSync(join(tmpdir(), 'contract-ci-'));
  const reportFile = join(dir, 'report.json');
  let report: VitestJsonReport;
  let status: number | null;
  try {
    const cwd = fileURLToPath(new URL('..', import.meta.url));
    const res = spawnSync(
      'npx',
      [
        'vitest',
        'run',
        '--config',
        'vitest.contract.config.ts',
        '--reporter=verbose',
        '--reporter=json',
        `--outputFile.json=${reportFile}`,
        ...process.argv.slice(2),
      ],
      { cwd, stdio: 'inherit' }
    );
    status = res.status;
    try {
      report = JSON.parse(readFileSync(reportFile, 'utf8')) as VitestJsonReport;
    } catch {
      console.error(`The contract suite wrote no report (vitest exit ${String(status)}).`);
      process.exit(1);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const results = scenarioResults(report);
  const verdict = checkKnownFailures(results, known, status !== 0);
  const failing = [...results.scenarios.values()].filter((s) => s === 'failed').length;
  console.log(
    `\nContract ratchet: ${results.scenarios.size} scenarios, ${failing} failing, ` +
      `${known.length} known failures.`
  );
  if (verdict.ok) {
    console.log('Every failure is a known one, and every known one still fails.');
    return;
  }
  for (const p of verdict.problems) console.error(`  - ${p}`);
  console.error(`\nSee ${KNOWN_FAILURES_FILE} and the contract suite's README.`);
  process.exit(1);
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main();
}
