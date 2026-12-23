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

/** The env names pointed at the shim. */
export const SHIM_ENV_NAMES = ['APIFY_API_BASE_URL', 'APIFY_API_PUBLIC_BASE_URL'] as const;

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
 * The URL the container is told. The path of the value it would have had (the job spec's, if it names a usable
 * one) is kept, so a base URL with a prefix keeps working; the host never is.
 */
export function shimUrl(host: string, port: number, original: string | undefined): string {
  let path = '';
  try {
    if (original) path = new URL(original).pathname.replace(/\/+$/, '');
  } catch {
    path = '';
  }
  return `http://${bracket(host)}:${port}${path}`;
}

export class RunShims {
  private readonly factory: ShimFactory;

  constructor(
    private readonly proxies: RunProxies,
    private readonly o: RunShimsOptions
  ) {
    this.factory = o.factory ?? ((s) => new ApiShim(s));
  }

  private options(host: string, port: number, token: string): ShimOptions {
    return {
      host,
      port,
      upstream: this.o.upstream,
      token,
      extraHeaders: this.o.extraHeaders,
      ...(this.o.interceptors ? { interceptors: this.o.interceptors } : {}),
      log: this.o.log,
    };
  }

  /**
   * Starts the run's shim on `networkId` (made here, under `name`, when the run has no network yet). On failure
   * whatever was made is left for `release` (it finds the network by its labels).
   */
  async open(
    name: string,
    labels: Record<string, string>,
    token: string,
    specBaseUrl: string | undefined,
    networkId: string | null,
    keep: (h: ShimHandle) => void
  ): Promise<ShimHandle> {
    const net = networkId
      ? await this.proxies.joined(networkId)
      : await this.proxies.network(name, labels);
    const shim = this.factory(this.options(net.host, 0, token));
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
    const url = shimUrl(net.host, port, specBaseUrl);
    h.env = { APIFY_API_BASE_URL: url, APIFY_API_PUBLIC_BASE_URL: url };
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
   * (read from the container's env) and with the run's own token. Anything that does not match throws.
   */
  async restore(labels: Record<string, string>, c: ContainerInfo): Promise<ShimHandle> {
    const env = c.env ?? {};
    const token = env.APIFY_TOKEN;
    let host = '';
    let port = 0;
    try {
      const u = new URL(env.APIFY_API_BASE_URL ?? '');
      host = u.hostname.replace(/^\[|\]$/g, '');
      port = Number(u.port);
    } catch {
      // handled below
    }
    if (!token || !host || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new ProxySetupError("the container's API settings are missing");
    const ids = await this.proxies.list(labels);
    if (ids.length !== 1 || !ids[0]) throw new ProxySetupError("the run's network is gone");
    const net = await this.proxies.joined(ids[0]);
    if (net.host !== host) throw new ProxySetupError("the shim's address changed");
    const ip = c.networks?.[net.networkId];
    if (!ip) throw new ProxySetupError("the container has no address on the run's network");
    const shim = this.factory(this.options(host, port, token));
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
