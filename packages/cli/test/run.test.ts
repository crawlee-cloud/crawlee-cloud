/**
 * `crc run` (run an Actor locally) unit tests: child_process.spawn is
 * mocked, the Actor directory is a scratch dir (process.cwd is stubbed).
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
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

const cp = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', () => cp);

let dir: string;
let child: FakeChild;

beforeEach(async () => {
  vi.resetModules();
  dir = await scratchDir('run');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  child = new FakeChild();
  cp.spawn.mockReset();
  cp.spawn.mockReturnValue(child);
});

afterEach(async () => {
  vi.restoreAllMocks();
  delete process.env.CRC_RUN_TEST_FROM_DOTENV;
  await cleanupScratch();
});

async function run(args: string[] = []) {
  const { runCommand } = await import('../src/commands/run.js');
  return exitCodeOf(() => runCommand.parseAsync(args, { from: 'user' }));
}

async function actorDir(scripts: Record<string, string> = { start: 'node main.js' }) {
  await fs.writeJson(path.join(dir, 'package.json'), { name: 'a', scripts });
}

/** Let the Actor "exit" and return the exit code `crc run` passes on. */
async function finish(code: number | null): Promise<number | undefined> {
  const listener = child.listeners('exit')[0] as (c: number | null) => Promise<void>;
  try {
    await listener(code);
    return undefined;
  } catch (e) {
    if (e instanceof ExitError) return e.code;
    throw e;
  }
}

const storage = (...p: string[]) => path.join(dir, 'storage', ...p);

describe('crc run', () => {
  it('refuses a directory without package.json', async () => {
    const out = captureOutput();
    expect(await run()).toBe(1);
    expect(out.text()).toContain('No package.json found');
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it('refuses a package.json without a start script', async () => {
    const out = captureOutput();
    await actorDir({ build: 'tsc' });
    expect(await run()).toBe(1);
    expect(out.text()).toContain('No start script found');
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it('purges storage, writes the JSON input, and runs npm start with local storage env', async () => {
    const out = captureOutput();
    await actorDir();
    await fs.outputFile(storage('datasets', 'default', 'stale.json'), '{}');

    expect(await run(['--input', '{"url":"https://example.com"}'])).toBeUndefined();

    expect(await fs.pathExists(storage('datasets', 'default', 'stale.json'))).toBe(false);
    for (const d of ['key_value_stores', 'datasets', 'request_queues']) {
      expect(await fs.pathExists(storage(d, 'default'))).toBe(true);
    }
    expect(await fs.readJson(storage('key_value_stores', 'default', 'INPUT.json'))).toEqual({
      url: 'https://example.com',
    });
    expect(cp.spawn).toHaveBeenCalledTimes(1);
    const [cmd, args, opts] = cp.spawn.mock.calls[0] as [
      string,
      string[],
      { cwd: string; env: Record<string, string> },
    ];
    expect([cmd, args]).toEqual(['npm', ['start']]);
    expect(opts.cwd).toBe(dir);
    expect(opts.env).toMatchObject({
      APIFY_LOCAL_STORAGE_DIR: storage(),
      CRAWLEE_STORAGE_DIR: storage(),
      APIFY_HEADLESS: '1',
    });
    expect(out.text()).toContain('Purging local storage');
    expect(out.text()).toContain('Input saved to storage');
  });

  it('keeps storage with --no-purge, reads input from a file, and loads .env', async () => {
    captureOutput();
    await actorDir({ 'start:dev': 'tsx src/main.ts' });
    await fs.outputFile(storage('datasets', 'default', 'kept.json'), '{}');
    await fs.writeJson(path.join(dir, 'input.json'), { fromFile: true });
    await fs.writeFile(path.join(dir, '.env'), 'CRC_RUN_TEST_FROM_DOTENV=yes\n');

    expect(await run(['--no-purge', '--input', path.join(dir, 'input.json')])).toBeUndefined();

    expect(await fs.pathExists(storage('datasets', 'default', 'kept.json'))).toBe(true);
    expect(await fs.readJson(storage('key_value_stores', 'default', 'INPUT.json'))).toEqual({
      fromFile: true,
    });
    const opts = cp.spawn.mock.calls[0]?.[2] as { env: Record<string, string> };
    expect(opts.env.CRC_RUN_TEST_FROM_DOTENV).toBe('yes');
  });

  it('refuses an input that is neither JSON nor an existing file', async () => {
    const out = captureOutput();
    await actorDir();
    expect(await run(['--input', 'missing.json'])).toBe(1);
    expect(out.text()).toContain('Input file not found: missing.json');
    expect(cp.spawn).not.toHaveBeenCalled();
  });

  it('reports the dataset after a successful run and exits 0', async () => {
    const out = captureOutput();
    await actorDir();
    expect(await run()).toBeUndefined();
    await fs.outputFile(storage('datasets', 'default', '000000001.json'), '{}');
    await fs.outputFile(storage('datasets', 'default', '000000002.json'), '{}');

    expect(await finish(0)).toBe(0);
    expect(out.text()).toContain('Actor finished successfully');
    expect(out.text()).toContain('Dataset: 2 items saved');
  });

  it("passes on the Actor's failing exit code", async () => {
    const out = captureOutput();
    await actorDir();
    expect(await run()).toBeUndefined();

    expect(await finish(3)).toBe(3);
    expect(out.text()).toContain('Actor failed with exit code 3');
  });
});
