/**
 * The preview of a private run's dataset: the first pushed items, kept in memory, and one PUT of them to the API the
 * runner enrolled with at the end of the run (the run's token dies with it). Best effort: a restarted runner sends
 * what it has seen since the restart, and a failure never changes the run's outcome.
 */

/** The API's limits for a preview body. */
export const PREVIEW_MAX_ITEMS = 100;
export const PREVIEW_MAX_BYTES = 128 * 1024;
export const PREVIEW_TIMEOUT_MS = 30_000;

export class PreviewCollector {
  private readonly kept: object[] = [];
  /** Bytes of `JSON.stringify(kept)`: the brackets, each item, and the commas between. */
  private bytes = 2;
  private full = false;

  /** Keeps items in order until one does not fit (count or size); nothing after that is kept. */
  add(items: readonly object[]): void {
    for (const it of items) {
      if (this.full) return;
      let n: number;
      try {
        n = Buffer.byteLength(JSON.stringify(it), 'utf8');
      } catch {
        this.full = true;
        return;
      }
      const total = this.bytes + n + (this.kept.length > 0 ? 1 : 0);
      if (this.kept.length >= PREVIEW_MAX_ITEMS || total > PREVIEW_MAX_BYTES) {
        this.full = true;
        return;
      }
      this.kept.push(it);
      this.bytes = total;
    }
  }

  items(): object[] {
    return this.kept.slice();
  }
}

export interface PreviewTarget {
  /** The runner's enrolled API origin: never an address from a spec. */
  apiUrl: string;
  datasetId: string;
  /** The run's own API token. */
  token: string;
  /** The runner's access headers. */
  accessHeaders: Record<string, string>;
  items: object[];
  fetch: typeof fetch;
  log: (m: string) => void;
}

/** One PUT; never throws. A failure is logged with its HTTP status only (or "no answer"). */
export async function uploadPreview(t: PreviewTarget): Promise<boolean> {
  const base = t.apiUrl.replace(/\/+$/, '');
  try {
    const res = await t.fetch(`${base}/x/datasets/${encodeURIComponent(t.datasetId)}/preview`, {
      method: 'PUT',
      headers: {
        ...t.accessHeaders,
        authorization: `Bearer ${t.token}`,
        'content-type': 'application/json',
      },
      body: JSON.stringify({ items: t.items }),
      redirect: 'error',
      signal: AbortSignal.timeout(PREVIEW_TIMEOUT_MS),
    });
    if (res.ok) return true;
    t.log(`dataset preview was not stored (HTTP ${res.status})`);
  } catch {
    // the error text could name the address or a header: only the fact is logged
    t.log('dataset preview was not stored (no answer)');
  }
  return false;
}
