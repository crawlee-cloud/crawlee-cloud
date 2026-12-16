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
    part === ''
      ? []
      : part.split(':').map((h) => (/^[0-9a-f]{1,4}$/.test(h) ? parseInt(h, 16) : NaN));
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

/**
 * Deny by default: only global unicast (2000::/3) is eligible at all, which alone excludes ::/8 (unspecified,
 * loopback, IPv4-compatible, -mapped and -translated), 64:ff9b::/96 NAT64, 100::/64, fc00::/7, fe80::/10, fec0::/10
 * and ff00::/8. Every form that embeds an IPv4 address is refused outright rather than judged by that address
 * (NAT64, 6to4, Teredo, mapped, translated): a run has no business reaching IPv4 through them, and judging the
 * embedded address would trust a translator this side does not control.
 *
 * The same policy, rule for rule, as `isBlockedIp` in the two safe-http copies (packages/runner and packages/api);
 * packages/runner/test/address-policy-parity.test.ts runs them all against the same vectors so they cannot drift
 * apart.
 */
function refusedV6(h: number[]): boolean {
  const [h0 = 0, h1 = 0, , , h4 = 0, h5 = 0] = h;
  const zero = (n: number) => h.slice(0, n).every((x) => x === 0);
  if (zero(5) && (h5 === 0 || h5 === 0xffff)) return true; // ::/96 and IPv4-mapped ::ffff:0:0/96
  if (zero(4) && h4 === 0xffff && h5 === 0) return true; // IPv4-translated (SIIT) ::ffff:0:0:0/96
  if ((h0 & 0xe000) !== 0x2000) return true; // outside global unicast 2000::/3
  if (h0 === 0x2002) return true; // 6to4
  if (h0 === 0x2001 && h1 < 0x0200) return true; // 2001::/23 IETF protocol assignments (Teredo 2001::/32 included)
  if (h0 === 0x2001 && h1 === 0x0db8) return true; // documentation
  return false;
}

/**
 * True for an address the gateway must not connect to. Accepts brackets and a zone id; anything that is not a
 * well-formed IP literal is refused (fail closed).
 */
export function isRefusedAddress(ip: string): boolean {
  let s = ip.trim();
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  const n = v4(s);
  if (n !== null) return refusedV4(n);
  if (!s.includes(':')) return true;
  const h = expandV6(s);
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

/**
 * The form a peer address is compared in: an IPv4-mapped (`::ffff:a.b.c.d`, `::ffff:7f00:1`, any spelling) or
 * IPv4-translated (`::ffff:0:a.b.c.d`) address becomes its dotted IPv4; other IPv6 addresses are lower case, zone
 * dropped, without brackets; anything else is returned lower case.
 */
export function plainAddress(ip: string): string {
  const s = normalizeHost(ip);
  if (!s.includes(':')) return s;
  const h = expandV6(s);
  if (!h) return s;
  const [, , , , h4 = 0, h5 = 0, h6 = 0, h7 = 0] = h;
  const zero = (n: number) => h.slice(0, n).every((x) => x === 0);
  if ((zero(5) && h5 === 0xffff) || (zero(4) && h4 === 0xffff && h5 === 0))
    return `${h6 >> 8}.${h6 & 255}.${h7 >> 8}.${h7 & 255}`;
  const zone = s.indexOf('%');
  return zone === -1 ? s : s.slice(0, zone);
}
