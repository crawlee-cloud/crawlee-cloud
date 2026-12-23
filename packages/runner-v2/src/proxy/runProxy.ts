/**
 * The Docker side of a run's proxy gateway: the per-run network, where the gateway listens, which client it serves,
 * and taking it all down again. See the README ("Proxy gateway") for why it is built this way.
 *
 *  - Each run that asks for a proxy gets its own internal bridge network (no route out, labelled with the run).
 *  - Host mode (the runner is a process on the Docker host): the gateway listens on the network's gateway address,
 *    which lives on the host's bridge interface.
 *  - Container mode (the runner is itself a container next to the Actor containers): the runner's container joins
 *    the network and the gateway listens on its address there.
 *  - Only the Actor container's address on that network is served (until it has one: the network's subnet minus
 *    the network gateway and the gateway's own address, for the moment between connect and start).
 *
 * Every error thrown from here carries a fixed text: it ends up in the run's status message, so it must never hold
 * a host, an address or a credential.
 */
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { isIPv4 } from 'node:net';
import { hostname, networkInterfaces } from 'node:os';
import {
  DEFAULT_APIFY_PROXY_HOST,
  DEFAULT_APIFY_PROXY_PORT,
  type JobSpecProxy,
} from '@crawlee-cloud/runner-protocol';
import type { ContainerInfo, DockerEngine } from '../docker.js';
import { ProxyGateway, STATUS_HOST, type GatewayOptions } from './gateway.js';
import { DEFAULT_NETWORK_POOL, freeSubnets, parseNetworkPool, type Pool } from './networkPool.js';

/** On the Actor container: `direct`, `upstream` or `apify`. Absent when the run has no gateway. */
export const LABEL_PROXY = 'crawlee-cloud.proxy';

export const PROXY_ENV_NAMES = [
  'APIFY_PROXY_HOSTNAME',
  'APIFY_PROXY_PORT',
  'APIFY_PROXY_PASSWORD',
  'APIFY_PROXY_STATUS_URL',
] as const;

/** A failure with a text safe to report (no host, address or credential). */
export class ProxySetupError extends Error {}

/** Docker would not create the run's network. */
export class NetworkCreateError extends ProxySetupError {}

/** Docker has no address pool left for another network (see the README, "default-address-pools"). */
export class NetworkPoolsError extends NetworkCreateError {}

/** Docker's texts for "no address pool left" (libnetwork's ipam, old and new). */
const POOLS_EXHAUSTED =
  /could not find an available, non-overlapping IPv4 address pool|all predefined address pools have been fully subnetted/i;
/** Docker's text for a network name that is taken (409). */
const NAME_TAKEN = /already exists/i;
/** Docker's text for a subnet another network already holds. */
const SUBNET_TAKEN = /overlaps with other one|overlap/i;

/** How long the list of this machine's own addresses is reused. */
const OWN_ADDRESSES_MS = 30_000;
/** `pin`: the waits before asking Docker again after a failed inspect (then the run fails). */
const PIN_RETRIES_MS = [250, 1_000, 3_000];

/**
 * The upstream may be a local address only when the runner was started with the test override
 * (`RUNNER_APIFY_PROXY_HOST`) and the spec names exactly that host and port: never on the spec's word alone.
 */
function apifyOptions(
  p: JobSpecProxy,
  override: { hostname: string; port: number } | null
): NonNullable<GatewayOptions['apify']> {
  const host = p.hostname ?? DEFAULT_APIFY_PROXY_HOST;
  const port = p.port ?? DEFAULT_APIFY_PROXY_PORT;
  return {
    password: p.apifyPassword ?? '',
    hostname: host,
    port,
    allowLocalUpstream: override !== null && host === override.hostname && port === override.port,
  };
}

/** A run's network as the runner sees it. */
export interface RunNetwork {
  networkId: string;
  /** The runner's own container, joined to the network (container mode), or null (host mode). */
  selfId: string | null;
  /** The address a listener of the runner's binds to. */
  host: string;
  subnet: string;
  /** The network's own gateway address. */
  gateway: string;
}

