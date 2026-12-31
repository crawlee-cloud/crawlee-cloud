/**
 * The Docker side of a run's API shim: where it listens, which client it serves, and bringing it back after a
 * restart. It follows the proxy gateway (see `proxy/runProxy.ts` and the README, "Proxy gateway"):
 *
 *  - The run has an internal bridge network (no route out, labelled with the run). A run that also has a proxy
 *    gateway shares that network; any other gets its own.
 *  - Host mode: the shim listens on the network's gateway address. Container mode: the runner's container joins the
 *    network and the shim listens on its address there.
 *  - Only the Actor container's address is served (until it has one: the network's subnet minus the network
 *    gateway and the shim's own address, for the moment between connect and start).
 *  - The upstream is always the enrolled origin. Neither the job spec nor a request can name another.
 *
 * Every error thrown from here carries a fixed text: it ends up in the run's status message.
 */
import { ProxySetupError, type RunProxies } from '../proxy/runProxy.js';
import type { ContainerInfo } from '../docker.js';
import { ApiShim, type ShimInterceptor, type ShimOptions } from './server.js';

/** On the Actor container: `1` when its API calls go through the run's shim. */
export const LABEL_SHIM = 'crawlee-cloud.api-shim';

/**
 * The env name pointed at the shim. `APIFY_API_PUBLIC_BASE_URL` (where links for people point) is not: it stays as
 * the job spec gave it.
 */
export const SHIM_ENV_NAMES = ['APIFY_API_BASE_URL'] as const;

export type ShimFactory = (o: ShimOptions) => ApiShim;

export interface ShimHandle {
  shim: ApiShim;
  networkId: string;
  /** The address the shim listens on, as the Actor is told. */
  host: string;
  /** What the Actor container gets; overrides the spec's env. */
  env: Record<string, string>;
}

export interface RunShimsOptions {
  /** The enrolled API origin. */
  upstream: string;
  /** The Cloudflare Access headers (or none); sent to the enrolled origin only. */
  extraHeaders: Record<string, string>;
  /** Registered on every shim. Version 1 registers none. */
  interceptors?: ShimInterceptor[];
  factory?: ShimFactory;
  log: (m: string) => void;
}

const bracket = (host: string) => (host.includes(':') ? `[${host}]` : host);

/**
 * The URL the container is told: the shim's own address, nothing of the job spec's value (the shim forwards to the
 * root of the enrolled origin, so no path of the spec's is carried over).
 */
export function shimUrl(host: string, port: number): string {
  return `http://${bracket(host)}:${port}`;
}

export class RunShims {
  private readonly factory: ShimFactory;

  constructor(
    private readonly proxies: RunProxies,
    private readonly o: RunShimsOptions
  ) {
    this.factory = o.factory ?? ((s) => new ApiShim(s));
  }

  private options(host: string, port: number, extra: ShimInterceptor[] = []): ShimOptions {
    const interceptors = [...(this.o.interceptors ?? []), ...extra];
    return {
      host,
      port,
      upstream: this.o.upstream,
      extraHeaders: this.o.extraHeaders,
      ...(interceptors.length > 0 ? { interceptors } : {}),
      log: this.o.log,
    };
  }

  /**
   * Starts the run's shim (with the shim-wide interceptors and this run's own `interceptors`) on `networkId` (made here, under `name`, when the run has no network yet). On failure
   * whatever was made is left for `release` (it finds the network by its labels).
   */
  async open(
    name: string,
    labels: Record<string, string>,
    networkId: string | null,
    keep: (h: ShimHandle) => void,
    interceptors?: ShimInterceptor[]
  ): Promise<ShimHandle> {
    const net = networkId
      ? await this.proxies.joined(networkId)
      : await this.proxies.network(name, labels);
    const shim = this.factory(this.options(net.host, 0, interceptors));
    const h: ShimHandle = { shim, networkId: net.networkId, host: net.host, env: {} };
    keep(h);
    let port: number;
    try {
      port = (await shim.start()).port;
    } catch {
      throw new ProxySetupError('could not start the API shim');
    }
    // until the Actor container has an address: anyone on this network but the network gateway and ourselves
    shim.allowSubnet(net.subnet, [net.gateway, net.host]);
    h.env = { APIFY_API_BASE_URL: shimUrl(net.host, port) };
    return h;
  }

  /** Joins the created (not yet started) container, unless it is on the network already (the proxy's). */
  async attach(h: ShimHandle, containerId: string, joined: boolean): Promise<void> {
    if (!joined) await this.proxies.join(h.networkId, containerId);
  }

  /** After the start: serve the container's address only (none, if it already exited). */
  async pin(h: ShimHandle, containerId: string): Promise<void> {
    const ip = await this.proxies.addressOn(h.networkId, containerId);
    h.shim.setAllowedClients(ip ? [ip] : []);
  }

  /**
   * After a restart: brings back the shim of a running container labelled for it, on the same address and port
   * (read from the container's env). The runner joins the run network at its old address when that is free. Anything
   * that does not match throws; the caller leaves the run running without its shim.
   */
  async restore(
    labels: Record<string, string>,
    c: ContainerInfo,
    interceptors?: ShimInterceptor[]
  ): Promise<ShimHandle> {
    const env = c.env ?? {};
    let host = '';
    let port = 0;
    try {
      const u = new URL(env.APIFY_API_BASE_URL ?? '');
      host = u.hostname.replace(/^\[|\]$/g, '');
      port = Number(u.port);
    } catch {
      // handled below
    }
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new ProxySetupError("the container's API settings are missing");
    const ids = await this.proxies.list(labels);
    if (ids.length !== 1 || !ids[0]) throw new ProxySetupError("the run's network is gone");
    const net = await this.proxies.joined(ids[0], host);
    if (net.host !== host) throw new ProxySetupError("the shim's address changed");
    const ip = c.networks?.[net.networkId];
    if (!ip) throw new ProxySetupError("the container has no address on the run's network");
    const shim = this.factory(this.options(host, port, interceptors));
    const h: ShimHandle = {
      shim,
      networkId: net.networkId,
      host,
      env: { APIFY_API_BASE_URL: env.APIFY_API_BASE_URL ?? '' },
    };
    try {
      await shim.start();
    } catch {
      await shim.close().catch(() => {});
      throw new ProxySetupError('could not start the API shim again');
    }
    shim.setAllowedClients([ip]);
    return h;
  }
}
