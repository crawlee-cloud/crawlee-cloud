/**
 * `crc dev` unit tests: child_process.spawn and chokidar are mocked, the
 * Actor directory is a scratch dir (process.cwd is stubbed), timers are fake
 * (the command delays each (re)start with setTimeout), and the SIGINT
 * handler is captured instead of installed.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs-extra';
import path from 'path';
import {
  captureOutput,
  cleanupScratch,
  exitCodeOf,
  ExitError,
  FakeChild,
  scratchDir,
} from './command-harness.js';

class FakeWatcher extends EventEmitter {
  close = vi.fn(() => Promise.resolve());
}

const cp = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', () => cp);
const chokidar = vi.hoisted(() => ({ watch: vi.fn() }));
vi.mock('chokidar', () => ({ default: chokidar }));

let dir: string;
let children: FakeChild[];
let watcher: FakeWatcher;
let sigint: (() => void) | undefined;

beforeEach(async () => {
  vi.resetModules();
  vi.useFakeTimers({ toFake: ['setTimeout'] });
  dir = await scratchDir('dev');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  children = [];
  cp.spawn.mockReset();
  cp.spawn.mockImplementation(() => {
    const c = new FakeChild();
    children.push(c);
    return c;
  });
  watcher = new FakeWatcher();
  chokidar.watch.mockReset();
  chokidar.watch.mockReturnValue(watcher);
  sigint = undefined;
  const realOn = process.on.bind(process);
  vi.spyOn(process, 'on').mockImplementation(((event: string, fn: () => void) => {
    if (event === 'SIGINT') {
      sigint = fn;
      return process;
    }
    return realOn(event, fn);
  }) as typeof process.on);
});

afterEach(async () => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  await cleanupScratch();
});

async function dev(args: string[] = []) {
  const { devCommand } = await import('../src/commands/dev.js');
  return exitCodeOf(() => devCommand.parseAsync(args, { from: 'user' }));
}

const spawned = () => cp.spawn.mock.calls.map((c) => [c[0], c[1]] as [string, string[]]);
const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const python = process.platform === 'win32' ? 'python' : 'python3';

describe('crc dev', () => {
  it('refuses a directory with neither package.json nor requirements.txt', async () => {
    const out = captureOutput();
    expect(await dev()).toBe(1);
    expect(out.text()).toContain('No package.json or requirements.txt found');
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it('starts a Node Actor once with local storage env, without watching', async () => {
    const out = captureOutput();
    await fs.writeJson(path.join(dir, 'package.json'), { scripts: { start: 'node main.js' } });

    expect(await dev()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);

    expect(spawned()).toEqual([[npm, ['start']]]);
    const opts = cp.spawn.mock.calls[0]?.[2] as { cwd: string; env: Record<string, string> };
    expect(opts.cwd).toBe(dir);
    expect(opts.env).toMatchObject({
      APIFY_LOCAL_STORAGE_DIR: path.join(dir, 'storage'),
      CRAWLEE_STORAGE_DIR: path.join(dir, 'storage'),
      APIFY_HEADLESS: '1',
    });
    for (const d of ['key_value_stores', 'datasets', 'request_queues']) {
      expect(await fs.pathExists(path.join(dir, 'storage', d, 'default'))).toBe(true);
    }
    expect(chokidar.watch).not.toHaveBeenCalled();
    expect(sigint).toBeUndefined();

    children[0]?.emit('exit', 0);
    expect(out.text()).toContain('Actor finished');
    expect(out.text()).not.toContain('Watching for changes');
  });

  it('runs a Python Actor (requirements.txt, no package.json) as a module', async () => {
    const out = captureOutput();
    await fs.writeFile(path.join(dir, 'requirements.txt'), 'apify\n');

    expect(await dev()).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);

    expect(spawned()).toEqual([[python, ['-m', 'src']]]);
    children[0]?.emit('exit', 2);
    expect(out.text()).toContain('Actor exited with code 2');
  });

  it('with --watch restarts the Actor on a change or a new file, and stops on SIGINT', async () => {
    const out = captureOutput();
    await fs.writeJson(path.join(dir, 'package.json'), { scripts: { start: 'node main.js' } });

    expect(await dev(['--watch'])).toBeUndefined();
    await vi.advanceTimersByTimeAsync(0);
    expect(children).toHaveLength(1);

    const [patterns, watchOpts] = chokidar.watch.mock.calls[0] as [string[], { cwd: string }];
    expect(patterns).toEqual(['src/**/*.ts', 'src/**/*.js', '*.ts', '*.js']);
    expect(watchOpts.cwd).toBe(dir);

    // A change kills the running Actor and starts a new one 500 ms later.
    watcher.emit('change', 'src/main.ts');
    expect(children[0]?.killed).toBe(true);
    // The killed child's exit is part of the restart: no "finished" line.
    children[0]?.emit('exit', null);
    expect(out.text()).not.toContain('Actor exited');
    await vi.advanceTimersByTimeAsync(499);
    expect(children).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(children).toHaveLength(2);
    expect(out.text()).toContain('File changed: src/main.ts');

    watcher.emit('add', 'src/new.ts');
    children[1]?.emit('exit', null);
    await vi.advanceTimersByTimeAsync(500);
    expect(children).toHaveLength(3);
    expect(children[1]?.killed).toBe(true);
    expect(out.text()).toContain('File added: src/new.ts');

    children[2]?.emit('exit', 0);
    expect(out.text()).toContain('Watching for changes');

    const handler: (() => void) | undefined = sigint;
    expect(handler).toBeTypeOf('function');
    let code: number | undefined;
    try {
      handler?.();
    } catch (e) {
      if (!(e instanceof ExitError)) throw e;
      code = e.code;
    }
    expect(code).toBe(0);
    expect(watcher.close).toHaveBeenCalled();
    expect(children[2]?.killed).toBe(true);
  });

  it('watches Python sources for a Python Actor', async () => {
    captureOutput();
    await fs.writeFile(path.join(dir, 'requirements.txt'), 'apify\n');

    expect(await dev(['--watch'])).toBeUndefined();

    expect(chokidar.watch.mock.calls[0]?.[0]).toEqual(['src/**/*.py', '*.py']);
  });
});
