/**
 * The record that a run's epoch is in segment mode, kept beside its seq file: `<dataDir>/uploads/<runId>-<epoch>.mode.json`
 * holding the dataset id. A container label alone is not proof (an image can bake one in), so a restarted runner
 * takes segment mode back only when this file exists and names the dataset the label names. Written like the seq
 * file: under a temporary name, fsynced, renamed, the directory fsynced.
 */
import path from 'node:path';
import { assertFileId, nodeSeqOps, type SeqStoreOps } from './seqStore.js';

export type ModeRead =
  | { kind: 'missing' }
  | { kind: 'unreadable' }
  | { kind: 'found'; datasetId: string };

export class ModeStore {
  private readonly file: string;

  constructor(
    dataDir: string,
    runId: string,
    epoch: number,
    private readonly ops: SeqStoreOps = nodeSeqOps
  ) {
    assertFileId(runId, epoch);
    this.file = path.join(dataDir, 'uploads', `${runId}-${epoch}.mode.json`);
  }

  async write(datasetId: string): Promise<void> {
    const tmp = `${this.file}.tmp`;
    const dir = path.dirname(this.file);
    try {
      await this.ops.mkdir(dir);
      await this.ops.writeFile(tmp, JSON.stringify({ datasetId }));
      await this.ops.fsync(tmp);
      await this.ops.rename(tmp, this.file);
      await this.ops.fsyncDir(dir);
    } catch (e) {
      // a record that may not be durable must not stand: the run goes to the API, so no record may say otherwise
      await this.remove().catch(() => {});
      throw e;
    }
  }

  async read(): Promise<ModeRead> {
    try {
      const raw = await this.ops.readFile(this.file);
      if (raw === null) return { kind: 'missing' };
      const v = (JSON.parse(raw) as { datasetId?: unknown }).datasetId;
      return typeof v === 'string' ? { kind: 'found', datasetId: v } : { kind: 'unreadable' };
    } catch {
      return { kind: 'unreadable' };
    }
  }

  async remove(): Promise<void> {
    await this.ops.rm(this.file);
    await this.ops.rm(`${this.file}.tmp`);
  }
}

/**
 * The record of a run epoch's storage mode (`linked` or `private`), kept beside the mode record:
 * `<dataDir>/uploads/<runId>-<epoch>.storage.json` holding `{ "storage": ... }`. A restarted runner trusts the
 * container's storage label only where this record agrees (see `restoredStorage` in the run manager).
 */
export class StorageModeStore {
  private readonly file: string;

  constructor(
    dataDir: string,
    runId: string,
    epoch: number,
    private readonly ops: SeqStoreOps = nodeSeqOps
  ) {
    assertFileId(runId, epoch);
    this.file = path.join(dataDir, 'uploads', `${runId}-${epoch}.storage.json`);
  }

  async write(storage: string): Promise<void> {
    const tmp = `${this.file}.tmp`;
    const dir = path.dirname(this.file);
    try {
      await this.ops.mkdir(dir);
      await this.ops.writeFile(tmp, JSON.stringify({ storage }));
      await this.ops.fsync(tmp);
      await this.ops.rename(tmp, this.file);
      await this.ops.fsyncDir(dir);
    } catch (e) {
      await this.remove().catch(() => {});
      throw e;
    }
  }

  /** The recorded mode, 'missing' when there is no record, 'unreadable' when there is one that cannot be read. */
  async read(): Promise<string> {
    try {
      const raw = await this.ops.readFile(this.file);
      if (raw === null) return 'missing';
      const v = (JSON.parse(raw) as { storage?: unknown }).storage;
      // only a mode a runner ever writes counts: anything else is as good as unreadable (private)
      return v === 'linked' || v === 'private' ? v : 'unreadable';
    } catch {
      return 'unreadable';
    }
  }

  async remove(): Promise<void> {
    await this.ops.rm(this.file);
    await this.ops.rm(`${this.file}.tmp`);
  }
}