export type GatewayFactory = (o: GatewayOptions) => ProxyGateway;

export interface ProxyHandle {
  gateway: ProxyGateway;
  networkId: string;
  /** The runner's own container, joined to the network (container mode), or null (host mode). */
  selfId: string | null;
  mode: 'direct' | 'upstream' | 'apify';
  /** The address the gateway listens on, as the Actor is told. */
  host: string;
  /** What the Actor container gets; overrides the spec's env. */
  env: Record<string, string>;
}

export interface RunProxiesOptions {
  runnerId: string;
  /** `RUNNER_SELF_CONTAINER`: the runner's own container. Null: detect it. */
  selfContainer: string | null;
  /** The control plane's host name, refused as a destination. */
  controlPlaneHost: string;
  /** `RUNNER_APIFY_PROXY_HOST`: the only Apify upstream that may be a local address. Null or absent: none may. */
  apifyUpstream?: { hostname: string; port: number } | null;
  /** `RUNNER_NETWORK_POOL`: where each run network's /24 comes from. Default 10.213.0.0/16. */
  networkPool?: string;
  factory?: GatewayFactory;
  /** This machine's interface addresses. Default: `os.networkInterfaces()`. */
  interfaceAddresses?: () => string[];
  /** Whether this process runs in a container. Default: `/.dockerenv` exists. */
  inContainer?: () => boolean;
  log: (m: string) => void;
}

export class RunProxies {
  private self: Promise<string | null> | null = null;
  private readonly factory: GatewayFactory;
  private own: { at: number; ips: string[] } | null = null;
  private readonly pool: Pool;

  constructor(
    private readonly docker: DockerEngine,
    private readonly o: RunProxiesOptions
  ) {
    this.factory = o.factory ?? ((g) => new ProxyGateway(g));
    this.pool = parseNetworkPool(o.networkPool ?? DEFAULT_NETWORK_POOL);
  }

  /** The runner's own container id, or null when it runs on the host. Cached once found. */
  selfId(): Promise<string | null> {
    if (!this.self) {
      this.self = this.detectSelf();
      // a daemon error is not an answer: ask again next time
      this.self.catch(() => (this.self = null));
    }
    return this.self;
  }

  private async detectSelf(): Promise<string | null> {
    if (this.o.selfContainer) {
      const c = await this.docker.inspectContainer(this.o.selfContainer).catch(() => {
        throw new ProxySetupError('could not look up the runner container (RUNNER_SELF_CONTAINER)');
      });
      if (!c) throw new ProxySetupError('RUNNER_SELF_CONTAINER names no container');
      return c.id;
    }
    const inContainer = this.o.inContainer ?? (() => existsSync('/.dockerenv'));
    if (!inContainer()) return null;
    // Docker sets a container's host name to its short id unless told otherwise. Only "no such container" (null) is
    // an answer; a daemon error rejects, so `selfId` asks again rather than settle on host mode until a restart
    const c = await this.docker.inspectContainer(hostname()).catch(() => {
      throw new ProxySetupError('could not look up the runner container');
    });
    if (!c) {
      this.o.log(
        'the runner seems to run in a container but cannot find it by its host name; set RUNNER_SELF_CONTAINER'
      );
      return null;
    }
    return c.id;
  }

  /** This machine's own addresses, refreshed every 30 s (an interface may come and go while a run lasts). */
  private ownAddresses(): string[] {
    const now = Date.now();
    if (!this.own || now - this.own.at > OWN_ADDRESSES_MS) {
      let ips: string[] = [];
      try {
        ips = this.o.interfaceAddresses
          ? this.o.interfaceAddresses()
          : Object.values(networkInterfaces()).flatMap((l) => (l ?? []).map((a) => a.address));
      } catch {
        ips = this.own?.ips ?? [];
      }
      this.own = { at: now, ips };
    }
    return this.own.ips;
  }

