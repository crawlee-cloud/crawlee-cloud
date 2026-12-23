import { mkdtemp, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it } from 'vitest';
import type { DockerError } from '../src/docker.js';
import { LogDemux, SocketDocker } from '../src/docker.js';

let dir: string;
let server: http.Server;
let seen: Array<{ method: string; url: string; body: string; auth?: string }>;
let answer: (req: http.IncomingMessage, res: http.ServerResponse) => void;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'rv2-sock-'));
  seen = [];
  server = http.createServer((req, res) => {
    let b = '';
    req.on('data', (d) => (b += d));
    req.on('end', () => {
      seen.push({
        method: req.method ?? '',
        url: req.url ?? '',
        body: b,
        auth: req.headers['x-registry-auth'] as string | undefined,
      });
      answer(req, res);
    });
  });
  await new Promise<void>((r) => server.listen(join(dir, 's.sock'), r));
});
afterEach(async () => {
  await new Promise<void>((r) => server.close(() => r()));
  await rm(dir, { recursive: true, force: true });
});
const docker = () => new SocketDocker(join(dir, 's.sock'), dir);

it('creates a container from a fixed, hardened request', async () => {
  answer = (_q, res) =>
    res.writeHead(201, { 'content-type': 'application/json' }).end('{"Id":"abc"}');
  const id = await docker().createContainer({
    name: 'rv2-x',
    image: 'repo@sha256:' + 'a'.repeat(64),
    env: { A: 'b' },
    labels: { l: '1' },
    memoryMb: 256,
    pidsLimit: 100,
    networkMode: 'bridge',
    mounts: [
      { type: 'volume', source: 'ccrun-r-abc', target: '/data' },
      { type: 'tmpfs', target: '/tmp' },
    ],
    securityOpt: ['no-new-privileges'],
  });
  expect(id).toBe('abc');
  const body = JSON.parse(seen[0].body);
  expect(seen[0].url).toBe('/containers/create?name=rv2-x');
  expect(body.Env).toEqual(['A=b']);
  expect(body.HostConfig).toMatchObject({
    Memory: 256 * 1024 * 1024,
    MemorySwap: 256 * 1024 * 1024,
    PidsLimit: 100,
    CapDrop: ['ALL'],
    Privileged: false,
    AutoRemove: false,
    NetworkMode: 'bridge',
    SecurityOpt: ['no-new-privileges'],
  });
  expect(body.HostConfig.Binds).toBeUndefined();
  expect(body.HostConfig.Devices).toBeUndefined();
  expect(body.HostConfig.Mounts).toEqual([
    { Type: 'volume', Source: 'ccrun-r-abc', Target: '/data', VolumeOptions: { NoCopy: false } },
    { Type: 'tmpfs', Target: '/tmp' },
  ]);
});

it('reads images, tells a missing one from an error, and fails a pull that errors after the 200', async () => {
  answer = (q, res) => {
    if (q.url?.startsWith('/images/create'))
      return void res.writeHead(200).end('{"status":"pulling"}\n{"error":"denied"}\n');
    if (q.url?.includes('missing')) return void res.writeHead(404).end('{"message":"no"}');
    res.writeHead(200).end('{"Id":"sha256:1","RepoDigests":["r@sha256:2"]}');
  };
  expect(await docker().inspectImage('here')).toEqual({
    id: 'sha256:1',
    repoDigests: ['r@sha256:2'],
    repoTags: [],
  });
  expect(await docker().inspectImage('missing')).toBeNull();
  await expect(docker().pullImage('r@sha256:2')).rejects.toThrow(/denied/);
});

it("sends this machine's docker login with a pull, for the matching registry only", async () => {
  const { writeFile } = await import('node:fs/promises');
  await writeFile(
    join(dir, 'config.json'),
    JSON.stringify({ auths: { 'ghcr.io': { auth: Buffer.from('u:p:w').toString('base64') } } })
  );
  answer = (_q, res) => res.writeHead(200).end('{"status":"ok"}\n');
  await docker().pullImage('ghcr.io/acme/x@sha256:' + 'a'.repeat(64));
  await docker().pullImage('quay.io/acme/x@sha256:' + 'a'.repeat(64));
  expect(JSON.parse(Buffer.from(seen[0].auth ?? '', 'base64url').toString())).toEqual({
    username: 'u',
    password: 'p:w',
  });
  expect(seen[1].auth).toBeUndefined();
});

