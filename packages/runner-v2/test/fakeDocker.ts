/** An in-memory Docker for the run manager's tests. Containers run until the test finishes them. */
import {
  DockerError,
  type ContainerInfo,
  type ContainerRequest,
  type DockerEngine,
  type ImageInfo,
  type LogStream,
  type NetworkInfo,
} from '../src/docker.js';

interface FakeNetwork {
  id: string;
  name: string;
  labels: Record<string, string>;
  subnet: string;
  gateway: string;
  /** container id -> its address ('' until the container starts, as on the daemon). */
  members: Map<string, string>;
  next: number;
  /** Whether the subnet was asked for. The daemon refuses a requested address on a network that has none. */
  userSubnet: boolean;
}

interface FakeContainer {
  id: string;
  req: ContainerRequest;
  /** False for a container that was created and never started. */
  started: boolean;
  running: boolean;
  exitCode: number | null;
  oomKilled: boolean;
  waiters: Array<(code: number) => void>;
  followers: Array<{ onChunk: (s: LogStream, d: Buffer) => void; end: () => void }>;
  backlog: Array<[LogStream, Buffer]>;
}

/** Whether two /24s (or this fake's other subnets) are the same range. */
function overlapping(a: string, b: string): boolean {
  return a.replace(/\.\d+\/\d+$/, '') === b.replace(/\.\d+\/\d+$/, '');
}

export class FakeDocker implements DockerEngine {
  /** Every call, in order, as `name arg`. */
  calls: string[] = [];
  images = new Map<string, ImageInfo>();
  volumes = new Map<string, Record<string, string>>();
  containers = new Map<string, FakeContainer>();
  pullFails: string | null = null;
  /** The HTTP status a failing pull carries (as a DockerError), when the daemon answered. */
  pullFailStatus: number | null = null;
  /** What a pull leaves behind (repoDigests); null: nothing, as for a wrong digest. */
  pullResult: ((ref: string) => ImageInfo | null) | null = null;
  startFails: string | null = null;
  /** Finish a container the moment it starts. */
  autoExit: number | null = null;
  /** Finish a container within its start, before anyone can look at it (it never shows an address). */
  exitAtStart: number | null = null;
  networks = new Map<string, FakeNetwork>();
  createNetworkFails: string | null = null;
  /** Containers that are not the fake's own (the runner's own container, in container mode). */
  external = new Map<string, { name: string; env?: Record<string, string> }>();
  private n = 0;
  private nets = 0;

  private log(s: string) {
    this.calls.push(s);
  }

  inspectImage(nameOrId: string): Promise<ImageInfo | null> {
    this.log(`inspectImage ${nameOrId}`);
    return Promise.resolve(this.images.get(nameOrId) ?? null);
  }

  pullImage(ref: string): Promise<void> {
    this.log(`pullImage ${ref}`);
    if (this.pullFails)
      return Promise.reject(
        this.pullFailStatus === null
          ? new Error(this.pullFails)
          : new DockerError(this.pullFails, this.pullFailStatus)
      );
    const made = this.pullResult?.(ref);
    if (made) this.images.set(ref, made);
    return Promise.resolve();
  }

  volumeExists(name: string): Promise<boolean> {
    return Promise.resolve(this.volumes.has(name));
  }
  createVolume(name: string, labels: Record<string, string>): Promise<void> {
    this.log(`createVolume ${name}`);
    this.volumes.set(name, labels);
    return Promise.resolve();
  }
  removeVolume(name: string): Promise<void> {
    this.log(`removeVolume ${name}`);
    this.volumes.delete(name);
    return Promise.resolve();
  }

  createContainer(req: ContainerRequest): Promise<string> {
    this.log(`createContainer ${req.name}`);
    const id = `c${++this.n}`;
    this.containers.set(id, {
      id,
      req,
      started: false,
      running: false,
      exitCode: null,
      oomKilled: false,
      waiters: [],
      followers: [],
      backlog: [],
    });
    return Promise.resolve(id);
  }

  startContainer(id: string): Promise<void> {
    this.log(`startContainer ${id}`);
    if (this.startFails) return Promise.reject(new Error(this.startFails));
    const c = this.containers.get(id);
    if (!c) return Promise.reject(new Error(`404 no such container ${id}`));
    c.started = true;
    c.running = true;
    // a restart: the earlier exit no longer counts
    c.exitCode = null;
    c.oomKilled = false;
    // the daemon gives a container its address on each network when it starts
    for (const net of this.networks.values())
      if (net.members.get(id) === '') net.members.set(id, this.addr(net));
    if (this.autoExit !== null) setTimeout(() => this.finish(id, this.autoExit), 1);
    if (this.exitAtStart !== null) this.finish(id, this.exitAtStart);
    return Promise.resolve();
  }

