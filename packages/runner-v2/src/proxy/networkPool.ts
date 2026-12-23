/**
 * The address pool the runner cuts its per-run networks from (`RUNNER_NETWORK_POOL`). Every run network gets an
 * explicit /24 from here: Docker accepts a requested endpoint address (`IPAMConfig.IPv4Address`, used to bring a
 * restarted runner back on its old address) only on a network whose subnet was configured by the caller, never on
 * one it cut from its own default pools.
 */

export const DEFAULT_NETWORK_POOL = '10.213.0.0/16';

/** One /24 per network. */
const NETWORK_BITS = 24;

export interface Pool {
  /** The first address of the pool as a number. */
  base: number;
  /** Prefix length, 16 to 24. */
  bits: number;
}

function toNumber(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0]! << 24) | (parts[1]! << 16) | (parts[2]! << 8) | parts[3]!) >>> 0;
}

function toIp(n: number): string {
  return [n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
}

/** An IPv4 CIDR as a range, or null when it is not one (the network address must be the base). */
function parseCidr(cidr: string): Pool | null {
  const m = /^([0-9.]+)\/(\d{1,2})$/.exec(cidr.trim());
  if (!m) return null;
  const base = toNumber(m[1]!);
  const bits = Number(m[2]);
  if (base === null || bits < 0 || bits > 32) return null;
  const size = 2 ** (32 - bits);
  if (base % size !== 0) return null;
  return { base, bits };
}

/** `RUNNER_NETWORK_POOL`: an IPv4 CIDR from /16 to /24 whose base is the network address. Throws with a text. */
export function parseNetworkPool(value: string): Pool {
  const p = parseCidr(value);
  if (!p || p.bits < 16 || p.bits > NETWORK_BITS)
    throw new Error(
      'RUNNER_NETWORK_POOL must be an IPv4 CIDR between /16 and /24 with the network address as its base, for example 10.213.0.0/16.'
    );
  return p;
}

function overlaps(a: Pool, b: Pool): boolean {
  const aEnd = a.base + 2 ** (32 - a.bits);
  const bEnd = b.base + 2 ** (32 - b.bits);
  return a.base < bEnd && b.base < aEnd;
}

/** The pool's /24s that overlap none of the subnets in use (a subnet that is not IPv4 CIDR text is ignored), in order. */
export function* freeSubnets(pool: Pool, inUse: string[]): Generator<string> {
  const used = inUse.map(parseCidr).filter((u): u is Pool => u !== null);
  const step = 2 ** (32 - NETWORK_BITS);
  const end = pool.base + 2 ** (32 - pool.bits);
  for (let at = pool.base; at < end; at += step) {
    const candidate: Pool = { base: at, bits: NETWORK_BITS };
    if (!used.some((u) => overlaps(candidate, u))) yield `${toIp(at)}/${NETWORK_BITS}`;
  }
}
