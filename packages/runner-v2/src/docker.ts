/**
 * The Docker layer, behind an interface so everything above it runs against a fake in tests. The real one speaks the
 * Docker Engine API over its unix socket with `node:http` (no Docker SDK, no CLI in the runner image).
 *
 * The create request is built here from a fixed set of fields. Nothing a job spec says reaches the Engine API except
 * through `ContainerRequest`, whose every field the caller has already vetted or set itself.
 */
import { readFile } from 'node:fs/promises';
import http from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { JobSpecMount } from '@crawlee-cloud/runner-protocol';
import { scrubSecrets } from './pullReport.js';

export interface ContainerRequest {
  name: string;
  /** `repo@sha256:...` for a registry image, the image ID for a local one. */
  image: string;
  env: Record<string, string>;
  labels: Record<string, string>;
  memoryMb: number;
  pidsLimit: number;
  /** CPUs the container may use (fractions allowed); unset: no limit. */
  cpus?: number;
  networkMode?: 'bridge' | 'none';
  pidMode?: '';
  ipcMode?: '' | 'private' | 'none';
  mounts: JobSpecMount[];
  securityOpt?: string[];
}

export interface ImageInfo {
  id: string;
  repoDigests: string[];
  /** `repo:tag` names the machine holds the image under. */
  repoTags: string[];
}

export interface ContainerInfo {
  id: string;
  name: string;
  labels: Record<string, string>;
  running: boolean;
  /** False for a container that was created and never started (it reports exit code 0 all the same). */
  started: boolean;
  exitCode: number | null;
  oomKilled: boolean;
  /** `Config.Env` as a map (inspect only; a list call leaves it out). */
  env?: Record<string, string>;
  /** Network id -> the container's IPv4 address on it ('' until it has one: Docker assigns it at start). */
  networks?: Record<string, string>;
}

export interface NetworkInfo {
  id: string;
  name: string;
  labels: Record<string, string>;
  /** The first IPv4 subnet, `a.b.c.d/n`, and its gateway address; null when Docker gave none. */
  subnet: string | null;
  gateway: string | null;
  /** Container id -> its IPv4 address on this network. */
  containers: Record<string, string>;
}

export type LogStream = 'stdout' | 'stderr';

export interface DockerEngine {
  inspectImage(nameOrId: string): Promise<ImageInfo | null>;
  /** Pulls `ref` (already carrying its digest) with this machine's own registry login. Rejects on failure. */
  pullImage(ref: string): Promise<void>;
  /** True when a volume of this name already exists. */
  volumeExists(name: string): Promise<boolean>;
  createVolume(name: string, labels: Record<string, string>): Promise<void>;
  /** Names of the volumes carrying every given label. */
  listVolumes(labels: Record<string, string>): Promise<string[]>;
  removeVolume(name: string): Promise<void>;
  createContainer(req: ContainerRequest): Promise<string>;
  startContainer(id: string): Promise<void>;
  /** SIGTERM, then SIGKILL after `graceSecs`. */
  stopContainer(id: string, graceSecs: number): Promise<void>;
  killContainer(id: string): Promise<void>;
  /** Resolves with the exit code when the container stops. */
  waitContainer(id: string): Promise<number>;
  inspectContainer(id: string): Promise<ContainerInfo | null>;
  removeContainer(id: string): Promise<void>;
  /** Follows the container's output until it ends. `since` is a unix time in seconds. */
  followLogs(
    id: string,
    onChunk: (stream: LogStream, data: Buffer) => void,
    since?: number
  ): Promise<void>;
  /** Containers (running or exited) carrying every given label. */
  listContainers(labels: Record<string, string>): Promise<ContainerInfo[]>;
  /**
   * An internal bridge network (no route out, no published ports). Returns its id. `subnet` (IPv4 CIDR): the
   * network's own subnet; only a network made with one lets a container ask for its address on it.
   */
  createNetwork(name: string, labels: Record<string, string>, subnet?: string): Promise<string>;
  /** The IPv4 subnets of every network on the daemon, whoever made them. */
  listSubnets(): Promise<string[]>;
  inspectNetwork(idOrName: string): Promise<NetworkInfo | null>;
  /** Ids of the networks carrying every given label. */
  listNetworks(labels: Record<string, string>): Promise<string[]>;
  /** `ipv4`: the address to take on the network (the call fails when it is not free). */
  connectNetwork(network: string, container: string, ipv4?: string): Promise<void>;
  /** Forced; a container or network that is gone, or not connected, is not an error. */
  disconnectNetwork(network: string, container: string): Promise<void>;
  /** A network that is gone is not an error. */
  removeNetwork(idOrName: string): Promise<void>;
}

