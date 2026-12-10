/**
 * Recorder: runs the contract suite against real Apify and writes the
 * normalised observations as golden files.
 *
 *   APIFY_TOKEN=... npm run record --workspace=@crawlee-cloud/contract-suite
 *   APIFY_TOKEN=... npm run record --workspace=@crawlee-cloud/contract-suite -- datasets
 *
 * Extra arguments are passed to vitest (e.g. a file filter). The token is read
 * from the environment only, handed to the suite process through its
 * environment, and never printed. The recorder refuses to run without it and
 * refuses to run in CI unless CONTRACT_RECORD_IN_CI=1.
 */
import { spawnSync } from 'node:child_process';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { APIFY_ORIGIN, DEFAULT_GOLDENS_DIR } from './config.js';

export const APIFY_BASE_URL = APIFY_ORIGIN;

export interface RecordPlan {
  env: Record<string, string>;
  args: string[];
}

export class RecorderRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'RecorderRefusal';
  }
}

/**
 * Decide how to run the recorder, or refuse. Pure, so the guards are unit
 * tested without spawning anything.
 */
export function planRecording(env: NodeJS.ProcessEnv, argv: string[]): RecordPlan {
  const token = env.APIFY_TOKEN?.trim();
  if (!token) {
    throw new RecorderRefusal(
      'APIFY_TOKEN is not set. The recorder needs an Apify API token in the environment ' +
        '(it is never read from files and never printed).'
    );
  }
  const inCi = Boolean(env.CI) && env.CI !== 'false' && env.CI !== '0';
  if (inCi && env.CONTRACT_RECORD_IN_CI !== '1') {
    throw new RecorderRefusal(
      'Refusing to record in CI. Recording spends Apify credits and writes goldens; ' +
        'set CONTRACT_RECORD_IN_CI=1 in a dedicated, scheduled job to allow it.'
    );
  }
  // CONTRACT_RECORD_BASE_URL exists to exercise the recorder itself against a
  // local server (with CONTRACT_GOLDENS_DIR pointing to a scratch directory);
  // real goldens always come from Apify.
  const baseUrl = env.CONTRACT_RECORD_BASE_URL?.trim() || APIFY_BASE_URL;
  const capabilities = env.CONTRACT_CAPABILITIES ?? 'actors,webhook-delivery';
  const childEnv: Record<string, string> = {
    CONTRACT_BASE_URL: baseUrl,
    CONTRACT_TOKEN: token,
    CONTRACT_RECORD: '1',
    CONTRACT_CAPABILITIES: capabilities,
    CONTRACT_GOLDENS_DIR: env.CONTRACT_GOLDENS_DIR || DEFAULT_GOLDENS_DIR,
  };
  if (env.CONTRACT_WEBHOOK_URL) childEnv.CONTRACT_WEBHOOK_URL = env.CONTRACT_WEBHOOK_URL;
  if (env.CONTRACT_EXTRA_HEADERS) childEnv.CONTRACT_EXTRA_HEADERS = env.CONTRACT_EXTRA_HEADERS;
  return {
    env: childEnv,
    args: ['vitest', 'run', '--config', 'vitest.contract.config.ts', ...argv],
  };
}

function main(): void {
  let plan: RecordPlan;
  try {
    plan = planRecording(process.env, process.argv.slice(2));
  } catch (e) {
    if (e instanceof RecorderRefusal) {
      console.error(e.message);
      process.exit(2);
    }
    throw e;
  }
  console.log(
    `Recording goldens from ${plan.env.CONTRACT_BASE_URL} into ${plan.env.CONTRACT_GOLDENS_DIR} ` +
      `(capabilities: ${plan.env.CONTRACT_CAPABILITIES || 'none'})`
  );
  const cwd = fileURLToPath(new URL('..', import.meta.url));
  // The parent's APIFY_TOKEN is not forwarded under its own name: the child
  // only sees CONTRACT_TOKEN.
  const { APIFY_TOKEN: _omit, ...parentEnv } = process.env;
  const res = spawnSync('npx', plan.args, {
    cwd,
    stdio: 'inherit',
    env: { ...parentEnv, ...plan.env },
  });
  process.exit(res.status ?? 1);
}

/**
 * True when this module is the entry point. Node resolves symlinks in the
 * main module's URL but leaves argv[1] as typed, so compare real paths: a
 * script reached through a symlinked directory must still run.
 */
export function isEntryPoint(moduleUrl: string, argv1: string | undefined): boolean {
  if (!argv1) return false;
  const real = (p: string) => {
    try {
      return realpathSync(p);
    } catch {
      return p;
    }
  };
  return real(fileURLToPath(moduleUrl)) === real(argv1);
}

if (isEntryPoint(import.meta.url, process.argv[1])) {
  main();
}
