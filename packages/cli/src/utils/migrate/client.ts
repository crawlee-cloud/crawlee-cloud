/**
 * A small fetch-based client for the Apify v2 API, read-only on purpose:
 * it only ever issues GET requests. The CLI has no apify-client dependency.
 *
 * Errors never include the token: the Authorization header is the only place
 * it is used, and error messages are built from the URL without credentials.
 */

export class MigrateApiError extends Error {
  constructor(
    message: string,
    readonly status?: number
  ) {
    super(message);
    this.name = 'MigrateApiError';
  }
}

export interface ListPage<T> {
  items: T[];
  total?: number;
}

export interface ApiClientOptions {
  baseUrl: string;
  token: string;
  /** Items per list request. */
  pageSize?: number;
  /** Per-request timeout in ms. */
  timeoutMs?: number;
}

export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** Throws a fixed message (never echoing the URL) unless it is a plain http(s) base URL. */
export function assertSafeBaseUrl(url: string): void {
  let u: URL;
  try {
    u = new URL(url.trim());
  } catch {
    throw new MigrateApiError('Invalid API URL: it must be an http(s) URL');
  }
  if (
    (u.protocol !== 'http:' && u.protocol !== 'https:') ||
    u.username ||
    u.password ||
    u.search ||
    u.hash
  ) {
    throw new MigrateApiError(
      'Invalid API URL: it must be an http(s) URL without credentials, query or hash'
    );
  }
}

/** The URL without userinfo, query or hash, safe to show in messages. */
export function displayUrl(url: string): string {
  try {
    const u = new URL(url);
    u.username = '';
    u.password = '';
    u.search = '';
    u.hash = '';
    return u.toString().replace(/\/+$/, '');
  } catch {
    return '(invalid URL)';
  }
}

const MAX_PAGES = 100_000;

export class ApifyApiClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly pageSize: number;
  private readonly timeoutMs: number;

  constructor(opts: ApiClientOptions) {
    assertSafeBaseUrl(opts.baseUrl);
    this.baseUrl = displayUrl(normalizeBaseUrl(opts.baseUrl));
    this.token = opts.token;
    this.pageSize = opts.pageSize ?? 1000;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
  }

  /** GET a path, returning the parsed JSON body. Throws MigrateApiError. */
  async get(path: string, authenticated = true): Promise<unknown> {
    const url = `${this.baseUrl}${path}`;
    let res: Response;
    try {
      res = await fetch(url, {
        method: 'GET',
        headers: {
          Accept: 'application/json',
          ...(authenticated && this.token ? { Authorization: `Bearer ${this.token}` } : {}),
        },
        redirect: 'manual',
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (err) {
      // Only the error's name and code: its message can carry URLs or headers.
      const e = err as { name?: string; cause?: { code?: string } };
      const detail = [e.name, e.cause?.code].filter(Boolean).join(' ') || 'error';
      throw new MigrateApiError(
        scrub(`Cannot reach ${displayUrl(this.baseUrl)} (${detail})`, this.token)
      );
    }
    if (res.status >= 300 && res.status < 400) {
      throw new MigrateApiError(
        `${displayUrl(this.baseUrl)} redirected to another location; update the URL`,
        res.status
      );
    }
    if (!res.ok) {
      throw new MigrateApiError(
        `GET ${path.split('?')[0]} on ${displayUrl(this.baseUrl)} failed with HTTP ${res.status}`,
        res.status
      );
    }
    try {
      return await res.json();
    } catch {
      throw new MigrateApiError(
        `GET ${path.split('?')[0]} on ${displayUrl(this.baseUrl)} returned a body that is not JSON`,
        res.status
      );
    }
  }

  /** Every item of a list endpoint, following offset/limit pages. */
  async listAll<T = Record<string, unknown>>(path: string): Promise<T[]> {
    const all: T[] = [];
    let offset = 0;
    let pages = 0;
    const seen = new Set<string>();
    for (;;) {
      const sep = path.includes('?') ? '&' : '?';
      const body = (await this.get(`${path}${sep}offset=${offset}&limit=${this.pageSize}`)) as {
        data?: { items?: T[]; total?: number };
      } | null;
      const data = body?.data;
      const items = Array.isArray(data?.items) ? data.items : [];
      const fresh = items.filter((it) => {
        const k = JSON.stringify(it);
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      all.push(...fresh);
      offset += items.length;
      const total = typeof data?.total === 'number' ? data.total : undefined;
      // An empty page, or a page with nothing new (a server that ignores
      // offset), ends the list.
      if (fresh.length === 0) break;
      if (total !== undefined && offset >= total) break;
      // Without a total, only an empty page ends the list (a server may cap
      // the page size below what we asked for).
      if (++pages >= MAX_PAGES) {
        throw new MigrateApiError(`${path.split('?')[0]} did not end after ${MAX_PAGES} pages`);
      }
    }
    return all;
  }
}

/** Remove a token from free text. */
export function scrub(text: string, token: string): string {
  return token ? text.split(token).join('***') : text;
}