  private gatewayOptions(
    host: string,
    password: string,
    p: JobSpecProxy,
    port = 0,
    networkGateway?: string
  ): GatewayOptions {
    return {
      host,
      port,
      password,
      mode: p.mode,
      ...(p.mode === 'upstream' ? { upstreams: (p.upstreams ?? []).map((u) => new URL(u)) } : {}),
      ...(p.mode === 'apify' ? { apify: apifyOptions(p, this.o.apifyUpstream ?? null) } : {}),
      controlPlaneHost: this.o.controlPlaneHost,
      // the host itself: its interfaces (the Docker bridges among them) and this run network's gateway
      localAddresses: () => {
        const own = this.ownAddresses();
        return networkGateway ? [...own, networkGateway, host] : [...own, host];
      },
      log: this.o.log,
    };
  }

  /**
   * Makes a run's network and, in container mode, joins the runner's container to it. Returns where a listener of
   * the runner's can bind (`host`) and which addresses are the network's own. On failure whatever was made is left
   * for `release` (it finds the network by its labels), and the error has a safe text.
   */
  async network(name: string, labels: Record<string, string>): Promise<RunNetwork> {
    const networkId = await this.createNetwork(name, labels);
    return this.joined(networkId);
  }

  /**
   * Where the runner can bind on an existing run network (joined already, or joined now in container mode). When it
   * joins now and `preferIp` is given, it asks for that address first (a restarted runner keeps what its run was
   * told) and takes any other when it is not free.
   */
  async joined(networkId: string, preferIp?: string): Promise<RunNetwork> {
    const selfId = await this.selfId();
    let net = await this.docker.inspectNetwork(networkId).catch(() => null);
    if (selfId && !net?.containers[selfId]) {
      const again = () =>
        this.docker.connectNetwork(networkId, selfId).catch(() => {
          throw new ProxySetupError("could not join the runner to the run's network");
        });
      if (preferIp && isIPv4(preferIp))
        await this.docker.connectNetwork(networkId, selfId, preferIp).catch(again);
      else await again();
      net = await this.docker.inspectNetwork(networkId).catch(() => null);
    }
    const host = selfId ? net?.containers[selfId] : net?.gateway;
    if (!net?.subnet || !net.gateway || !host)
      throw new ProxySetupError("the run's network has no usable address");
    return { networkId, selfId, host, subnet: net.subnet, gateway: net.gateway };
  }

  /**
   * The address of a container on a run network, or null when the container is not running (Docker clears the
   * address of one that exited). A daemon hiccup is retried before it fails.
   */
  async addressOn(networkId: string, containerId: string): Promise<string | null> {
    let c: ContainerInfo | null | undefined;
    for (let i = 0; c === undefined; i++) {
      try {
        c = await this.docker.inspectContainer(containerId);
      } catch {
        if (i >= PIN_RETRIES_MS.length)
          throw new ProxySetupError("could not look up the container's address");
        await new Promise((r) => setTimeout(r, PIN_RETRIES_MS[i]));
      }
    }
    if (c && !c.running) return null;
    const ip = c?.networks?.[networkId];
    if (!ip) throw new ProxySetupError("the container has no address on the run's network");
    return ip;
  }

  /** Joins a created (not yet started) container to a run network. */
  async join(networkId: string, containerId: string): Promise<void> {
    await this.docker.connectNetwork(networkId, containerId).catch(() => {
      throw new ProxySetupError("could not join the container to the run's network");
    });
  }

