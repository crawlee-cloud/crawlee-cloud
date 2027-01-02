/**
 * `crc init` unit tests: fetch (templates manifest and archive),
 * child_process.spawn (dependency install), inquirer and ora are mocked; the
 * project is created in a scratch dir (process.cwd is stubbed). No network.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import AdmZip from 'adm-zip';
import fs from 'fs-extra';
import path from 'path';
import {
  captureOutput,
  cleanupScratch,
  exitCodeOf,
  FakeChild,
  scratchDir,
} from './command-harness.js';

const cp = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock('child_process', () => cp);
const inquirer = vi.hoisted(() => {
  class Separator {
    constructor(public line?: string) {}
  }
  return { prompt: vi.fn(), Separator };
});
vi.mock('inquirer', () => ({ default: inquirer }));
vi.mock('ora', () => ({
  default: () => {
    const spinner = {
      text: '',
      start: () => spinner,
      succeed: () => spinner,
      fail: () => spinner,
      warn: () => spinner,
    };
    return spinner;
  },
}));

const MANIFEST_URL =
  'https://raw.githubusercontent.com/apify/actor-templates/master/templates/manifest.json';

const TEMPLATES = [
  {
    id: 'ts-start',
    name: 'ts-start',
    label: 'Start with TypeScript',
    category: 'typescript',
    description: 'A TypeScript template',
    archiveUrl: 'https://templates.test/ts-start.zip',
  },
  {
    id: 'js-start',
    name: 'js-start',
    label: 'Start with JavaScript',
    category: 'javascript',
    description: 'A JavaScript template',
    archiveUrl: 'https://templates.test/js-start.zip',
  },
  {
    id: 'python-start',
    name: 'python-start',
    label: 'Start with Python',
    category: 'python',
    description: 'A Python template',
    archiveUrl: 'https://templates.test/python-start.zip',
  },
];

function zipOf(files: Record<string, string>): Buffer {
  const zip = new AdmZip();
  for (const [name, content] of Object.entries(files)) zip.addFile(name, Buffer.from(content));
  return zip.toBuffer();
}

/** Stub fetch: the manifest, and one archive per URL. */
function stubFetch(archives: Record<string, Buffer>, manifestStatus = 200) {
  const calls: string[] = [];
  vi.spyOn(globalThis, 'fetch').mockImplementation((input) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
    calls.push(url);
    if (url === MANIFEST_URL) {
      return Promise.resolve(
        new Response(JSON.stringify({ templates: TEMPLATES }), { status: manifestStatus })
      );
    }
    const archive = archives[url];
    return Promise.resolve(
      archive ? new Response(new Uint8Array(archive)) : new Response('nope', { status: 404 })
    );
  });
  return calls;
}

let dir: string;
let installExit: number;

beforeEach(async () => {
  vi.resetModules();
  dir = await scratchDir('init');
  vi.spyOn(process, 'cwd').mockReturnValue(dir);
  installExit = 0;
  cp.spawn.mockReset();
  cp.spawn.mockImplementation(() => {
    const child = new FakeChild();
    setImmediate(() => child.emit('exit', installExit));
    return child;
  });
  inquirer.prompt.mockReset();
});

afterEach(async () => {
  vi.restoreAllMocks();
  await cleanupScratch();
});

async function init(args: string[]) {
  const { initCommand } = await import('../src/commands/init.js');
  return exitCodeOf(() => initCommand.parseAsync(args, { from: 'user' }));
}

const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const python = process.platform === 'win32' ? 'python' : 'python3';