it('sends the login as padded base64url, which the daemon can decode', async () => {
  const { writeFile } = await import('node:fs/promises');
  // '{"username":"bot","password":"pw"}' is 34 bytes: unpadded, the daemon drops the last group and pulls anonymously
  await writeFile(
    join(dir, 'config.json'),
    JSON.stringify({ auths: { 'ghcr.io': { auth: Buffer.from('bot:pw').toString('base64') } } })
  );
  answer = (_q, res) => res.writeHead(200).end('{"status":"ok"}\n');
  await docker().pullImage('ghcr.io/acme/x@sha256:' + 'a'.repeat(64));
  const auth = seen[0].auth ?? '';
  expect(auth).toMatch(/^[A-Za-z0-9_-]+={0,2}$/);
  expect(auth.length % 4).toBe(0);
  expect(auth.endsWith('=')).toBe(true);
  expect(JSON.parse(Buffer.from(auth, 'base64url').toString())).toEqual({
    username: 'bot',
    password: 'pw',
  });
});

it('always sets no-new-privileges, even when the spec lists no security options', async () => {
  answer = (_q, res) =>
    res.writeHead(201, { 'content-type': 'application/json' }).end('{"Id":"abc"}');
  await docker().createContainer({
    name: 'rv2-y',
    image: 'repo@sha256:' + 'a'.repeat(64),
    env: {},
    labels: {},
    memoryMb: 128,
    pidsLimit: 50,
    mounts: [],
  });
  const body = JSON.parse(seen[seen.length - 1].body);
  expect(body.HostConfig.SecurityOpt).toEqual(['no-new-privileges']);
  expect(body.HostConfig.CapDrop).toEqual(['ALL']);
  expect(body.HostConfig.Privileged).toBe(false);
});

it('caps the container log, and the cpu share when one is given', async () => {
  answer = (_q, res) =>
    res.writeHead(201, { 'content-type': 'application/json' }).end('{"Id":"abc"}');
  const base = {
    name: 'rv2-z',
    image: 'repo@sha256:' + 'a'.repeat(64),
    env: {},
    labels: {},
    memoryMb: 128,
    pidsLimit: 50,
    mounts: [],
  };
  await docker().createContainer({ ...base, cpus: 1.5 });
  const withCpu = JSON.parse(seen[seen.length - 1].body);
  expect(withCpu.HostConfig.LogConfig).toEqual({
    Type: 'json-file',
    Config: { 'max-size': '10m', 'max-file': '2' },
  });
  expect(withCpu.HostConfig.NanoCpus).toBe(1_500_000_000);
  await docker().createContainer(base);
  expect(JSON.parse(seen[seen.length - 1].body).HostConfig.NanoCpus).toBeUndefined();
});

it('tells a container that was created and never started from one that ran', async () => {
  const j = (started: string) =>
    JSON.stringify({
      Id: 'abc',
      Name: '/x',
      Config: { Labels: {} },
      State: { Running: false, ExitCode: 0, Status: 'created', StartedAt: started },
    });
  answer = (_q, res) => res.writeHead(200).end(j('0001-01-01T00:00:00Z'));
  expect(await docker().inspectContainer('abc')).toMatchObject({
    running: false,
    started: false,
    exitCode: 0,
  });
  answer = (_q, res) => res.writeHead(200).end(j('2026-12-01T10:00:00.5Z'));
  expect((await docker().inspectContainer('abc'))?.started).toBe(true);
});

it('lists volumes by label', async () => {
  answer = (_q, res) =>
    res.writeHead(200).end(JSON.stringify({ Volumes: [{ Name: 'a' }, { Name: 'b' }] }));
  expect(await docker().listVolumes({ x: '1' })).toEqual(['a', 'b']);
  expect(decodeURIComponent(seen[0].url)).toBe('/volumes?filters={"label":["x=1"]}');
  answer = (_q, res) => res.writeHead(200).end('{"Volumes":null}');
  expect(await docker().listVolumes({ x: '1' })).toEqual([]);
});