  // as on the real daemon, stopping or killing a container that never started changes nothing (304 / 409)
  stopContainer(id: string, graceSecs: number): Promise<void> {
    this.log(`stopContainer ${id} ${graceSecs}`);
    if (this.containers.get(id)?.started) this.finish(id, 143);
    return Promise.resolve();
  }
  killContainer(id: string): Promise<void> {
    this.log(`killContainer ${id}`);
    if (this.containers.get(id)?.started) this.finish(id, 137);
    return Promise.resolve();
  }

  waitContainer(id: string): Promise<number> {
    const c = this.containers.get(id);
    if (!c) return Promise.reject(new Error(`404 no such container ${id}`));
    if (c.exitCode !== null) return Promise.resolve(c.exitCode);
    // the real daemon answers a wait on a created container at once, with 0
    if (!c.started) return Promise.resolve(0);
    return new Promise((r) => c.waiters.push(r));
  }

  inspectContainer(id: string): Promise<ContainerInfo | null> {
    const c = this.containers.get(id);
    if (c) return Promise.resolve(this.info(c));
    const ext = this.externalId(id);
    if (!ext) return Promise.resolve(null);
    const e = this.external.get(ext);
    return Promise.resolve({
      id: ext,
      name: e?.name ?? ext,
      labels: {},
      running: true,
      started: true,
      exitCode: null,
      oomKilled: false,
      env: e?.env ?? {},
      networks: this.networksOf(ext),
    });
  }

  private networksOf(id: string): Record<string, string> {
    const out: Record<string, string> = {};
    for (const n of this.networks.values()) {
      const ip = n.members.get(id);
      if (ip !== undefined) out[n.id] = ip;
    }
    return out;
  }

  removeContainer(id: string): Promise<void> {
    this.log(`removeContainer ${id}`);
    if (this.containers.get(id)?.running) this.finish(id, 137); // a forced removal kills it
    this.containers.delete(id);
    for (const net of this.networks.values()) net.members.delete(id);
    return Promise.resolve();
  }

  /** The `since` of every followLogs call. */
  sinces: Array<number | undefined> = [];
  followLogs(
    id: string,
    onChunk: (s: LogStream, d: Buffer) => void,
    since?: number
  ): Promise<void> {
    this.sinces.push(since);
    const c = this.get(id);
    for (const [s, d] of c.backlog) onChunk(s, d);
    c.backlog = [];
    if (c.exitCode !== null) return Promise.resolve();
    return new Promise((end) => c.followers.push({ onChunk, end }));
  }

  listContainers(labels: Record<string, string>): Promise<ContainerInfo[]> {
    return Promise.resolve(
      [...this.containers.values()]
        .filter((c) => Object.entries(labels).every(([k, v]) => c.req.labels[k] === v))
        .map((c) => this.info(c))
    );
  }

  listVolumes(labels: Record<string, string>): Promise<string[]> {
    return Promise.resolve(
      [...this.volumes.entries()]
        .filter(([, l]) => Object.entries(labels).every(([k, v]) => l[k] === v))
        .map(([n]) => n)
    );
  }

  createNetwork(name: string, labels: Record<string, string>, subnet?: string): Promise<string> {
    this.log(`createNetwork ${name}${subnet ? ` ${subnet}` : ''}`);
    if (this.createNetworkFails) return Promise.reject(new Error(this.createNetworkFails));
    // as the daemon (409)
    if ([...this.networks.values()].some((n) => n.name === name))
      return Promise.reject(
        new Error(`(HTTP code 409) unexpected - network with name ${name} already exists`)
      );
    // as the daemon: a subnet that overlaps another network's is refused (this fake only knows /24s)
    if (subnet && [...this.networks.values()].some((n) => overlapping(n.subnet, subnet)))
      return Promise.reject(
        new Error('(HTTP code 403) Pool overlaps with other one on this address space')
      );
    const k = ++this.nets;
    const id = `n${k}`;
    this.networks.set(id, {
      id,
      name,
      labels,
      subnet: subnet ?? `172.30.${k}.0/24`,
      gateway: subnet ? subnet.replace(/0\/24$/, '1') : `172.30.${k}.1`,
      members: new Map(),
      next: 2,
      userSubnet: Boolean(subnet),
    });
    return Promise.resolve(id);
  }