describe('crc init', () => {
  it('--list prints the templates by category and creates nothing', async () => {
    const out = captureOutput();
    stubFetch({});

    expect(await init(['--list'])).toBeUndefined();

    const text = out.text();
    expect(text).toContain('TYPESCRIPT');
    expect(text).toContain('PYTHON');
    expect(text).toContain('ts-start');
    expect(text).toContain('Start with Python - A Python template');
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('exits 1 when the manifest cannot be fetched', async () => {
    captureOutput();
    stubFetch({}, 500);
    expect(await init(['my-actor', '-t', 'ts-start'])).toBe(1);
    expect(await fs.readdir(dir)).toEqual([]);
  });

  it('extracts the template without its wrapper folder, names the Actor and runs npm install', async () => {
    const out = captureOutput();
    const calls = stubFetch({
      'https://templates.test/ts-start.zip': zipOf({
        'ts-start/package.json': '{"name":"template"}',
        'ts-start/src/main.ts': 'console.log(1);',
        'ts-start/.actor/actor.json': JSON.stringify({ actorSpecification: 1, name: 'tpl' }),
      }),
    });

    expect(await init(['my-new-actor', '--template', 'ts-start'])).toBeUndefined();

    expect(calls).toEqual([MANIFEST_URL, 'https://templates.test/ts-start.zip']);
    const project = path.join(dir, 'my-new-actor');
    expect(await fs.readFile(path.join(project, 'src', 'main.ts'), 'utf8')).toBe('console.log(1);');
    expect(await fs.pathExists(path.join(project, 'ts-start'))).toBe(false);
    expect(await fs.readJson(path.join(project, '.actor', 'actor.json'))).toEqual({
      actorSpecification: 1,
      name: 'my-new-actor',
      title: 'My New Actor',
    });
    expect(cp.spawn).toHaveBeenCalledWith(
      npm,
      ['install'],
      expect.objectContaining({ cwd: project })
    );
    expect(inquirer.prompt).not.toHaveBeenCalled();
    expect(out.text()).toContain('Actor "my-new-actor" created successfully!');
  });

  it('keeps an archive without a wrapper folder as is', async () => {
    captureOutput();
    stubFetch({
      'https://templates.test/js-start.zip': zipOf({
        'package.json': '{}',
        'src/main.js': 'x',
      }),
    });

    expect(await init(['flat', '-t', 'js-start'])).toBeUndefined();

    expect(await fs.pathExists(path.join(dir, 'flat', 'package.json'))).toBe(true);
    expect(await fs.pathExists(path.join(dir, 'flat', 'src', 'main.js'))).toBe(true);
  });

  it('asks for the name and the template when neither is given; installs Python deps with pip', async () => {
    captureOutput();
    stubFetch({
      'https://templates.test/python-start.zip': zipOf({ 'requirements.txt': 'apify\n' }),
    });
    inquirer.prompt
      .mockResolvedValueOnce({ name: 'py-actor' })
      .mockResolvedValueOnce({ templateId: 'python-start' });

    expect(await init([])).toBeUndefined();

    const [nameQuestion] = inquirer.prompt.mock.calls[0]?.[0] as [
      { validate: (v: string) => unknown },
    ];
    expect(nameQuestion.validate('ok-name-1')).toBe(true);
    expect(nameQuestion.validate('Bad Name')).toMatch(/lowercase/);
    const [templateQuestion] = inquirer.prompt.mock.calls[1]?.[0] as [
      { choices: { value?: string }[] },
    ];
    expect(templateQuestion.choices.map((c) => c.value).filter(Boolean)).toEqual([
      'ts-start',
      'js-start',
      'python-start',
    ]);
    expect(await fs.readFile(path.join(dir, 'py-actor', 'requirements.txt'), 'utf8')).toBe(
      'apify\n'
    );
    expect(cp.spawn).toHaveBeenCalledWith(
      python,
      ['-m', 'pip', 'install', '-r', 'requirements.txt'],
      expect.objectContaining({ cwd: path.join(dir, 'py-actor') })
    );
  });

  it('still succeeds when installing dependencies fails', async () => {
    const out = captureOutput();
    installExit = 1;
    stubFetch({ 'https://templates.test/js-start.zip': zipOf({ 'package.json': '{}' }) });

    expect(await init(['no-deps', '-t', 'js-start'])).toBeUndefined();

    expect(out.text()).toContain('Actor "no-deps" created successfully!');
  });

  it('refuses an existing directory and an unknown template', async () => {
    const out = captureOutput();
    stubFetch({});
    await fs.ensureDir(path.join(dir, 'taken'));
    expect(await init(['taken', '-t', 'ts-start'])).toBe(1);
    expect(out.text()).toContain('Directory "taken" already exists');

    expect(await init(['fresh', '-t', 'no-such-template'])).toBe(1);
    expect(out.text()).toContain('Template "no-such-template" not found');
    expect(await fs.pathExists(path.join(dir, 'fresh'))).toBe(false);
  });

  it('exits 1 and leaves no install running when the archive download fails', async () => {
    captureOutput();
    stubFetch({});
    expect(await init(['broken', '-t', 'ts-start'])).toBe(1);
    expect(cp.spawn).not.toHaveBeenCalled();
  });
});
