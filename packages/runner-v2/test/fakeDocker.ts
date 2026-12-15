/** An in-memory Docker for the run manager's tests. Containers run until the test finishes them. */
import type {
  ContainerInfo,
  ContainerRequest,
  DockerEngine,
  ImageInfo,
  LogStream,
} from '../src/docker.js';

interface FakeContainer {
  id: string;
  req: ContainerRequest;
  running: boolean;
  exitCode: number | null;
  oomKilled: boolean;
  waiters: Array<(code: number) => void>;
  followers: Array<{ onChunk: (s: LogStream, d: Buffer) => void; end: () => void }>;
  backlog: Array<[LogStream, Buffer]>;
}

export class FakeDocker implements DockerEngine {
  /** Every call, in order, as `name arg`. */
  calls: string[] = [];
  images = new Map<string, ImageInfo>();
  volumes = new Map<string, Record<string, string>>();
  containers = new Map<string, FakeContainer>();
  pullFails: string | null = null;
  /** What a pull leaves behind (repoDigests); null: nothing, as for a wrong digest. */
  pullResult: ((ref: string) => ImageInfo | null) | null = null;
  startFails: string | null = null;
  /** Finish a container the moment it starts. */
  autoExit: number | null = null;
  private n = 0;

  private log(s: string) {
    this.calls.push(s);
  }

  inspectImage(nameOrId: string): Promise<ImageInfo | null> {
    this.log(`inspectImage ${nameOrId}`);
    return Promise.resolve(this.images.get(nameOrId) ?? null);
  }

  pullImage(ref: string): Promise<void> {
    this.log(`pullImage ${ref}`);
    if (this.pullFails) return Promise.reject(new Error(this.pullFails));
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
    const c = this.get(id);
    c.running = true;
    if (this.autoExit !== null) setTimeout(() => this.finish(id, this.autoExit), 1);
    return Promise.resolve();
  }

  stopContainer(id: string, graceSecs: number): Promise<void> {
    this.log(`stopContainer ${id} ${graceSecs}`);
    this.finish(id, 143);
    return Promise.resolve();
  }
  killContainer(id: string): Promise<void> {
    this.log(`killContainer ${id}`);
    this.finish(id, 137);
    return Promise.resolve();
  }

  waitContainer(id: string): Promise<number> {
    const c = this.get(id);
    if (c.exitCode !== null) return Promise.resolve(c.exitCode);
    return new Promise((r) => c.waiters.push(r));
  }

  inspectContainer(id: string): Promise<ContainerInfo | null> {
    const c = this.containers.get(id);
    return Promise.resolve(c ? this.info(c) : null);
  }

  removeContainer(id: string): Promise<void> {
    this.log(`removeContainer ${id}`);
    this.containers.delete(id);
    return Promise.resolve();
  }

  followLogs(id: string, onChunk: (s: LogStream, d: Buffer) => void): Promise<void> {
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
      exitCode: c.exitCode,
      oomKilled: c.oomKilled,
    };
  }
}