it('splits the multiplexed log stream across chunk boundaries', () => {
  const out: string[] = [];
  const d = new LogDemux((s, b) => out.push(`${s}:${b.toString()}`));
  const frame = (k: number, t: string) => {
    const h = Buffer.alloc(8);
    h[0] = k;
    h.writeUInt32BE(Buffer.byteLength(t), 4);
    return Buffer.concat([h, Buffer.from(t)]);
  };
  const all = Buffer.concat([frame(1, 'hello\n'), frame(2, 'oops\n'), frame(0, 'stdin')]);
  d.push(all.subarray(0, 5));
  d.push(all.subarray(5, 20));
  d.push(all.subarray(20));
  expect(out).toEqual(['stdout:hello\n', 'stderr:oops\n']);
});

it('gives up on a call the daemon never answers, and a pull gets its own, longer limit', async () => {
  answer = () => {}; // never responds
  const d = new SocketDocker(join(dir, 's.sock'), dir, { callTimeoutMs: 60, pullTimeoutMs: 250 });
  const t0 = Date.now();
  await expect(d.createVolume('v', {})).rejects.toThrow(/timed out/);
  expect(Date.now() - t0).toBeLessThan(200);
  const t1 = Date.now();
  await expect(d.pullImage('repo@sha256:' + 'a'.repeat(64))).rejects.toThrow(/timed out/);
  expect(Date.now() - t1).toBeGreaterThanOrEqual(200);
});

it('does not time out a wait for a container exit', async () => {
  answer = (_q, res) => {
    setTimeout(() => res.writeHead(200).end('{"StatusCode":3}'), 150);
  };
  const d = new SocketDocker(join(dir, 's.sock'), dir, { callTimeoutMs: 60, pullTimeoutMs: 250 });
  expect(await d.waitContainer('abc')).toBe(3);
});

it('gives up on a pull that sends a few lines and then stalls', async () => {
  answer = (_q, res) => {
    res.writeHead(200);
    res.write('{"status":"Pulling"}\n'); // never ended
  };
  const d = new SocketDocker(join(dir, 's.sock'), dir, { callTimeoutMs: 60, pullTimeoutMs: 120 });
  await expect(d.pullImage('repo@sha256:' + 'a'.repeat(64))).rejects.toThrow(/timed out/);
});

