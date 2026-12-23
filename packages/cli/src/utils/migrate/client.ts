/**
 * A small fetch-based client for the Apify v2 API. `get`/`getBytes` only
 * read; `post`/`put` exist for the copy path alone (the dry run never calls
 * them). The CLI has no apify-client dependency.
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
  /** Retries after HTTP 429/503 before giving up (default 5). */
  maxRetries?: number;
  /** Longest single wait for a Retry-After, in ms (default 30000). */
  maxRetryWaitMs?: number;
  /** Replaceable in tests. */
  sleep?: (ms: number) => Promise<void>;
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

/** Wait before a retry: Retry-After (seconds or a date) if given, else backoff; always capped. */
export function retryDelayMs(header: string | null, attempt: number, capMs: number): number {
  let ms = Math.min(1000 * 2 ** attempt, capMs);
  if (header !== null && header.trim() !== '') {
    const secs = Number(header);
    if (Number.isFinite(secs) && secs >= 0) ms = secs * 1000;
    else {
      const at = Date.parse(header);
      if (!Number.isNaN(at)) ms = Math.max(0, at - Date.now());
    }
  }
  return Math.min(ms, capMs);
}

export class ApifyApiClient {
  readonly baseUrl: string;
  private readonly token: string;
  private readonly pageSize: number;
  private readonly timeoutMs: number;
  private readonly maxRetries: number;
  private readonly maxRetryWaitMs: number;
  private readonly sleep: (ms: number) => Promise<void>;

  constructor(opts: ApiClientOptions) {
    assertSafeBaseUrl(opts.baseUrl);
    this.baseUrl = displayUrl(normalizeBaseUrl(opts.baseUrl));
    this.token = opts.token;
    this.pageSize = opts.pageSize ?? 1000;
    this.timeoutMs = opts.timeoutMs ?? 30_000;
    this.maxRetries = opts.maxRetries ?? 5;
    this.maxRetryWaitMs = opts.maxRetryWaitMs ?? 30_000;
    this.sleep = opts.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
  }

  /** One request with redirect, error and 429/503 handling. Throws MigrateApiError. */
  private async send(
    method: 'GET' | 'POST' | 'PUT',
    path: string,
    opts: {
      authenticated?: boolean;
      body?: string | Uint8Array;
      headers?: Record<string, string>;
      /** Asked before each 429/503 retry; true means the write already landed, stop. */
      beforeRetry?: () => Promise<boolean>;
    } = {}
  ): Promise<Response | undefined> {
    const url = `${this.baseUrl}${path}`;
    const where = `${method} ${path.split('?')[0]} on ${displayUrl(this.baseUrl)}`;
    for (let attempt = 0; ; attempt += 1) {
      let res: Response;
      try {
        res = await fetch(url, {
          method,
          headers: {
            Accept: 'application/json',
            ...(opts.authenticated !== false && this.token
              ? { Authorization: `Bearer ${this.token}` }
              : {}),
            ...opts.headers,
          },
          body: opts.body as RequestInit['body'],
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
      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        await res.arrayBuffer().catch(() => undefined);
        await this.sleep(
          retryDelayMs(res.headers.get('retry-after'), attempt, this.maxRetryWaitMs)
        );
        if (opts.beforeRetry && (await opts.beforeRetry())) return undefined;
        continue;
      }
      if (res.status === 429 || res.status === 503) {
        throw new MigrateApiError(
          `${where} was still answered with HTTP ${res.status} after ${this.maxRetries} retries; ` +
            'wait a while and re-run to resume',
          res.status
        );
      }
      if (!res.ok) {
        throw new MigrateApiError(`${where} failed with HTTP ${res.status}`, res.status);
      }
      return res;
    }
  }

  private async json(res: Response, method: string, path: string, allowEmpty = false) {
    const text = await res.text().catch(() => '');
    if (allowEmpty && text.trim() === '') return null;
    try {
      return JSON.parse(text) as unknown;
    } catch {
      throw new MigrateApiError(
        `${method} ${path.split('?')[0]} on ${displayUrl(this.baseUrl)} returned a body that is not JSON`,
        res.status
      );
    }
  }

  /** GET a path, returning the parsed JSON body. Throws MigrateApiError. */
  async get(path: string, authenticated = true): Promise<unknown> {
    const res = (await this.send('GET', path, { authenticated }))!;
    return this.json(res, 'GET', path);
  }

  /** GET a path as bytes plus its content type (key-value store records). */
  async getBytes(path: string): Promise<{ data: Buffer; contentType: string | undefined }> {
    const res = (await this.send('GET', path, { headers: { Accept: '*/*' } }))!;
    return {
      data: Buffer.from(await res.arrayBuffer()),
      contentType: res.headers.get('content-type') ?? undefined,
    };
  }

  /**
   * POST a JSON body (copy path only). With `beforeRetry`, a 429/503 is not
   * retried blindly: the callback says whether the write already landed, in
   * which case this returns null without sending it again.
   */
  async post(
    path: string,
    body: unknown,
    beforeRetry?: () => Promise<boolean>
  ): Promise<unknown> {
    const res = await this.send('POST', path, {
      body: JSON.stringify(body),
      headers: { 'Content-Type': 'application/json' },
      beforeRetry,
    });
    if (!res) return null;
    return this.json(res, 'POST', path, true);
  }

  /** PUT raw bytes with a content type (copy path only). */
  async put(path: string, body: Uint8Array, contentType: string): Promise<void> {
    const res = (await this.send('PUT', path, {
      body,
      headers: { 'Content-Type': contentType },
    }))!;
    await res.arrayBuffer().catch(() => undefined);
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
