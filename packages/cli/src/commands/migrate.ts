/**
 * `crawlee-cloud migrate` command.
 *
 * Plans a migration of resources from one Apify-compatible API (the source:
 * the active or `--profile` profile) to another (`--to`) and, with `--yes`,
 * copies them. `--dry-run` reads and prints the plan and writes nothing.
 *
 * Exit codes: 0 done (or plan printed), 1 an API was unreachable, rejected the
 * token, or some resource failed, 2 copying needs `--yes`.
 * Tokens never appear in any output or in the state file.
 */

import { Command } from 'commander';
import { table } from 'table';
import { findProfileByApiUrl, getConfig, getProfileConfig } from '../utils/config.js';
import {
  ApifyApiClient,
  MigrateApiError,
  assertSafeBaseUrl,
  scrub,
} from '../utils/migrate/client.js';
import { plan, type MigrationPlan } from '../utils/migrate/plan.js';
import { copy, type CopyResult } from '../utils/migrate/copy.js';
import {
  StateStore,
  acquireLock,
  loadState,
  resolveStatePath,
  type StateLock,
} from '../utils/migrate/state.js';

export interface MigrateOptions {
  dryRun?: boolean;
  yes?: boolean;
  state?: string;
  json?: boolean;
  profile?: string;
  to?: string;
  toToken?: string;
}

export interface MigrateIo {
  out: (line: string) => void;
  err: (line: string) => void;
  /** Reads all of stdin; used by `--to-token -`. */
  readStdin?: () => Promise<string>;
  /** Whether stdin is an interactive terminal; defaults to process.stdin.isTTY. */
  stdinIsTTY?: boolean;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) chunks.push(Buffer.from(chunk as Uint8Array));
  return Buffer.concat(chunks).toString('utf8');
}

const defaultIo: MigrateIo = {
  out: (l) => console.log(l),
  err: (l) => console.error(l),
};

/** Where the target token came from; never the token itself. */
export type TokenSource = 'profile' | '--to-token' | 'env';

/** An explicit token (flag, then env) always wins over a saved profile for the same URL. */
export async function resolveTargetToken(
  to: string,
  toToken: string | undefined
): Promise<{ token: string; from: TokenSource } | undefined> {
  if (toToken) return { token: toToken, from: '--to-token' };
  const env = process.env.CRAWLEE_CLOUD_TO_TOKEN;
  if (env) return { token: env, from: 'env' };
  const profile = await findProfileByApiUrl(to);
  if (profile?.token) return { token: profile.token, from: 'profile' };
  return undefined;
}

function sameUrl(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      const x = new URL(u.trim());
      return `${x.origin}${x.pathname.replace(/\/+$/, '')}`;
    } catch {
      return u.trim().replace(/\/+$/, '');
    }
  };
  return norm(a) === norm(b);
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i += 1;
  }
  return `${v.toFixed(1)} ${units[i]}`;
}

export function formatPlanJson(
  p: MigrationPlan,
  extra: { dryRun: boolean; results?: CopyResult[] } = { dryRun: true }
): string {
  return JSON.stringify(
    {
      dryRun: extra.dryRun,
      ...(extra.results ? { results: extra.results } : {}),
      source: { ...p.source, userId: undefined },
      target: { ...p.target, userId: undefined },
      estimatedBytes: p.estimatedBytes,
      bytesIncomplete: p.bytesIncomplete,
      resources: p.rows.map((r) => ({
        resource: r.resource,
        status: r.status,
        count: r.count,
        conflicts: r.conflicts,
        estimatedBytes: r.estimatedBytes,
        note: r.note,
      })),
    },
    null,
    2
  );
}

