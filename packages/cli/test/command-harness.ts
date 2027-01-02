/**
 * Shared helpers for the unit tests that drive a CLI command's action
 * (login, init, dev, run) in-process. Not a test file itself (no
 * `.test.ts`), so vitest does not collect it.
 *
 * - `process.exit` is replaced by a throw of `ExitError`, so an early exit
 *   stops the action the way the real exit would, and the test can assert
 *   the code.
 * - `console.log` / `console.error` are captured, ANSI codes stripped.
 * - HOME points at a scratch directory (the CLI derives its config path
 *   from os.homedir() at import time, so import commands after this).
 */
import { vi } from 'vitest';
import fs from 'fs-extra';
import os from 'os';
import path from 'path';
import { EventEmitter } from 'events';
import { format } from 'util';

export class ExitError extends Error {
  constructor(public readonly code: number | undefined) {
    super(`process.exit(${String(code)})`);
  }
}

// eslint-disable-next-line no-control-regex
const ANSI = /\u001b\[[0-9;]*m/g;

export interface Captured {
  /** Everything logged so far, ANSI codes stripped, one entry per call. */
  lines: string[];
  text(): string;
}

export function captureOutput(): Captured {
  const lines: string[] = [];
  const push = (...args: unknown[]) => {
    lines.push(format(...args));
  };
  vi.spyOn(console, 'log').mockImplementation(push);
  vi.spyOn(console, 'error').mockImplementation(push);
  vi.spyOn(process, 'exit').mockImplementation((code?: string | number | null) => {
    throw new ExitError(code === undefined || code === null ? undefined : Number(code));
  });
  return { lines, text: () => lines.join('\n').replace(ANSI, '') };
}

/** Run an action and return the exit code it asked for (undefined: no exit). */
export async function exitCodeOf(run: () => Promise<unknown>): Promise<number | undefined> {
  try {
    await run();
    return undefined;
  } catch (e) {
    if (e instanceof ExitError) return e.code;
    throw e;
  }
}

const SAVED_HOME = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
const scratch: string[] = [];

/** A new empty directory, removed by `cleanupScratch()`. */
export async function scratchDir(prefix: string): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), `crc-${prefix}-`));
  scratch.push(dir);
  return dir;
}

/**
 * Point HOME at a scratch directory and reset the module registry, so the
 * next dynamic import of a command reads its config from there. Mutates
 * process.env in place (see config.test.ts for why it must not be replaced).
 */
export async function scratchHome(): Promise<string> {
  const home = await scratchDir('home');
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  vi.resetModules();
  return home;
}

export async function cleanupScratch(): Promise<void> {
  if (SAVED_HOME.HOME === undefined) delete process.env.HOME;
  else process.env.HOME = SAVED_HOME.HOME;
  if (SAVED_HOME.USERPROFILE === undefined) delete process.env.USERPROFILE;
  else process.env.USERPROFILE = SAVED_HOME.USERPROFILE;
  await Promise.all(scratch.splice(0).map((d) => fs.remove(d)));
}

/** A stand-in for the ChildProcess that `spawn` returns. */
export class FakeChild extends EventEmitter {
  killed = false;
  kill(): boolean {
    this.killed = true;
    return true;
  }
}
