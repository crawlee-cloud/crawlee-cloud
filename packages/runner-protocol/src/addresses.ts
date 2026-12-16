/**
 * Which addresses the runner's proxy gateway refuses to reach, as a destination or as an upstream proxy. The gateway runs where the runner runs, so without this a run
 * could use it to reach what its own container cannot: the runner's loopback, its LAN, the cloud metadata service.
 *
 * Checked on the resolved address (never the name), and the gateway then connects to that very address, so a name
 * that resolves to something else the second time (DNS rebinding) cannot get through. Pure: no Node or DOM APIs, so
 * control planes can use the same rules.
 */
/** `a.b.c.d` -> 32-bit number, or null. */
export function v4(ip: string): number | null {
  const p = ip.split('.');
  if (p.length !== 4) return null;
  let n = 0;
  for (const s of p) {
    if (!/^(0|[1-9]\d{0,2})$/.test(s)) return null; // no leading zeros: `010` reads as octal elsewhere
    const b = Number(s);
    if (b > 255) return null;
    n = n * 256 + b;
  }
  return n;
}

const V4_REFUSED: Array<[string, number]> = [
  ['0.0.0.0', 8], // "this network"
  ['10.0.0.0', 8], // RFC 1918
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local, cloud metadata (169.254.169.254)
  ['172.16.0.0', 12], // RFC 1918 (also Docker's default bridges)
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // documentation
  ['192.88.99.0', 24], // 6to4 relay
  ['192.168.0.0', 16], // RFC 1918
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // documentation
  ['203.0.113.0', 24], // documentation
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4], // reserved, broadcast
];
const V4_RANGES = V4_REFUSED.map(([base, bits]) => {
  const size = 2 ** (32 - bits);
  const start = v4(base) as number;
  return [start, start + size - 1] as const;
});

function refusedV4(n: number): boolean {
  return V4_RANGES.some(([a, b]) => n >= a && n <= b);
}

/** An IPv6 address as 8 numbers, or null. Accepts a dotted IPv4 tail (`::ffff:10.0.0.1`). */
export function expandV6(ip: string): number[] | null {
  let s = ip.toLowerCase();
  const zone = s.indexOf('%');
  if (zone !== -1) s = s.slice(0, zone);
  const lastColon = s.lastIndexOf(':');
  if (s.slice(lastColon + 1).includes('.')) {
    // the dotted IPv4 tail is two groups written another way
    const n = v4(s.slice(lastColon + 1));
    if (n === null) return null;
    s = `${s.slice(0, lastColon + 1)}${Math.floor(n / 65536).toString(16)}:${(n % 65536).toString(16)}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = (part: string) =>
    part === '' ? [] : part.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
  const head = parse(halves[0] ?? '');
  const rest = halves.length === 2 ? parse(halves[1] ?? '') : [];
  const want = 8;
  let out: number[];
  if (halves.length === 2) {
    const fill = want - head.length - rest.length;
    if (fill < 1) return null;
    out = [...head, ...Array<number>(fill).fill(0), ...rest];
  } else {
    if (head.length !== want) return null;
    out = head;
  }
  if (out.length !== 8 || out.some((h) => Number.isNaN(h))) return null;
  return out;
}

function refusedV6(h: number[]): boolean {
  const [h0 = 0, h1 = 0, h2 = 0, h3 = 0, h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h;
  const embedded = (hi: number, lo: number) => refusedV4(hi * 65536 + lo);
  if (h0 === 0 && h1 === 0 && h2 === 0 && h3 === 0 && h4 === 0) {
    if (h5 === 0xffff) return embedded(h6, h7); // IPv4-mapped
    return true; // ::, ::1, the deprecated IPv4-compatible form
  }
  if (h0 === 0x64 && h1 === 0xff9b) {
    if (h2 === 0 && h3 === 0 && h4 === 0 && h5 === 0) return embedded(h6, h7); // NAT64
    return true; // 64:ff9b:1::/48, local-use NAT64
  }
  if (h0 === 0x2002) return embedded(h1, h2); // 6to4
  if (h0 === 0x2001 && h1 === 0) return true; // Teredo
  if (h0 === 0x2001 && h1 === 0xdb8) return true; // documentation
  if (h0 === 0x100 && h1 === 0 && h2 === 0 && h3 === 0) return true; // discard
  if ((h0 & 0xfe00) === 0xfc00) return true; // ULA fc00::/7
  if ((h0 & 0xffc0) === 0xfe80) return true; // link-local
  if ((h0 & 0xffc0) === 0xfec0) return true; // site-local (deprecated)
  if ((h0 & 0xff00) === 0xff00) return true; // multicast
  return false;
}

/** True for an address the gateway must not connect to (anything that is not an IP is refused too). */
export function isRefusedAddress(ip: string): boolean {
  const n = v4(ip);
  if (n !== null) return refusedV4(n);
  if (!ip.includes(':')) return true;
  const h = expandV6(ip);
  return h === null || refusedV6(h);
}

/** `kind` of an IP literal: 4, 6, or 0 for anything else (names included). */
export function ipKind(s: string): 0 | 4 | 6 {
  if (v4(s) !== null) return 4;
  if (s.includes(':') && expandV6(s) !== null) return 6;
  return 0;
}

/** A host name as compared against the refused names: lower case, no trailing dot, no IPv6 brackets. */
export function normalizeHost(host: string): string {
  let h = host.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  while (h.endsWith('.')) h = h.slice(0, -1);
  return h;
}

/** `::ffff:10.0.0.1` -> `10.0.0.1`, for comparing a peer address with an allowed client. */
export function plainAddress(ip: string): string {
  const m = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  return m?.[1] ?? ip.toLowerCase();
}