export class DockerError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
  }
}

interface Reply {
  status: number;
  body: Buffer;
}

/** The Docker Engine API over a unix socket. */
export interface DockerTimeouts {
  /** An ordinary call (create, start, stop, remove, inspect, list): the daemon should answer within this. */
  callTimeoutMs?: number;
  /** A pull streams a whole image, so it gets its own, much longer limit. */
  pullTimeoutMs?: number;
}

export class SocketDocker implements DockerEngine {
  private readonly callTimeoutMs: number;
  private readonly pullTimeoutMs: number;

  constructor(
    private readonly socketPath: string,
    private readonly dockerConfigDir: string = process.env.DOCKER_CONFIG ??
      join(homedir(), '.docker'),
    timeouts: DockerTimeouts = {}
  ) {
    this.callTimeoutMs = timeouts.callTimeoutMs ?? 120_000;
    this.pullTimeoutMs = timeouts.pullTimeoutMs ?? 30 * 60_000;
  }

  private request(
    method: string,
    path: string,
    body?: unknown,
    headers: Record<string, string> = {},
    /** 0: no limit (a wait for a container to exit lasts as long as the run). */
    timeoutMs: number = this.callTimeoutMs
  ): Promise<Reply> {
    return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const req = http.request(
        {
          socketPath: this.socketPath,
          method,
          path,
          headers: {
            ...(payload
              ? { 'content-type': 'application/json', 'content-length': String(payload.length) }
              : {}),
            ...headers,
          },
        },
        (res) => {
          const chunks: Buffer[] = [];
          res.on('data', (c: Buffer) => chunks.push(c));
          res.on('end', () => {
            if (timer) clearTimeout(timer);
            resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) });
          });
          res.on('error', (e) => {
            if (timer) clearTimeout(timer);
            reject(e);
          });
        }
      );
      // a daemon that stops answering must not hold the caller for ever: abort the socket
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              const e = new Error(
                `docker ${method} ${path.split('?')[0]} timed out after ${timeoutMs} ms`
              );
              reject(e);
              req.destroy(e);
            }, timeoutMs)
          : null;
      req.on('error', (e) => {
        if (timer) clearTimeout(timer);
        reject(e);
      });
      req.end(payload);
    });
  }

  private async ok(
    method: string,
    path: string,
    body?: unknown,
    accept: number[] = [200, 201, 204],
    timeoutMs?: number
  ): Promise<Reply> {
    const r = await this.request(method, path, body, {}, timeoutMs);
    if (!accept.includes(r.status))
      throw new DockerError(`${method} ${path.split('?')[0]}: ${errorText(r)}`, r.status);
    return r;
  }

  async inspectImage(nameOrId: string): Promise<ImageInfo | null> {
    const r = await this.ok(
      'GET',
      `/images/${encodeURIComponent(nameOrId)}/json`,
      undefined,
      [200, 404]
    );
    if (r.status === 404) return null;
    const j = JSON.parse(r.body.toString()) as {
      Id: string;
      RepoDigests?: string[] | null;
      RepoTags?: string[] | null;
    };
    return { id: j.Id, repoDigests: j.RepoDigests ?? [], repoTags: j.RepoTags ?? [] };
  }

  async pullImage(ref: string): Promise<void> {
    const login = await this.registryAuth(ref);
    try {
      await this.pull(ref, login?.header ?? null);
    } catch (e) {
      // a registry may echo the login back in its error: it never leaves this function
      if (!login || !(e instanceof DockerError)) throw e;
      throw new DockerError(scrubSecrets(e.message, login.secrets), e.status);
    }
  }

  private async pull(ref: string, auth: string | null): Promise<void> {
    const r = await this.request(
      'POST',
      `/images/create?fromImage=${encodeURIComponent(ref)}`,
      undefined,
      auth ? { 'x-registry-auth': auth } : {},
      this.pullTimeoutMs
    );
    if (r.status !== 200) throw new DockerError(`pull ${ref}: ${errorText(r)}`, r.status);
    // the pull streams progress as JSON lines; a failure after the 200 comes as an `error` line
    for (const line of r.body.toString().split('\n')) {
      if (!line.trim()) continue;
      try {
        const e = (JSON.parse(line) as { error?: string }).error;
        if (e) throw new DockerError(`pull ${ref}: ${e}`);
      } catch (err) {
        if (err instanceof DockerError) throw err;
      }
    }
  }

  /**
   * The login this machine already has (`docker login` writes `config.json`): only inline `auths` entries are read,
   * not credential helpers. The credential goes to the Docker daemon in the pull request and nowhere else.
   */
  private async registryAuth(ref: string): Promise<{ header: string; secrets: string[] } | null> {
    let cfg: { auths?: Record<string, { auth?: string }> };
    try {
      cfg = JSON.parse(
        await readFile(join(this.dockerConfigDir, 'config.json'), 'utf8')
      ) as typeof cfg;
    } catch {
      return null;
    }
    const first = ref.split('/')[0] ?? '';
    const host =
      first.includes('.') || first.includes(':') || first === 'localhost' ? first : 'docker.io';
    const entry = Object.entries(cfg.auths ?? {}).find(([k]) => {
      const h = k.replace(/^https?:\/\//, '').replace(/\/.*$/, '');
      return h === host || (host === 'docker.io' && (h === 'index.docker.io' || h === 'docker.io'));
    })?.[1];
    if (!entry?.auth) return null;
    const [username, ...rest] = Buffer.from(entry.auth, 'base64').toString().split(':');
    if (!username || !rest.length) return null;
    // base64url WITH its `=` padding, as the Docker CLI sends it: the daemon decodes with Go's padded URL decoder,
    // which drops an unpadded last group, so the JSON breaks and the pull silently goes out without credentials
    const password = rest.join(':');
    const header = Buffer.from(JSON.stringify({ username, password }))
      .toString('base64')
      .replace(/\+/g, '-')
      .replace(/\//g, '_');
    return { header, secrets: [password, entry.auth, header, `${username}:${password}`] };
  }

  async volumeExists(name: string): Promise<boolean> {
    const r = await this.ok('GET', `/volumes/${encodeURIComponent(name)}`, undefined, [200, 404]);
    return r.status === 200;
  }

  async createVolume(name: string, labels: Record<string, string>): Promise<void> {
    await this.ok('POST', '/volumes/create', { Name: name, Labels: labels });
  }

  async listVolumes(labels: Record<string, string>): Promise<string[]> {
    const filters = JSON.stringify({ label: Object.entries(labels).map(([k, v]) => `${k}=${v}`) });
    const r = await this.ok('GET', `/volumes?filters=${encodeURIComponent(filters)}`);
    const j = JSON.parse(r.body.toString()) as { Volumes?: Array<{ Name: string }> | null };
    return (j.Volumes ?? []).map((v) => v.Name);
  }

  async removeVolume(name: string): Promise<void> {
    await this.ok(
      'DELETE',
      `/volumes/${encodeURIComponent(name)}?force=true`,
      undefined,
      [200, 204, 404]
    );
  }

  async createContainer(req: ContainerRequest): Promise<string> {
    const body = {
      Image: req.image,
      Env: Object.entries(req.env).map(([k, v]) => `${k}=${v}`),
      Labels: req.labels,
      Tty: false,
      OpenStdin: false,
      HostConfig: {
        Memory: req.memoryMb * 1024 * 1024,
        // no swap beyond the memory limit: a run can't quietly use more than it was given
        MemorySwap: req.memoryMb * 1024 * 1024,
        PidsLimit: req.pidsLimit,
        ...(req.cpus ? { NanoCpus: Math.round(req.cpus * 1e9) } : {}),
        // the daemon keeps a container's output on disk: bound it, a chatty Actor must not fill the machine
        LogConfig: { Type: 'json-file', Config: { 'max-size': '10m', 'max-file': '2' } },
        CapDrop: ['ALL'],
        // runner-owned: no-new-privileges is always set, whatever the spec lists (the root fs stays writable: Actors write outside their volumes)
        SecurityOpt: Array.from(new Set(['no-new-privileges', ...(req.securityOpt ?? [])])),
        Privileged: false,
        AutoRemove: false,
        ...(req.networkMode ? { NetworkMode: req.networkMode } : {}),
        ...(req.pidMode !== undefined ? { PidMode: req.pidMode } : {}),
        ...(req.ipcMode !== undefined ? { IpcMode: req.ipcMode } : {}),
        Mounts: req.mounts.map((m) =>
          m.type === 'volume'
            ? {
                Type: 'volume',
                Source: m.source,
                Target: m.target,
                VolumeOptions: { NoCopy: false },
              }
            : { Type: 'tmpfs', Target: m.target }
        ),
      },
    };
    const r = await this.ok(
      'POST',
      `/containers/create?name=${encodeURIComponent(req.name)}`,
      body
    );
    return (JSON.parse(r.body.toString()) as { Id: string }).Id;
  }

  async startContainer(id: string): Promise<void> {
    await this.ok('POST', `/containers/${id}/start`, undefined, [204, 304]);
  }

  async stopContainer(id: string, graceSecs: number): Promise<void> {
    await this.ok('POST', `/containers/${id}/stop?t=${graceSecs}`, undefined, [204, 304, 404]);
  }

  async killContainer(id: string): Promise<void> {
    // 409: it is not running any more; 404: it is gone. Either way there is nothing left to kill.
    await this.ok('POST', `/containers/${id}/kill`, undefined, [204, 404, 409]);
  }

  async waitContainer(id: string): Promise<number> {
    const r = await this.ok(
      'POST',
      `/containers/${id}/wait?condition=not-running`,
      undefined,
      [200, 201, 204],
      0
    );
    return (JSON.parse(r.body.toString()) as { StatusCode: number }).StatusCode;
  }

  async inspectContainer(id: string): Promise<ContainerInfo | null> {
    const r = await this.ok('GET', `/containers/${id}/json`, undefined, [200, 404]);
    if (r.status === 404) return null;
    const j = JSON.parse(r.body.toString()) as InspectJson;
    const env: Record<string, string> = {};
    for (const kv of j.Config?.Env ?? []) {
      const i = kv.indexOf('=');
      if (i > 0) env[kv.slice(0, i)] = kv.slice(i + 1);
    }
    const networks: Record<string, string> = {};
    for (const n of Object.values(j.NetworkSettings?.Networks ?? {}))
      if (n?.NetworkID) networks[n.NetworkID] = n.IPAddress ?? '';
    return {
      id: j.Id,
      name: j.Name.replace(/^\//, ''),
      labels: j.Config?.Labels ?? {},
      env,
      networks,
      running: j.State.Running,
      // a container that was created and never started reports exit code 0, which is not an outcome
      started: !!j.State.StartedAt && !j.State.StartedAt.startsWith('0001-'),
      exitCode: j.State.Running ? null : j.State.ExitCode,
      oomKilled: !!j.State.OOMKilled,
    };
  }

  async removeContainer(id: string): Promise<void> {
    await this.ok('DELETE', `/containers/${id}?force=true&v=true`, undefined, [204, 404]);
  }

  followLogs(
    id: string,
    onChunk: (stream: LogStream, data: Buffer) => void,
    since = 0
  ): Promise<void> {
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          socketPath: this.socketPath,
          method: 'GET',
          path: `/containers/${id}/logs?follow=1&stdout=1&stderr=1&since=${since}`,
        },
        (res) => {
          if (res.statusCode !== 200) {
            res.resume();
            reject(new DockerError(`logs: HTTP ${res.statusCode}`, res.statusCode));
            return;
          }
          const demux = new LogDemux(onChunk);
          res.on('data', (c: Buffer) => demux.push(c));
          res.on('end', () => {
            demux.flush();
            resolve();
          });
          res.on('error', reject);
        }
      );
      req.on('error', reject);
      req.end();
    });
  }

  async listContainers(labels: Record<string, string>): Promise<ContainerInfo[]> {
    const filters = JSON.stringify({ label: Object.entries(labels).map(([k, v]) => `${k}=${v}`) });
    const r = await this.ok('GET', `/containers/json?all=1&filters=${encodeURIComponent(filters)}`);
    const rows = JSON.parse(r.body.toString()) as Array<{
      Id: string;
      Names: string[];
      Labels: Record<string, string>;
      State: string;
    }>;
    const out: ContainerInfo[] = [];
    for (const row of rows) {
      const info = await this.inspectContainer(row.Id);
      if (info) out.push(info);
    }
    return out;
  }

  async createNetwork(
    name: string,
    labels: Record<string, string>,
    subnet?: string
  ): Promise<string> {
    const r = await this.ok('POST', '/networks/create', {
      Name: name,
      Driver: 'bridge',
      // no default route and no NAT: only the containers on it can reach one another
      Internal: true,
      Attachable: false,
      EnableIPv6: false,
      CheckDuplicate: true,
      Labels: labels,
      Options: { 'com.docker.network.bridge.enable_icc': 'true' },
      ...(subnet ? { IPAM: { Driver: 'default', Config: [{ Subnet: subnet }] } } : {}),
    });
    return (JSON.parse(r.body.toString()) as { Id: string }).Id;
  }

  async inspectNetwork(idOrName: string): Promise<NetworkInfo | null> {
    const r = await this.ok(
      'GET',
      `/networks/${encodeURIComponent(idOrName)}`,
      undefined,
      [200, 404]
    );
    if (r.status === 404) return null;
    const j = JSON.parse(r.body.toString()) as NetworkJson;
    const v4 = (j.IPAM?.Config ?? []).find((c) => c.Subnet && !c.Subnet.includes(':'));
    const containers: Record<string, string> = {};
    for (const [id, c] of Object.entries(j.Containers ?? {}))
      containers[id] = (c.IPv4Address ?? '').replace(/\/\d+$/, '');
    return {
      id: j.Id,
      name: j.Name,
      labels: j.Labels ?? {},
      subnet: v4?.Subnet ?? null,
      gateway: v4?.Gateway ?? null,
      containers,
    };
  }

  async listSubnets(): Promise<string[]> {
    const r = await this.ok('GET', '/networks');
    const rows = JSON.parse(r.body.toString()) as NetworkJson[];
    return rows.flatMap((n) =>
      (n.IPAM?.Config ?? []).map((c) => c.Subnet ?? '').filter((s) => s && !s.includes(':'))
    );
  }

  async listNetworks(labels: Record<string, string>): Promise<string[]> {
    const filters = JSON.stringify({ label: Object.entries(labels).map(([k, v]) => `${k}=${v}`) });
    const r = await this.ok('GET', `/networks?filters=${encodeURIComponent(filters)}`);
    return (JSON.parse(r.body.toString()) as Array<{ Id: string }>).map((n) => n.Id);
  }

  async connectNetwork(network: string, container: string, ipv4?: string): Promise<void> {
    await this.ok('POST', `/networks/${encodeURIComponent(network)}/connect`, {
      Container: container,
      ...(ipv4 ? { EndpointConfig: { IPAMConfig: { IPv4Address: ipv4 } } } : {}),
    });
  }

  async disconnectNetwork(network: string, container: string): Promise<void> {
    const r = await this.request('POST', `/networks/${encodeURIComponent(network)}/disconnect`, {
      Container: container,
      Force: true,
    });
    if (r.status === 200 || r.status === 204 || r.status === 404) return;
    // the daemon answers "is not connected to network" with a 403 or 500, depending on the version
    if (/not connected/i.test(errorText(r))) return;
    throw new DockerError(`POST /networks/disconnect: ${errorText(r)}`, r.status);
  }

  async removeNetwork(idOrName: string): Promise<void> {
    await this.ok(
      'DELETE',
      `/networks/${encodeURIComponent(idOrName)}`,
      undefined,
      [200, 204, 404]
    );
  }
}

