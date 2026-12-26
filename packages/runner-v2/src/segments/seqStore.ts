/**
 * The write-ahead seq counter of one run and epoch. A host refuses any seq at or below the highest it granted, and a
 * refusal never says what that mark is, so a runner must never send a seq twice, not even after a restart: the
 * counter is on disk (written and fsynced under a temporary name, renamed over the seq file, the directory fsynced) before the frame that carries it goes out.
 */
import { open, mkdir, readFile, rename, rm } from 'node:fs/promises';
import path from 'node:path';
import { MAX_SEGMENT_SEQ, PLAIN_ID_RE } from '@crawlee-cloud/runner-protocol';

const FILE_ID = PLAIN_ID_RE;

/**
 * The run id and epoch go into a file name under the data dir: only a plain identifier and a non-negative integer
 * may, so nothing can name a path outside it.
 */
export function assertFileId(runId: string, epoch: number): void {
  if (typeof runId !== 'string' || !FILE_ID.test(runId))
    throw new Error('the run id is not a plain identifier');
  if (!Number.isSafeInteger(epoch) || epoch < 0)
    throw new Error('the epoch is not a non-negative integer');
}

export interface SeqStoreOps {
  mkdir(dir: string): Promise<void>;
  readFile(file: string): Promise<string | null>;
  writeFile(file: string, data: string): Promise<void>;
  fsync(file: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** Flush a directory entry, so a rename in it survives a crash. */
  fsyncDir(dir: string): Promise<void>;
  rm(file: string): Promise<void>;
}

export const nodeSeqOps: SeqStoreOps = {
  mkdir: async (dir) => {
    await mkdir(dir, { recursive: true });
  },
  readFile: async (file) => {
    try {
      return await readFile(file, 'utf8');
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  },
  writeFile: async (file, data) => {
    const fh = await open(file, 'w', 0o600);
    try {
      await fh.writeFile(data);
    } finally {
      await fh.close();
    }
  },
  fsync: async (file) => {
    const fh = await open(file, 'r+');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  },
  rename: (from, to) => rename(from, to),
  fsyncDir: async (dir) => {
    // a directory cannot be opened on Windows, where a rename is durable without this
    if (process.platform === 'win32') return;
    const fh = await open(dir, 'r');
    try {
      await fh.sync();
    } finally {
      await fh.close();
    }
  },
  rm: (file) => rm(file, { force: true }),
};

export class SeqExhausted extends Error {}

export class SeqStore {
  private last: number | null = null;
  private step = 1;
  private doubleNext = false;
  private loaded = false;
  private readonly file: string;

  constructor(
    dataDir: string,
    runId: string,
    epoch: number,
    private readonly ops: SeqStoreOps = nodeSeqOps,
    private readonly now: () => number = Date.now
  ) {
    assertFileId(runId, epoch);
    this.file = path.join(dataDir, 'uploads', `${runId}-${epoch}.json`);
  }

  private async load(): Promise<void> {
    if (this.loaded) return;
    try {
      const raw = await this.ops.readFile(this.file);
      if (raw !== null) {
        const v = (JSON.parse(raw) as { seq?: unknown }).seq;
        if (typeof v === 'number' && Number.isSafeInteger(v) && v >= 0) this.last = v;
      }
    } catch {
      // unreadable counts as missing: the seed is the clock in seconds, and if the host's mark is above it the doubling
      // step after each stale_seq walks past it
    }
    this.loaded = true;
  }

  /**
   * A seq strictly above every one this store ever returned. The first without a file is the clock in seconds. After a
   * `stale_seq` the step doubles (1, 2, 4, ...), so a lost high mark is passed in about 34 refusals at most; a grant
   * resets it. Throws `SeqExhausted` past `MAX_SEGMENT_SEQ`.
   */
  async next(): Promise<number> {
    await this.load();
    const seq = this.last === null ? Math.floor(this.now() / 1000) : this.last + this.step;
    if (seq > MAX_SEGMENT_SEQ) throw new SeqExhausted('seq space exhausted');
    if (this.removed) throw new Error('seq store removed');
    const write = this.writeAhead(seq);
    this.inflight = write.catch(() => {});
    await write;
    this.last = seq;
    if (this.doubleNext) this.step = Math.min(this.step * 2, 2 ** 34);
    this.doubleNext = false;
    return seq;
  }

  private removed = false;
  private inflight: Promise<void> = Promise.resolve();

  private async writeAhead(seq: number): Promise<void> {
    // write-ahead: the new value is on disk, file and directory entry, before the caller sends it
    const tmp = `${this.file}.tmp`;
    const dir = path.dirname(this.file);
    await this.ops.mkdir(dir);
    await this.ops.writeFile(tmp, JSON.stringify({ seq }));
    await this.ops.fsync(tmp);
    await this.ops.rename(tmp, this.file);
    await this.ops.fsyncDir(dir);
  }

  /** A `stale_seq` came back: the next step is twice as long. */
  escalate(): void {
    this.doubleNext = true;
  }

  /** A grant came back: the mark is below us again. */
  settle(): void {
    this.step = 1;
    this.doubleNext = false;
  }

  /** The run is forgotten. */
  async remove(): Promise<void> {
    // a write-ahead still in flight finishes first, so its rename cannot bring the file back; later ones are refused
    this.removed = true;
    await this.inflight;
    await this.ops.rm(this.file);
    await this.ops.rm(`${this.file}.tmp`);
  }
}
