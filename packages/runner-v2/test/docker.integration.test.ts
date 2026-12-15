/**
 * Runs the Docker layer against a real Docker daemon. Skipped unless RUNNER_DOCKER_IT=1.
 * Needs a local `node:22-alpine` (or set RUNNER_DOCKER_IT_BASE); nothing is pulled. Every object it creates is named
 * `rv2it-...` and removed afterwards.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { SocketDocker } from '../src/docker.js';

const enabled = process.env.RUNNER_DOCKER_IT === '1';
const base = process.env.RUNNER_DOCKER_IT_BASE ?? 'node:22-alpine';
const tag = `rv2it-img:${process.pid}`;
const name = `rv2it-c-${process.pid}`;
const vol = `rv2it-v-${process.pid}`;
const docker = new SocketDocker(process.env.RUNNER_DOCKER_SOCKET ?? '/var/run/docker.sock');
const sh = (...a: string[]) => execFileSync('docker', a, { encoding: 'utf8' }).trim();

describe.skipIf(!enabled)('docker layer against a real daemon', () => {
  afterAll(() => {
    for (const cmd of [
      ['rm', '-f', name],
      ['volume', 'rm', '-f', vol],
      ['rmi', '-f', tag],
    ]) {
      try {
        sh(...cmd);
      } catch {
        /* already gone */
      }
    }
  });

  it('creates, starts, streams logs, reports the exit and cleans up', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'rv2it-'));
    try {
      writeFileSync(
        join(dir, 'Dockerfile'),
        `FROM ${base}\nCMD ["sh","-c","echo hello-$FOO; id -u; cat /proc/self/status | grep NoNewPrivs; exit 3"]\n`
      );
      sh('build', '-q', '-t', tag, dir);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    const img = await docker.inspectImage(tag);
    expect(img?.id).toMatch(/^sha256:/);

    await docker.createVolume(vol, { 'crawlee-cloud.runner': 'rv2it' });
    expect(await docker.volumeExists(vol)).toBe(true);

    const id = await docker.createContainer({
      name,
      image: img.id,
      env: { FOO: 'bar' },
      labels: { 'crawlee-cloud.runner': 'rv2it' },
      memoryMb: 64,
      pidsLimit: 64,
      networkMode: 'none',
      mounts: [],
    });
    const out: string[] = [];
    await docker.startContainer(id);
    const logs = docker.followLogs(id, (_s, d) => out.push(d.toString()));
    expect(await docker.waitContainer(id)).toBe(3);
    await logs;
    const text = out.join('');
    expect(text).toContain('hello-bar');
    expect(text).toMatch(/NoNewPrivs:\s+1/);

    const info = await docker.inspectContainer(id);
    expect(info?.exitCode).toBe(3);
    expect(info?.oomKilled).toBe(false);
    expect(
      (await docker.listContainers({ 'crawlee-cloud.runner': 'rv2it' })).map((c) => c.id)
    ).toContain(id);

    await docker.removeContainer(id);
    await docker.removeVolume(vol);
    expect(await docker.inspectContainer(id)).toBeNull();
    expect(await docker.volumeExists(vol)).toBe(false);
  }, 60_000);
});