interface InspectJson {
  Id: string;
  Name: string;
  Config?: { Labels?: Record<string, string>; Env?: string[] | null };
  State: { Running: boolean; ExitCode: number; OOMKilled?: boolean; StartedAt?: string };
  NetworkSettings?: {
    Networks?: Record<string, { NetworkID?: string; IPAddress?: string } | null> | null;
  };
}

interface NetworkJson {
  Id: string;
  Name: string;
  Labels?: Record<string, string> | null;
  IPAM?: { Config?: Array<{ Subnet?: string; Gateway?: string }> | null };
  Containers?: Record<string, { IPv4Address?: string }> | null;
}

function errorText(r: Reply): string {
  try {
    const m = (JSON.parse(r.body.toString()) as { message?: string }).message;
    if (m) return `${r.status} ${m}`;
  } catch {
    // not JSON
  }
  return `HTTP ${r.status}`;
}

/** Splits Docker's multiplexed log stream (8-byte header: stream, 0, 0, 0, big-endian size) into stdout and stderr. */
export class LogDemux {
  private buf: Buffer = Buffer.alloc(0);
  constructor(private readonly out: (stream: LogStream, data: Buffer) => void) {}
  push(chunk: Buffer): void {
    this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : chunk;
    while (this.buf.length >= 8) {
      const size = this.buf.readUInt32BE(4);
      if (this.buf.length < 8 + size) break;
      const kind = this.buf[0];
      const data = this.buf.subarray(8, 8 + size);
      this.buf = this.buf.subarray(8 + size);
      if (kind === 1 || kind === 2) this.out(kind === 1 ? 'stdout' : 'stderr', Buffer.from(data));
    }
  }
  flush(): void {
    this.buf = Buffer.alloc(0);
  }
}
