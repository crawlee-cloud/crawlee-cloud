/**
 * The public URLs that Apify API responses carry: `consoleUrl` on storages
 * and runs, `recordPublicUrl` on key listings.
 *
 * apify-client 3 validates every response against Apify's OpenAPI spec, and
 * the spec makes some of these required (`consoleUrl` on datasets and request
 * queues, `recordPublicUrl` on every listed key). They are built from the
 * instance's own addresses, never Apify's:
 *
 *   - the API base: PUBLIC_API_URL, or else the origin the request came in
 *     on (protocol + Host header);
 *   - the console base: DASHBOARD_URL. A self-hosted instance may run no
 *     dashboard, or one the API has no way to know the address of, so with
 *     DASHBOARD_URL unset `consoleUrl` is the resource's own API URL: the
 *     closest real page for the resource that the API can vouch for.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import type { FastifyRequest } from 'fastify';
import { config } from '../config.js';

export interface PublicUrls {
  /** API base without `/v2` and without a trailing slash. */
  api: string;
  /** Dashboard base without a trailing slash, or null when not configured. */
  dashboard: string | null;
}

/** The resource kinds that have both an API path and a dashboard page. */
export type ConsoleResource = 'datasets' | 'key-value-stores' | 'request-queues' | 'runs';

const API_PATHS: Record<ConsoleResource, string> = {
  datasets: 'datasets',
  'key-value-stores': 'key-value-stores',
  'request-queues': 'request-queues',
  runs: 'actor-runs',
};

/**
 * The URL bases of an outer request that a route serves by injecting an
 * inner one (run-sync delegates to the run start). An injected request has
 * no Host or protocol of its own (light-my-request makes it localhost over
 * http), so the inner route takes the outer request's bases instead. Only
 * code that runs inside `withPublicUrls` sees a value; a client header
 * cannot set it.
 */
const delegatedUrls = new AsyncLocalStorage<PublicUrls>();

/** Runs `fn` so that every `publicUrls()` call inside it returns `urls`. */
export function withPublicUrls<T>(urls: PublicUrls, fn: () => Promise<T>): Promise<T> {
  return delegatedUrls.run(urls, fn);
}

/**
 * The URL bases for responses to `request`. Without PUBLIC_API_URL the
 * Host header is echoed back to the client that sent it; behind a proxy
 * that terminates TLS the protocol reads as `http`, hence the setting.
 */
export function publicUrls(request: Pick<FastifyRequest, 'protocol' | 'host'>): PublicUrls {
  const delegated = delegatedUrls.getStore();
  if (delegated) return delegated;
  let api = config.publicApiUrl;
  if (!api) {
    const host = request.host || `localhost:${config.port}`;
    api = `${request.protocol}://${host}`;
  }
  return { api, dashboard: config.dashboardUrl ?? null };
}

/** `<api>/v2/<path>/<id>` for a resource. */
export function apiResourceUrl(urls: PublicUrls, kind: ConsoleResource, id: string): string {
  return `${urls.api}/v2/${API_PATHS[kind]}/${encodeURIComponent(id)}`;
}

/**
 * The resource's dashboard page (the dashboard's `/datasets/[id]`,
 * `/key-value-stores/[id]`, `/request-queues/[id]` and `/runs/[id]` routes),
 * or its API URL when no dashboard is configured.
 */
export function consoleUrl(urls: PublicUrls, kind: ConsoleResource, id: string): string {
  if (!urls.dashboard) return apiResourceUrl(urls, kind, id);
  return `${urls.dashboard}/${kind}/${encodeURIComponent(id)}`;
}

/**
 * A record's API URL, as Apify's `recordPublicUrl`. Unlike Apify's, it is
 * not signed: it needs the caller's token (`Authorization` or `?token=`),
 * since Crawlee Cloud has no URL-signing for records.
 */
export function recordUrl(urls: PublicUrls, storeId: string, key: string): string {
  return `${apiResourceUrl(urls, 'key-value-stores', storeId)}/records/${encodeURIComponent(key)}`;
}