  /**
   * Makes the run's network and starts its gateway. On failure whatever was made is left for `release` (it finds
   * the network by its labels), and the error has a safe text.
   */
  async open(
    name: string,
    labels: Record<string, string>,
    p: JobSpecProxy,
    keep: (h: ProxyHandle) => void
  ): Promise<ProxyHandle> {
    const {
      networkId,
      selfId,
      host,
      subnet,
      gateway: netGateway,
    } = await this.network(name, labels);
    const password = randomBytes(32).toString('hex');
    const gateway = this.factory(this.gatewayOptions(host, password, p, 0, netGateway));
    const h: ProxyHandle = {
      gateway,
      networkId,
      selfId,
      mode: p.mode,
      host,
      env: {},
    };
    keep(h);
    let port: number;
    try {
      port = (await gateway.start()).port;
    } catch {
      throw new ProxySetupError('could not start the proxy gateway');
    }
    // until the Actor container has an address: anyone on this network but the network gateway and ourselves
    gateway.allowSubnet(subnet, [netGateway, host]);
    h.env = {
      APIFY_PROXY_HOSTNAME: host,
      APIFY_PROXY_PORT: String(port),
      APIFY_PROXY_PASSWORD: password,
      APIFY_PROXY_STATUS_URL: `http://${STATUS_HOST}`,
    };
    return h;
  }

  /**
   * Makes the network on the first /24 of the pool that no other network overlaps. The subnet is explicit because
   * Docker takes a requested address (a restarted runner asking for its old one) only on a network with one. A
   * subnet taken between the look and the create (another runner, a concurrent run) moves on to the next /24.
   */
  private async createInPool(name: string, labels: Record<string, string>): Promise<string> {
    const taken = await this.docker.listSubnets();
    for (const subnet of freeSubnets(this.pool, taken)) {
      try {
        return await this.docker.createNetwork(name, labels, subnet);
      } catch (e) {
        if (!SUBNET_TAKEN.test(e instanceof Error ? e.message : String(e))) throw e;
      }
    }
    throw new NetworkPoolsError("could not create the run's network: its address pool is full");
  }

  /**
   * The run's network. A network left with the same name (a crash between create and record) is removed and the
   * create tried once more. Only "no address pool left" is a NetworkPoolsError; anything else fails this run only.
   */
  private async createNetwork(name: string, labels: Record<string, string>): Promise<string> {
    const why = (e: unknown) => (e instanceof Error ? e.message : String(e)).slice(0, 300);
    let first: unknown;
    try {
      return await this.createInPool(name, labels);
    } catch (e) {
      first = e;
    }
    // a full pool may be full because of the leftover itself (it holds the only free /24's range): then there is a
    // same-name network to look for, and only one that exists is cleaned up and retried
    const named = NAME_TAKEN.test(why(first));
    if (named || first instanceof NetworkPoolsError) {
      const selfId = await this.selfId().catch(() => null);
      const stale = await this.docker.inspectNetwork(name).catch(() => null);
      if (named || stale) {
        this.o.log('a run network with the same name was left behind; removing it');
        // only a network nothing but this runner is on: a container on it means it is still in use
        if (stale && Object.keys(stale.containers).every((id) => id === selfId)) {
          if (selfId) await this.docker.disconnectNetwork(name, selfId).catch(() => {});
          await this.docker.removeNetwork(name).catch(() => {});
        }
        try {
          return await this.createInPool(name, labels);
        } catch (e) {
          first = e;
        }
      }
    }
    if (first instanceof NetworkPoolsError) {
      this.o.log(
        'every /24 of RUNNER_NETWORK_POOL is taken: free some networks or give it a bigger range (see the README, Proxy gateway)'
      );
      throw first;
    }
    // Docker's own text names the problem; it holds no credential
    const text = why(first);
    if (POOLS_EXHAUSTED.test(text)) {
      this.o.log(
        `Docker could not create a run network: ${text}. It is out of address pools: set ` +
          '"default-address-pools" in daemon.json (see the README, Proxy gateway)'
      );
      throw new NetworkPoolsError(
        "could not create the run's network: Docker is out of address pools"
      );
    }
    this.o.log(`Docker could not create a run network: ${text}`);
    throw new NetworkCreateError("could not create the run's network");
  }

  /** Joins the created (not yet started) Actor container to the run's network. */
  attach(h: ProxyHandle, containerId: string): Promise<void> {
    return this.join(h.networkId, containerId);
  }

