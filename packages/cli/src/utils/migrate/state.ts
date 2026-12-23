/**
 * Resume state for `crc migrate`: which resources are already copied and how
 * far each dataset got. Keyed by the source and target display URLs (no
 * credentials, query or hash) and never holds a token. Written atomically
 * (temp file + rename) so an interrupt leaves the old or the new file whole.
 */

import fs from 'node:fs/promises';
import path from 'node:path';
import { MigrateApiError } from './client.js';

export const DEFAULT_STATE_FILE = '.crawlee-cloud-migrate.json';

export interface MigrateState {
  version: 1;
  source: string;
  target: string;
  /** `<resource>:<key>` of every resource fully copied. */
  completed: Record<string, true>;
  /** Items already pushed, per dataset name. */
  datasetOffsets: Record<string, number>;
  /** Start key of the page being copied, per key-value store name. */
  storeCursors: Record<string, string>;
}

export function emptyState(source: string, target: string): MigrateState {
  return { version: 1, source, target, completed: {}, datasetOffsets: {}, storeCursors: {} };
}

export function resolveStatePath(statePath: string | undefined): string {
  return path.resolve(statePath ?? path.join(process.cwd(), DEFAULT_STATE_FILE));
}

/** Loads the state for this source/target pair, or an empty one when there is no file. */
export async function loadState(
  file: string,
  source: string,
  target: string
): Promise<MigrateState> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState(source, target);
    throw new MigrateApiError('Cannot read the state file; check --state and its permissions');
  }
  let parsed: Partial<MigrateState>;
  try {
    parsed = JSON.parse(raw) as Partial<MigrateState>;
  } catch {
    throw new MigrateApiError(
      'The state file is not valid JSON; fix or remove it, or pass another --state'
    );
  }
  if (parsed.version !== 1 || parsed.source !== source || parsed.target !== target) {
    throw new MigrateApiError(
      'The state file belongs to a different source/target pair; pass another --state, or remove it to start over'
    );
  }
  return {
    ...emptyState(source, target),
    completed: parsed.completed ?? {},
    datasetOffsets: parsed.datasetOffsets ?? {},
    storeCursors: parsed.storeCursors ?? {},
  };
}

/** Serialises saves so concurrent workers never interleave temp files. */
export class StateStore {
  private chain: Promise<void> = Promise.resolve();
  private counter = 0;

  constructor(
    readonly file: string,
    readonly state: MigrateState
  ) {}

  isDone(key: string): boolean {
    return this.state.completed[key] === true;
  }

  save(): Promise<void> {
    const run = async () => {
      const tmp = `${this.file}.${process.pid}.${(this.counter += 1)}.tmp`;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      await fs.writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      await fs.rename(tmp, this.file);
    };
    const next = this.chain.then(run, run);
    this.chain = next.catch(() => undefined);
    return next;
  }

  async markDone(key: string): Promise<void> {
    this.state.completed[key] = true;
    await this.save();
  }
}