export function formatPlanTable(p: MigrationPlan, dryRun = true): string {
  const endpoint = (e: MigrationPlan['source']) => `${e.url}${e.version ? ` (v${e.version})` : ''}`;
  const header = [`Source: ${endpoint(p.source)}`, `Target: ${endpoint(p.target)}`, ''].join('\n');
  const rows = p.rows.map((r) => {
    const parts: string[] = [];
    if (r.conflicts.length > 0) {
      const shown = r.conflicts.slice(0, 5).join(', ');
      const more = r.conflicts.length > 5 ? `, +${r.conflicts.length - 5} more` : '';
      parts.push(`${r.conflicts.length} already on target: ${shown}${more}`);
    }
    if (r.estimatedBytes !== undefined && r.status === 'planned') {
      parts.push(`~${formatBytes(r.estimatedBytes)}`);
    }
    if (r.note) parts.push(r.note);
    return [r.label, r.status === 'planned' ? String(r.count) : '-', parts.join('; ')];
  });
  const body = table([['Resource', 'Count', 'Conflicts / notes'], ...rows], {
    columns: { 2: { width: 70, wrapWord: true } },
  });
  const total = `Estimated data: ${p.bytesIncomplete ? 'at least ' : ''}${formatBytes(p.estimatedBytes)}`;
  return `${header}${body}${total}${dryRun ? '\nDry run: nothing was written.' : ''}`;
}

/** Runs the command and returns the exit code; never calls process.exit. */
export async function runMigrate(
  options: MigrateOptions,
  io: MigrateIo = defaultIo
): Promise<number> {
  if (!options.to) {
    io.err('Missing --to <url>: the API base URL of the target.');
    return 1;
  }
  const to = options.to;
  const copying = !options.dryRun;
  const secrets: string[] = [];
  const safe = (text: string) => secrets.reduce((t, s) => scrub(t, s), text);
  let lock: StateLock | undefined;
  let onInt: (() => void) | undefined;
  let onTerm: (() => void) | undefined;
  try {
    assertSafeBaseUrl(to);
    let sourceCfg;
    if (options.profile) {
      sourceCfg = await getProfileConfig(options.profile);
      if (!sourceCfg) {
        io.err(`Profile "${options.profile}" not found. Run \`crc profile list\` to see profiles.`);
        return 1;
      }
    } else {
      sourceCfg = await getConfig();
    }
    if (!sourceCfg.token) {
      io.err('The source profile has no token. Run `crc login` first.');
      return 1;
    }
    assertSafeBaseUrl(sourceCfg.apiBaseUrl);
    secrets.push(sourceCfg.token);

    let toToken = options.toToken;
    if (toToken === '-') {
      const interactive = io.stdinIsTTY ?? (io.readStdin ? false : Boolean(process.stdin.isTTY));
      if (interactive) {
        io.err(
          '--to-token -: stdin is a terminal with nothing piped in; pipe the target token in.'
        );
        return 2;
      }
      toToken = (await (io.readStdin ?? readAllStdin)()).trim();
      if (!toToken) {
        io.err('--to-token -: stdin was empty; pipe the target token in.');
        return 1;
      }
    } else if (toToken) {
      io.err(
        'Warning: --to-token puts the token in your shell history and process list. ' +
          'Prefer CRAWLEE_CLOUD_TO_TOKEN, a saved profile, or `--to-token -` (read from stdin).'
      );
    }
    const target = await resolveTargetToken(to, toToken);
    if (!target) {
      io.err(
        'No token for the target. Save a profile for it with `crc login --profile <name>`, ' +
          'or pass --to-token, or set CRAWLEE_CLOUD_TO_TOKEN.'
      );
      return 1;
    }
    secrets.push(target.token);
    if (target.token === sourceCfg.token && sameUrl(to, sourceCfg.apiBaseUrl)) {
      io.err('The target is the same API and token as the source; nothing to migrate.');
      return 2;
    }

    const sourceClient = new ApifyApiClient({
      baseUrl: sourceCfg.apiBaseUrl,
      token: sourceCfg.token,
    });
    const targetClient = new ApifyApiClient({ baseUrl: to, token: target.token });
    const result = await plan(sourceClient, targetClient);

    if (!copying) {
      io.out(options.json ? formatPlanJson(result) : formatPlanTable(result));
      return 0;
    }

    if (!options.yes) {
      io.out(
        options.json ? formatPlanJson(result, { dryRun: false }) : formatPlanTable(result, false)
      );
      io.err('Nothing was written: re-run with --yes to copy.');
      return 2;
    }
    // With --json stdout carries one document: the plan and results at the end.
    if (!options.json) io.out(formatPlanTable(result, false));

    const stateFile = resolveStatePath(options.state);
    lock = await acquireLock(stateFile, (line) => io.err(line));
    const held = lock;
    onInt = () => {
      held.release();
      process.exit(130);
    };
    onTerm = () => {
      held.release();
      process.exit(143);
    };
    process.once('SIGINT', onInt);
    process.once('SIGTERM', onTerm);
    const state = await loadState(stateFile, {
      source: result.source.url,
      target: result.target.url,
      sourceUser: result.source.userId,
      targetUser: result.target.userId,
    });
    const store = new StateStore(stateFile, state);
    // Progress goes to stderr with --json so stdout stays one JSON document.
    const progress = (line: string) => (options.json ? io.err(safe(line)) : io.out(safe(line)));
    progress(`Copying; progress is saved in ${stateFile}`);
    if (Object.keys(state.completed).length + Object.keys(state.created).length > 0) {
      progress(
        'Resuming: progress recorded in the state file is trusted, not re-checked against the ' +
          'source; remove the file to start over.'
      );
    }
    let results: CopyResult[];
    try {
      results = await copy(result, sourceClient, targetClient, store, { log: progress });
    } catch (err) {
      io.err(safe(err instanceof Error ? err.message : String(err)));
      io.err(`Stopped. Progress is kept in ${stateFile}; re-run the same command to resume.`);
      return 1;
    }
    const count = (s: CopyResult['status']) => results.filter((r) => r.status === s).length;
    const failed = results.filter((r) => r.status === 'failed' || r.status === 'partial');
    const summary =
      `Done: ${count('created')} created, ${count('already-copied')} already copied, ` +
      `${count('skipped')} skipped, ${count('failed')} failed` +
      (count('partial') > 0 ? `, ${count('partial')} partial.` : '.');
    if (options.json) {
      io.out(safe(formatPlanJson(result, { dryRun: false, results }).replace(/\n$/, '')));
    }
    progress(summary);
    if (failed.length > 0) {
      for (const f of failed) io.err(safe(`Failed: ${f.resource} ${f.key}: ${f.note ?? ''}`));
      io.err(`Progress is kept in ${stateFile}; fix the cause and re-run to retry the rest.`);
      return 1;
    }
    return 0;
  } catch (err) {
    const message =
      err instanceof MigrateApiError
        ? err.message
        : `Migration failed: ${err instanceof Error ? err.message : String(err)}`;
    io.err(safe(message));
    return 1;
  } finally {
    if (onInt) process.removeListener('SIGINT', onInt);
    if (onTerm) process.removeListener('SIGTERM', onTerm);
    lock?.release();
  }
}