  /**
   * After the start: serve the Actor container's address only. A container that already exited has no address
   * (Docker clears it): nothing is served, and the run ends with the container's own exit.
   */
  async pin(h: ProxyHandle, containerId: string): Promise<void> {
    const ip = await this.addressOn(h.networkId, containerId);
    h.gateway.setAllowedClients(ip ? [ip] : []);
  }

  /**
   * After a restart: brings back the gateway of a running container labelled `direct` (any other label throws), on
   * the same address, port and password (read from the container's env). Anything that does not match throws: the
   * run is then failed.
   */
  async restore(labels: Record<string, string>, c: ContainerInfo): Promise<ProxyHandle> {
    // only a direct gateway holds nothing that was not written down: any other mode would come back as direct
    if (c.labels[LABEL_PROXY] !== 'direct')
      throw new ProxySetupError("the run's proxy is not a direct gateway");
    const env = c.env ?? {};
    const host = env.APIFY_PROXY_HOSTNAME;
    const port = Number(env.APIFY_PROXY_PORT);
    const password = env.APIFY_PROXY_PASSWORD;
    if (!host || !password || !Number.isInteger(port) || port < 1 || port > 65535)
      throw new ProxySetupError("the container's proxy settings are missing");
    const ids = await this.docker.listNetworks(labels).catch(() => [] as string[]);
    if (ids.length !== 1 || !ids[0]) throw new ProxySetupError("the run's network is gone");
    const networkId = ids[0];
    const selfId = await this.selfId();
    let net = await this.docker.inspectNetwork(networkId).catch(() => null);
    if (!net) throw new ProxySetupError("the run's network is gone");
    if (selfId && !net.containers[selfId]) {
      // the runner's container was replaced: join again and hope for the same address
      await this.docker.connectNetwork(networkId, selfId).catch(() => {
        throw new ProxySetupError("could not join the runner to the run's network");
      });
      net = await this.docker.inspectNetwork(networkId).catch(() => null);
    }
    const bind = selfId ? net?.containers[selfId] : net?.gateway;
    if (bind !== host) throw new ProxySetupError("the gateway's address changed");
    const ip = c.networks?.[networkId];
    if (!ip) throw new ProxySetupError("the container has no address on the run's network");
    const gateway = this.factory(
      this.gatewayOptions(host, password, { mode: 'direct' }, port, net?.gateway ?? undefined)
    );
    const h: ProxyHandle = { gateway, networkId, selfId, mode: 'direct', host, env: {} };
    try {
      await gateway.start();
    } catch {
      await gateway.close().catch(() => {});
      throw new ProxySetupError('could not start the proxy gateway again');
    }
    gateway.setAllowedClients([ip]);
    return h;
  }

  /**
   * Closes the gateway (if any) and removes every network carrying `labels` (the run's own, or all of this
   * runner's), leaving out those in `keep`. The containers on them must be gone first. Returns how many it removed.
   */
  async release(
    h: ProxyHandle | null,
    labels: Record<string, string>,
    keep: ReadonlySet<string> = new Set()
  ): Promise<number> {
    if (h) await h.gateway.close().catch(() => {});
    const ids = new Set(await this.docker.listNetworks(labels).catch(() => [] as string[]));
    if (h) ids.add(h.networkId);
    if (!ids.size) return 0;
    const selfId = await this.selfId().catch(() => null);
    let removed = 0;
    for (const id of ids) {
      if (keep.has(id)) continue;
      if (selfId) await this.docker.disconnectNetwork(id, selfId).catch(() => {});
      await this.docker.removeNetwork(id).then(
        () => removed++,
        (e: unknown) => {
          this.o.log(
            `could not remove a run network: ${e instanceof Error ? e.message : String(e)}`
          );
        }
      );
    }
    return removed;
  }

  /** Ids of the networks carrying `labels`. */
  list(labels: Record<string, string>): Promise<string[]> {
    return this.docker.listNetworks(labels).catch(() => []);
  }
}
