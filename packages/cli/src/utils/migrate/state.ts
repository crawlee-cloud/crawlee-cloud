/**
 * Resume state for `crc migrate`: which resources are already copied, which
 * target resources this migration created (by id), and how far each dataset
 * got. Keyed by the source and target display URLs plus the account ids the
 * APIs report for the tokens (never the tokens, nor anything derived from
 * them). Written atomically (temp file + rename) so an interrupt leaves the
 * old or the new file whole.
 *
 * Every map is a null-prototype object and is read with `Object.hasOwn`, so a
 * resource called `constructor` or `__proto__` is just another key.
 */

import fs from 'node:fs/promises';
import { readFileSync, rmSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { MigrateApiError } from './client.js';

export const DEFAULT_STATE_FILE = '.crawlee-cloud-migrate.json';

export type StateMap<T> = Record<string, T>;

export interface MigrateState {
  version: 1;
  source: string;
  target: string;
  /** Account ids the source and target report for the tokens in use. */
  sourceUser: string | null;
  targetUser: string | null;
  /** `<resource>:<key>` of every resource fully copied. */
  completed: StateMap<true>;
  /** Target id of each resource this migration created, `<resource>:<name>`. */
  created: StateMap<string>;
  /** Items already pushed, per dataset name. */
  datasetOffsets: StateMap<number>;
  /**
   * The dataset page being sent: source `offset`, the target item index `base` it was
   * reserved at (the target's itemCount before the POST) and `skip`, how many leading
   * items of the page are already delivered. Set before the POST, cleared after.
   */
  datasetInflight: StateMap<DatasetInflight>;
  /** Start key of the page being copied, per key-value store name. */
  storeCursors: StateMap<string>;
  /** Key-value stores whose whole key listing has been seen but that still have failed keys. */
  storeListed: StateMap<true>;
  /**
   * Keys that failed to copy, per `keyValueStores:<name>`; a re-run tries them again
   * before the store counts as done. (A failed Actor version has no done mark, so the
   * next run copies it again without a list.)
   */
  failedKeys: StateMap<string[]>;
}

export interface DatasetInflight {
  offset: number;
  base: number;
  skip: number;
}

export interface Identity {
  source: string;
  target: string;
  sourceUser?: string;
  targetUser?: string;
}

export const newMap = <T>(): StateMap<T> => Object.create(null) as StateMap<T>;
export const has = (map: object, key: string): boolean => Object.hasOwn(map, key);

export function emptyState(id: Identity): MigrateState {
  return {
    version: 1,
    source: id.source,
    target: id.target,
    sourceUser: id.sourceUser ?? null,
    targetUser: id.targetUser ?? null,
    completed: newMap(),
    created: newMap(),
    datasetOffsets: newMap(),
    datasetInflight: newMap(),
    storeCursors: newMap(),
    storeListed: newMap(),
    failedKeys: newMap(),
  };
}

export function resolveStatePath(statePath: string | undefined): string {
  return path.resolve(statePath ?? path.join(process.cwd(), DEFAULT_STATE_FILE));
}

const bad = (what: string) =>
  new MigrateApiError(
    `The state file is malformed (${what}); fix or remove it, or pass another --state`
  );

function readMap<T>(raw: unknown, name: string, ok: (v: unknown) => boolean): StateMap<T> {
  const out = newMap<T>();
  if (raw === undefined) return out;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw bad(name);
  for (const [k, v] of Object.entries(raw)) {
    if (!ok(v)) throw bad(`${name}["${k.slice(0, 40)}"]`);
    out[k] = v as T;
  }
  return out;
}

/** Loads the state for this migration, or an empty one when there is no file. */
export async function loadState(file: string, id: Identity): Promise<MigrateState> {
  let raw: string;
  try {
    raw = await fs.readFile(file, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return emptyState(id);
    throw new MigrateApiError('Cannot read the state file; check --state and its permissions');
  }
  let parsed: Record<string, unknown>;
  try {
    const p = JSON.parse(raw) as unknown;
    if (typeof p !== 'object' || p === null || Array.isArray(p)) throw new Error('shape');
    parsed = p as Record<string, unknown>;
  } catch {
    throw new MigrateApiError(
      'The state file is not valid JSON; fix or remove it, or pass another --state'
    );
  }
  if (parsed.version !== 1 || parsed.source !== id.source || parsed.target !== id.target) {
    throw new MigrateApiError(
      'The state file belongs to a different source/target pair; pass another --state, or remove it to start over'
    );
  }
  const stored = (v: unknown) => (typeof v === 'string' ? v : null);
  if (stored(parsed.sourceUser) !== (id.sourceUser ?? null)) {
    throw new MigrateApiError(
      'The state file was written for a different source account; pass another --state, or remove it to start over'
    );
  }
  if (stored(parsed.targetUser) !== (id.targetUser ?? null)) {
    throw new MigrateApiError(
      'The state file was written for a different target account; pass another --state, or remove it to start over'
    );
  }
  return {
    ...emptyState(id),
    completed: readMap<true>(parsed.completed, 'completed', (v) => v === true),
    created: readMap<string>(parsed.created, 'created', (v) => typeof v === 'string' && v !== ''),
    datasetOffsets: readMap<number>(
      parsed.datasetOffsets,
      'datasetOffsets',
      (v) => typeof v === 'number' && Number.isInteger(v) && v >= 0
    ),
    datasetInflight: readMap<DatasetInflight>(parsed.datasetInflight, 'datasetInflight', (v) => {
      const o = v as Partial<DatasetInflight> | null;
      const n = (x: unknown) => typeof x === 'number' && Number.isInteger(x) && x >= 0;
      return typeof o === 'object' && o !== null && n(o.offset) && n(o.base) && n(o.skip);
    }),
    storeCursors: readMap<string>(
      parsed.storeCursors,
      'storeCursors',
      (v) => typeof v === 'string'
    ),
    storeListed: readMap<true>(parsed.storeListed, 'storeListed', (v) => v === true),
    failedKeys: readMap<string[]>(
      parsed.failedKeys,
      'failedKeys',
      (v) => Array.isArray(v) && v.every((k) => typeof k === 'string')
    ),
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
    return has(this.state.completed, key);
  }

  save(): Promise<void> {
    const run = async () => {
      const tmp = `${this.file}.${process.pid}.${(this.counter += 1)}.tmp`;
      await fs.mkdir(path.dirname(this.file), { recursive: true });
      try {
        await fs.writeFile(tmp, JSON.stringify(this.state, null, 2), { mode: 0o600 });
        await fs.rename(tmp, this.file);
      } catch (err) {
        await fs.rm(tmp, { force: true }).catch(() => undefined);
        throw err;
      }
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

export interface StateLock {
  readonly file: string;
  /** Removes the lock if it is still ours; safe to call twice and from a signal handler. */
  release(): void;
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Takes an exclusive lock `<state>.lock` (created with `wx`, holding the pid and start
 * time) so two runs never share one state file. Throws while the holder's pid is alive;
 * a lock whose pid is dead is taken over, and `warn` says so.
 */
export async function acquireLock(
  stateFile: string,
  warn: (line: string) => void = () => undefined,
  hooks: { afterStaleVerdict?: () => Promise<void> } = {}
): Promise<StateLock> {
  const file = `${stateFile}.lock`;
  const body = JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() });
  await fs.mkdir(path.dirname(file), { recursive: true });
  const heldElsewhere = () =>
    new MigrateApiError(
      `Another migrate run may be using ${stateFile} (${file} exists); wait for it, or remove ${file} if no run is active`
    );
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      const handle = await fs.open(file, 'wx', 0o600);
      try {
        await handle.writeFile(body);
      } finally {
        await handle.close();
      }
      let released = false;
      return {
        file,
        release() {
          if (released) return;
          released = true;
          try {
            const held = JSON.parse(readFileSync(file, 'utf8')) as { pid?: unknown };
            if (held.pid === process.pid) rmSync(file, { force: true });
          } catch {
            /* already gone or replaced */
          }
        },
      };
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw new MigrateApiError(
          `Cannot create the lock file ${file}; check --state and its permissions`
        );
      }
    }
    let raw: string;
    try {
      raw = await fs.readFile(file, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // released meanwhile
      throw new MigrateApiError(
        `Cannot read the lock file ${file}; check --state and its permissions`
      );
    }
    let pid: number | null = null;
    let startedAt = 'unknown time';
    try {
      const held = JSON.parse(raw) as { pid?: unknown; startedAt?: unknown };
      if (typeof held.pid === 'number' && Number.isInteger(held.pid) && held.pid > 0) {
        pid = held.pid;
      }
      if (typeof held.startedAt === 'string') startedAt = held.startedAt;
    } catch {
      // Unreadable content: a holder may be mid-write, so only an old file counts as stale.
      const age = await fs.stat(file).then(
        (s) => Date.now() - s.mtimeMs,
        () => 0
      );
      if (age < 10_000) throw heldElsewhere();
    }
    if (pid !== null && pidAlive(pid)) {
      throw new MigrateApiError(
        `Another migrate run (pid ${pid}, started ${startedAt}) is using ${stateFile}; wait for it to finish, ` +
          `or remove ${file} if no run is active`
      );
    }
    await hooks.afterStaleVerdict?.();
    // Take over by renaming to a unique name, so a lock another run created in the
    // meantime is never deleted by mistake; confirm what we moved is what we judged stale.
    const aside = `${file}.stale.${process.pid}.${randomBytes(6).toString('hex')}`;
    try {
      await fs.rename(file, aside);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') continue; // someone else took it over
      throw new MigrateApiError(
        `Cannot take over the lock ${file}; check --state and its permissions`
      );
    }
    const moved = await fs.readFile(aside, 'utf8').catch(() => null);
    if (moved !== raw) {
      // We moved someone's live lock: put it back if the path is free, else drop ours and fail.
      try {
        await fs.link(aside, file);
      } catch {
        /* path taken again; the other run's lock stays, ours is dropped */
      }
      await fs.rm(aside, { force: true });
      throw heldElsewhere();
    }
    await fs.rm(aside, { force: true });
    warn(
      `Warning: taking over a stale lock ${file}` +
        (pid === null ? '' : ` (pid ${pid} is not running)`) +
        '.'
    );
  }
  throw new MigrateApiError(`Cannot take the lock ${file}; another run is racing for it`);
}