export const migrateCommand = new Command('migrate')
  .description(
    'Copy Actors, schedules, webhooks and storages to another API (or plan with --dry-run)'
  )
  .option('--to <url>', 'API base URL of the target')
  .option('--profile <name>', 'Source profile (default: the active profile)')
  .option(
    '--to-token <token>',
    'Target token, or - to read it from stdin (else CRAWLEE_CLOUD_TO_TOKEN, else a saved profile for --to); prefer the env var or a profile'
  )
  .option('--dry-run', 'Read both APIs and print the plan; write nothing')
  .option('--yes', 'Copy for real (without it the plan is printed and nothing is written)')
  .option(
    '--state <path>',
    'Resume state file (default: .crawlee-cloud-migrate.json in the current directory)'
  )
  .option('-j, --json', 'Output the plan (and results) as JSON')
  .addHelpText(
    'after',
    '\nCopies in order: Actors, versions, tasks, schedules (created disabled), webhooks, named datasets, named key-value stores. ' +
      'Existing names on the target are skipped, never overwritten. Builds are not copied. ' +
      'Not moved: request queues, run history, unnamed storages, keys, users.'
  )
  .action(async (options: MigrateOptions) => {
    const code = await runMigrate(options);
    if (code !== 0) process.exit(code);
  });
