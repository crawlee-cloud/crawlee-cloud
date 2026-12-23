/**
 * `crawlee-cloud migrate` command.
 *
 * Plans a migration of resources from one Apify-compatible API (the source:
 * the active or `--profile` profile) to another (`--to`). This version only
 * supports `--dry-run`, which reads and prints the plan and writes nothing.
 *
 * Exit codes: 0 plan printed, 1 an API was unreachable or rejected the token
 * (or other failure), 2 copying was requested but is not available yet.
 * Tokens never appear in any output.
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

export interface MigrateOptions {
  dryRun?: boolean;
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

export function formatPlanJson(p: MigrationPlan): string {
  return JSON.stringify(
    {
      dryRun: true,
      source: p.source,
      target: p.target,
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

export function formatPlanTable(p: MigrationPlan): string {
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
  return `${header}${body}${total}\nDry run: nothing was written.`;
}

/** Runs the command and returns the exit code; never calls process.exit. */
export async function runMigrate(
  options: MigrateOptions,
  io: MigrateIo = defaultIo
): Promise<number> {
  if (!options.dryRun) {
    io.err('Copying is not available yet; use --dry-run to see what would be migrated.');
    return 2;
  }

  if (!options.to) {
    io.err('Missing --to <url>: the API base URL of the target.');
    return 1;
  }
  const to = options.to;
  const secrets: string[] = [];
  const safe = (text: string) => secrets.reduce((t, s) => scrub(t, s), text);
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

    const result = await plan(
      new ApifyApiClient({ baseUrl: sourceCfg.apiBaseUrl, token: sourceCfg.token }),
      new ApifyApiClient({ baseUrl: to, token: target.token })
    );
    io.out(options.json ? formatPlanJson(result) : formatPlanTable(result));
    return 0;
  } catch (err) {
    const message =
      err instanceof MigrateApiError
        ? err.message
        : `Migration plan failed: ${err instanceof Error ? err.message : String(err)}`;
    io.err(safe(message));
    return 1;
  }
}

export const migrateCommand = new Command('migrate')
  .description('Plan a migration of Actors, schedules, webhooks and storages to another API')
  .option('--to <url>', 'API base URL of the target')
  .option('--profile <name>', 'Source profile (default: the active profile)')
  .option(
    '--to-token <token>',
    'Target token, or - to read it from stdin (else CRAWLEE_CLOUD_TO_TOKEN, else a saved profile for --to); prefer the env var or a profile'
  )
  .option('--dry-run', 'Read both APIs and print the plan; write nothing')
  .option('-j, --json', 'Output the plan as JSON')
  .addHelpText(
    'after',
    '\nCopying is not available yet: pass --dry-run. Not moved: request queues, run history, unnamed storages, keys, users.'
  )
  .action(async (options: MigrateOptions) => {
    const code = await runMigrate(options);
    if (code !== 0) process.exit(code);
  });
