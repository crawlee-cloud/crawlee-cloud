/**
 * The runner-v2 proxy gateway refuses addresses with `isRefusedAddress` (packages/runner-protocol/src/addresses.ts);
 * outbound webhooks refuse them with `isBlockedIp` (this package's safe-http.ts, byte-identical to the API's copy).
 * The packages share no runtime dependency, so the two are separate code with one policy. This test keeps them in
 * step: any address on which they disagree fails it.
 */
import { describe, expect, it } from 'vitest';
import { isBlockedIp } from '../src/safe-http.js';
import { isRefusedAddress } from '../../runner-protocol/src/addresses.js';

function prng(seed: number): () => number {
  let s = seed >>> 0;
  return () => {
    s = (Math.imul(s ^ (s >>> 15), 0x2c1b3c6d) + 0x9e3779b9) >>> 0;
    return s;
  };
}

const fixed = [
  '0.0.0.0',
  '1.1.1.1',
  '8.8.8.8',
  '10.0.0.1',
  '100.64.0.1',
  '100.128.0.1',
  '127.0.0.1',
  '169.254.169.254',
  '172.15.255.255',
  '172.16.0.0',
  '172.31.255.255',
  '172.32.0.0',
  '192.0.0.1',
  '192.0.2.1',
  '192.88.99.1',
  '192.168.1.1',
  '198.17.255.255',
  '198.18.0.1',
  '198.20.0.0',
  '198.51.100.1',
  '203.0.113.1',
  '203.0.114.1',
  '223.255.255.255',
  '224.0.0.1',
  '240.0.0.1',
  '255.255.255.255',
  '::',
  '::1',
  '::127.0.0.1',
  '::ffff:127.0.0.1',
  '::ffff:7f00:1',
  '::ffff:1.1.1.1',
  '::ffff:0:7f00:1',
  '::ffff:0:1.1.1.1',
  '64:ff9b::7f00:1',
  '64:ff9b::101:101',
  '100::1',
  '2001::1',
  '2001:0:4136:e378::1',
  '2001:1ff::1',
  '2001:200::1',
  '2001:db8::1',
  '2002:a00:1::1',
  '2400:cb00::1',
  '2606:4700::1111',
  '2a00:1450::1',
  '3fff::1',
  '4000::1',
  'fc00::1',
  'fd12::1',
  'fe80::1',
  'fe80::1%eth0',
  'fec0::1',
  'ff02::1',
  '[::1]',
  '[2a00:1450::1]',
  'not-an-ip',
  '',
  '1.2.3',
  '1.2.3.4.5',
  '256.1.1.1',
  '1::2::3',
];

function generated(): string[] {
  const r = prng(0x5eed);
  const out: string[] = [];
  for (let i = 0; i < 4000; i++) {
    const n = r();
    out.push([n >>> 24, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.'));
  }
  const firsts = [
    0, 0x64, 0x100, 0x1fff, 0x2000, 0x2001, 0x2002, 0x2400, 0x2a00, 0x3fff, 0x4000, 0xfc00, 0xfe80,
    0xff00,
  ];
  for (let i = 0; i < 4000; i++) {
    const h = Array.from({ length: 8 }, () => r() & 0xffff);
    if (i % 2 === 0) h[0] = firsts[r() % firsts.length] ?? 0;
    if (i % 5 === 0) h[1] = r() % 0x300; // around the 2001::/23 edge
    if (i % 7 === 0) h.fill(0, 0, 5);
    if (i % 11 === 0) {
      h.fill(0, 0, 4);
      h[4] = 0xffff;
      h[5] = 0;
    }
    out.push(h.map((x) => x.toString(16)).join(':'));
  }
  return out;
}

describe('address policy parity', () => {
  it('isRefusedAddress and isBlockedIp agree on every vector', () => {
    const disagree = [...fixed, ...generated()].filter(
      (ip) => isRefusedAddress(ip) !== isBlockedIp(ip)
    );
    expect(disagree).toEqual([]);
  });
});
