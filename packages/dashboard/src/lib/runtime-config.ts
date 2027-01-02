/**
 * Settings read when the dashboard serves a page, not when it is built, so
 * one published image works for any deployment.
 *
 * Next.js inlines `process.env.NEXT_PUBLIC_*` into the bundles during
 * `next build`, so the API URL used to be fixed per image. Now the root
 * layout (a server component rendered per request) resolves the URL from the
 * dashboard process's environment and writes it into the page as
 * `window.__CRAWLEE_CLOUD_CONFIG__` (see RuntimeConfigScript); the browser
 * code reads it from there with {@link getApiUrl}.
 *
 * Server-side order, first non-empty wins:
 *   1. `CRAWLEE_CLOUD_API_URL` in the runtime environment
 *   2. `NEXT_PUBLIC_API_URL` in the runtime environment (what the compose,
 *      Render, Railway and DigitalOcean configs already set on the service)
 *   3. `NEXT_PUBLIC_API_URL` given at build time (the old build arg)
 *   4. `http://localhost:3000`
 *
 * A value of `/` means "same origin as the dashboard": the API client then
 * calls `/v2/...` on the page's own host, for a proxy that routes `/v2` to
 * the API. Trailing slashes are dropped, so `https://api.example.com/` and
 * `https://api.example.com` are the same.
 */

export const DEFAULT_API_URL = 'http://localhost:3000';

/** The global the inline script sets; read only through {@link getApiUrl}. */
export const RUNTIME_CONFIG_GLOBAL = '__CRAWLEE_CLOUD_CONFIG__';

export interface RuntimeConfig {
  /** API base URL without a trailing slash; '' means the dashboard's own origin. */
  apiUrl: string;
}

type Env = Record<string, string | undefined>;

function normalise(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/**
 * Resolves the API URL from an environment. The default `env` is read by
 * key through a variable, which Next.js leaves alone, so the server sees the
 * values at request time; the build-time `NEXT_PUBLIC_API_URL` below is the
 * literal Next.js inlines.
 */
export function resolveApiUrl(env: Env = runtimeEnv()): string {
  for (const value of [
    env['CRAWLEE_CLOUD_API_URL'],
    env['NEXT_PUBLIC_API_URL'],
    process.env.NEXT_PUBLIC_API_URL,
  ]) {
    if (value !== undefined && value.trim() !== '') return normalise(value);
  }
  return DEFAULT_API_URL;
}

function runtimeEnv(): Env {
  return typeof process !== 'undefined' && process.env ? process.env : {};
}

/** What the root layout puts into the page. */
export function getRuntimeConfig(env?: Env): RuntimeConfig {
  return { apiUrl: resolveApiUrl(env) };
}

/**
 * The inline script's body. `<`, U+2028 and U+2029 are escaped so no value
 * can end the script element or break the JavaScript around the JSON.
 */
export function runtimeConfigScript(config: RuntimeConfig): string {
  const json = JSON.stringify(config)
    .replace(/</g, '\\u003c')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
  return `window.${RUNTIME_CONFIG_GLOBAL}=${json};`;
}

/**
 * The API base URL. In the browser: the value the server wrote into the page,
 * falling back to the build-time value when the page has none (unit tests,
 * a page cached from before this setting existed). On the server: the
 * runtime environment. Call it when the URL is needed, not at module load:
 * a module can be evaluated before the inline script has run.
 */
export function getApiUrl(): string {
  if (typeof window !== 'undefined') {
    const config = (window as unknown as Record<string, unknown>)[RUNTIME_CONFIG_GLOBAL] as
      | Partial<RuntimeConfig>
      | undefined;
    if (config && typeof config.apiUrl === 'string') return config.apiUrl;
    return resolveApiUrl({});
  }
  return resolveApiUrl();
}

/**
 * The WebSocket base for `getApiUrl()`: http→ws, https→wss. A same-origin
 * (relative) API URL is resolved against `documentBase` first, because a
 * relative WebSocket URL is not accepted by every browser.
 */
export function toWebSocketBase(apiUrl: string, documentBase?: string): string {
  let absolute = apiUrl;
  if (!/^https?:\/\//i.test(apiUrl) && documentBase) {
    try {
      absolute = new URL(apiUrl || '/', documentBase).toString().replace(/\/+$/, '');
    } catch {
      // leave it as given
    }
  }
  return absolute.replace(/^http(s?):\/\//i, (_m, s: string) => `ws${s}://`);
}
