/** The seq file and the mode record: removal and failed writes. */
import { describe, expect, it } from 'vitest';
import { ModeStore } from '../src/segments/modeStore.js';
import { SeqStore, type SeqStoreOps } from '../src/segments/seqStore.js';

function ops(files = new Map<string, string>()): SeqStoreOps & { files: Map<string, string> } {
  return {
    files,
    mkdir: async () => {},
    readFile: async (f) => files.get(f) ?? null,
    writeFile: async (f, d) => {
      files.set(f, d);
    },
    fsync: async () => {},
    fsyncDir: async () => {},
    rename: async (a, b) => {
      files.set(b, files.get(a) ?? '');
      files.delete(a);
    },
    rm: async (f) => {
      files.delete(f);
    },
  };
}

describe('SeqStore.remove', () => {
  it('waits for a write in flight, so a late rename cannot bring the file back', async () => {
    const o = ops();
    let release: () => void = () => {};
    const gate = new Promise<void>((r) => (release = r));
    const slow = { ...o, rename: async (a: string, b: string) => (await gate, o.rename(a, b)) };
    const s = new SeqStore('/d', 'run1', 1, slow);
    const next = s.next();
    await new Promise((r) => setTimeout(r, 10));
    const removed = s.remove();
    release();
    await next;
    await removed;
    expect([...o.files.keys()]).toEqual([]);
  });

  it('refuses to write after it was removed', async () => {
    const o = ops();
    const s = new SeqStore('/d', 'run1', 1, o);
    await s.next();
    await s.remove();
    await expect(s.next()).rejects.toThrow();
    expect([...o.files.keys()]).toEqual([]);
  });
});

describe('ModeStore.write', () => {
  it('removes the record when a step after the rename fails', async () => {
    const o = ops();
    const m = new ModeStore('/d', 'run1', 1, {
      ...o,
      fsyncDir: async () => {
        throw new Error('EIO');
      },
    });
    await expect(m.write('ds1')).rejects.toThrow('EIO');
    expect([...o.files.keys()]).toEqual([]);
  });
});
