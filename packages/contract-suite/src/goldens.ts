/**
 * Golden files: goldens/<resource>/<scenario>.json, written by the recorder
 * from real Apify and read by the suite.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { assertNoSecrets } from './normalize.js';

export interface GoldenFile {
  /** Format version of this file. */
  format: 1;
  resource: string;
  scenario: string;
  /** Day the golden was recorded (no time: keeps refresh diffs small). */
  recordedOn: string;
  /** apify-client version used to record. */
  clientVersion: string;
  observation: unknown;
}

const SAFE_SEGMENT = /^[a-z0-9][a-z0-9-]*$/;

export function goldenPath(dir: string, resource: string, scenario: string): string {
  if (!SAFE_SEGMENT.test(resource) || !SAFE_SEGMENT.test(scenario)) {
    throw new Error(`Invalid golden name: ${resource}/${scenario}`);
  }
  return join(dir, resource, `${scenario}.json`);
}

export function readGolden(
  dir: string,
  resource: string,
  scenario: string
): GoldenFile | undefined {
  const path = goldenPath(dir, resource, scenario);
  if (!existsSync(path)) return undefined;
  const parsed = JSON.parse(readFileSync(path, 'utf8')) as GoldenFile;
  if (parsed.format !== 1)
    throw new Error(`${path}: unsupported golden format ${String(parsed.format)}`);
  return parsed;
}

export function serializeGolden(golden: GoldenFile): string {
  return `${JSON.stringify(golden, null, 2)}\n`;
}

/**
 * Write a golden after checking that it holds no secret. `secrets` are the
 * raw token and account values; a leak throws before anything is written.
 */
export function writeGolden(dir: string, golden: GoldenFile, secrets: string[]): string {
  const text = serializeGolden(golden);
  assertNoSecrets(text, secrets);
  const path = goldenPath(dir, golden.resource, golden.scenario);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  return path;
}