it('creates an internal network, reads its subnet and members, and tolerates a repeated disconnect', async () => {
  answer = (q, res) => {
    if (q.url === '/networks/create')
      return res.writeHead(201, { 'content-type': 'application/json' }).end('{"Id":"net1"}');
    if (q.url === '/networks/net1')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify({
          Id: 'net1',
          Name: 'ccrun-r-1-px',
          Labels: { a: 'b' },
          IPAM: {
            Config: [{ Subnet: 'fd00::/64' }, { Subnet: '172.22.0.0/16', Gateway: '172.22.0.1' }],
          },
          Containers: { c1: { IPv4Address: '172.22.0.3/16' } },
        })
      );
    if (q.url === '/networks')
      return res.writeHead(200, { 'content-type': 'application/json' }).end(
        JSON.stringify([
          { Id: 'a', Name: 'bridge', IPAM: { Config: [{ Subnet: '172.17.0.0/16' }] } },
          {
            Id: 'b',
            Name: 'v6',
            IPAM: { Config: [{ Subnet: 'fd00::/64' }, { Subnet: '10.5.0.0/24' }] },
          },
          { Id: 'c', Name: 'host', IPAM: { Config: null } },
        ])
      );
    if (q.url === '/networks/gone') return res.writeHead(404).end('{"message":"no such network"}');
    if (q.url === '/networks/net1/disconnect')
      return res
        .writeHead(403, { 'content-type': 'application/json' })
        .end('{"message":"container c1 is not connected to network net1"}');
    if (q.url === '/networks/net2/disconnect')
      return res.writeHead(500, { 'content-type': 'application/json' }).end('{"message":"boom"}');
    res.writeHead(204).end();
  };
  const d = docker();
  expect(await d.createNetwork('ccrun-r-1-px', { a: 'b' })).toBe('net1');
  expect(JSON.parse(seen[0].body)).toMatchObject({
    Name: 'ccrun-r-1-px',
    Driver: 'bridge',
    Internal: true,
    Labels: { a: 'b' },
  });
  expect(JSON.parse(seen[0].body)).not.toHaveProperty('IPAM');
  expect(await d.createNetwork('ccrun-r-2-px', {}, '10.213.4.0/24')).toBe('net1');
  expect(JSON.parse(seen.at(-1)?.body ?? '{}').IPAM).toEqual({
    Driver: 'default',
    Config: [{ Subnet: '10.213.4.0/24' }],
  });
  expect(await d.inspectNetwork('net1')).toEqual({
    id: 'net1',
    name: 'ccrun-r-1-px',
    labels: { a: 'b' },
    subnet: '172.22.0.0/16',
    gateway: '172.22.0.1',
    containers: { c1: '172.22.0.3' },
  });
  expect(await d.listSubnets()).toEqual(['172.17.0.0/16', '10.5.0.0/24']);
  expect(await d.inspectNetwork('gone')).toBeNull();
  await d.connectNetwork('net1', 'c1', '172.22.0.9');
  expect(JSON.parse(seen.at(-1)?.body ?? '{}')).toEqual({
    Container: 'c1',
    EndpointConfig: { IPAMConfig: { IPv4Address: '172.22.0.9' } },
  });
  await d.disconnectNetwork('net1', 'c1');
  expect(JSON.parse(seen.at(-1)?.body ?? '{}')).toEqual({ Container: 'c1', Force: true });
  await expect(d.disconnectNetwork('net2', 'c1')).rejects.toThrow(/boom/);
  await d.removeNetwork('gone');
});

it("reads a container's environment and its address on each network", async () => {
  answer = (_q, res) =>
    res.writeHead(200, { 'content-type': 'application/json' }).end(
      JSON.stringify({
        Id: 'abc',
        Name: '/x',
        Config: { Labels: {}, Env: ['A=1', 'B=x=y', 'BAD'] },
        State: { Running: true, ExitCode: 0, StartedAt: '2026-01-01T00:00:00Z' },
        NetworkSettings: {
          Networks: {
            bridge: { NetworkID: 'n0', IPAddress: '172.17.0.2' },
            px: { NetworkID: 'n1', IPAddress: '' },
          },
        },
      })
    );
  const c = await docker().inspectContainer('abc');
  expect(c?.env).toEqual({ A: '1', B: 'x=y' });
  expect(c?.networks).toEqual({ n0: '172.17.0.2', n1: '' });
});

it('never lets the docker login into a pull error, in the status or in an error line', async () => {
  const { writeFile } = await import('node:fs/promises');
  const auth = Buffer.from('bot:s3cretpw').toString('base64');
  await writeFile(join(dir, 'config.json'), JSON.stringify({ auths: { 'ghcr.io': { auth } } }));
  const ref = 'ghcr.io/acme/x@sha256:' + 'a'.repeat(64);
  const echo = `bad login bot:s3cretpw auth ${auth} password=s3cretpw`;
  answer = (_q, res) => res.writeHead(401).end(JSON.stringify({ message: echo }));
  let err = await docker()
    .pullImage(ref)
    .catch((e: Error) => e);
  expect(err).toBeInstanceOf(Error);
  expect((err as Error).message).not.toMatch(/s3cretpw|c2VjcmV0/);
  expect((err as DockerError).status).toBe(401);
  answer = (_q, res) => res.writeHead(200).end(JSON.stringify({ error: echo }) + '\n');
  err = await docker()
    .pullImage(ref)
    .catch((e: Error) => e);
  expect((err as Error).message).not.toContain('s3cretpw');
  expect((err as Error).message).not.toContain(auth);
});