  inspectNetwork(idOrName: string): Promise<NetworkInfo | null> {
    const n = this.net(idOrName);
    if (!n) return Promise.resolve(null);
    return Promise.resolve({
      id: n.id,
      name: n.name,
      labels: n.labels,
      subnet: n.subnet,
      gateway: n.gateway,
      containers: Object.fromEntries([...n.members].filter(([, ip]) => ip)),
    });
  }

  listSubnets(): Promise<string[]> {
    return Promise.resolve([...this.networks.values()].map((n) => n.subnet));
  }

  listNetworks(labels: Record<string, string>): Promise<string[]> {
    return Promise.resolve(
      [...this.networks.values()]
        .filter((n) => Object.entries(labels).every(([k, v]) => n.labels[k] === v))
        .map((n) => n.id)
    );
  }

  connectNetwork(network: string, container: string, ipv4?: string): Promise<void> {
    this.log(`connectNetwork ${network} ${container}${ipv4 ? ` ${ipv4}` : ''}`);
    const n = this.net(network);
    if (!n) return Promise.reject(new Error(`404 no such network ${network}`));
    const c = this.containers.get(container);
    const ext = this.externalId(container);
    if (!c && !ext) return Promise.reject(new Error(`404 no such container ${container}`));
    const id = c?.id ?? ext;
    if (n.members.has(id)) return Promise.reject(new Error('403 endpoint already exists'));
    // moby: "user specified IP address is supported only when connecting to networks with user configured subnets"
    if (ipv4 && !n.userSubnet)
      return Promise.reject(
        new Error(
          '(HTTP code 403) user specified IP address is supported only when connecting to networks with user configured subnets'
        )
      );
    if (ipv4 && [...n.members.values()].includes(ipv4))
      return Promise.reject(new Error('403 Address already in use'));
    n.members.set(id, !c || c.running ? (ipv4 ?? this.addr(n)) : '');
    return Promise.resolve();
  }

  disconnectNetwork(network: string, container: string): Promise<void> {
    this.log(`disconnectNetwork ${network} ${container}`);
    const id = this.externalId(container) ?? container;
    this.net(network)?.members.delete(id);
    return Promise.resolve();
  }

  removeNetwork(idOrName: string): Promise<void> {
    this.log(`removeNetwork ${idOrName}`);
    const n = this.net(idOrName);
    if (!n) return Promise.resolve();
    if (n.members.size) return Promise.reject(new Error('403 network has active endpoints'));
    this.networks.delete(n.id);
    return Promise.resolve();
  }

  private net(idOrName: string): FakeNetwork | undefined {
    return (
      this.networks.get(idOrName) ?? [...this.networks.values()].find((n) => n.name === idOrName)
    );
  }

  private externalId(nameOrId: string): string | undefined {
    if (this.external.has(nameOrId)) return nameOrId;
    for (const [id, e] of this.external) if (e.name === nameOrId) return id;
    return undefined;
  }

  private addr(n: FakeNetwork): string {
    return n.subnet.replace(/0\/24$/, String(n.next++));
  }

  // ── test controls ──
  emit(id: string, stream: LogStream, text: string): void {
    const c = this.get(id);
    const d = Buffer.from(text);
    if (!c.followers.length) c.backlog.push([stream, d]);
    for (const f of c.followers) f.onChunk(stream, d);
  }

  finish(id: string, code: number, oom = false): void {
    const c = this.containers.get(id);
    if (!c || c.exitCode !== null) return;
    c.exitCode = code;
    c.running = false;
    c.oomKilled = oom;
    for (const w of c.waiters) w(code);
    for (const f of c.followers) f.end();
    c.waiters = [];
    c.followers = [];
  }

  /** The id of the only (or first) container. */
  get first(): string {
    return [...this.containers.keys()][0] as string;
  }

  private get(id: string): FakeContainer {
    const c = this.containers.get(id);
    if (!c) throw new Error(`no container ${id}`);
    return c;
  }

  private info(c: FakeContainer): ContainerInfo {
    return {
      id: c.id,
      name: c.req.name,
      labels: c.req.labels,
      running: c.running,
      started: c.started,
      // a created container reports exit code 0, as the daemon does
      exitCode: c.exitCode ?? (c.running ? null : 0),
      oomKilled: c.oomKilled,
      env: { ...c.req.env },
      // the daemon clears a stopped container's addresses
      networks: c.started && !c.running ? {} : this.networksOf(c.id),
    };
  }
}
