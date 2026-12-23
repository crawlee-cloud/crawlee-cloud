import { describe, expect, it } from 'vitest';
import { freeSubnets, parseNetworkPool } from '../src/proxy/networkPool.js';

const first = (pool: string, used: string[], n = 3) => {
  const out: string[] = [];
  for (const s of freeSubnets(parseNetworkPool(pool), used)) {
    out.push(s);
    if (out.length === n) break;
  }
  return out;
};

describe('RUNNER_NETWORK_POOL', () => {
  it('takes IPv4 CIDRs from /16 to /24 with the network address as base', () => {
    for (const ok of ['10.213.0.0/16', '10.0.0.0/16', '192.168.4.0/22', '10.9.8.0/24'])
      expect(() => parseNetworkPool(ok)).not.toThrow();
  });

  it('refuses anything else', () => {
    for (const bad of [
      '',
      'nope',
      '10.213.0.0',
      '10.213.0.0/15',
      '10.213.0.0/25',
      '10.213.0.0/8',
      '10.213.1.0/16',
      '10.213.0.5/24',
      '10.300.0.0/16',
      'fd00::/16',
      '10.213.0.0/16/1',
    ])
      expect(() => parseNetworkPool(bad), bad).toThrow(/RUNNER_NETWORK_POOL/);
  });
});

describe('freeSubnets', () => {
  it('hands out /24s in order', () => {
    expect(first('10.213.0.0/16', [])).toEqual(['10.213.0.0/24', '10.213.1.0/24', '10.213.2.0/24']);
  });

  it('skips every /24 that any existing network overlaps, whatever its size', () => {
    expect(
      first('10.213.0.0/16', ['10.213.0.0/24', '10.213.1.0/25', '10.213.2.0/23', '172.17.0.0/16'])
    ).toEqual(['10.213.4.0/24', '10.213.5.0/24', '10.213.6.0/24']);
    // a bigger network that covers part of the pool
    expect(first('10.213.0.0/16', ['10.213.0.0/20'], 1)).toEqual(['10.213.16.0/24']);
    // one that covers all of it
    expect(first('10.213.0.0/16', ['10.0.0.0/8'])).toEqual([]);
  });

  it('ignores what is not an IPv4 subnet', () => {
    expect(first('10.213.0.0/16', ['fd00::/64', '', 'junk'], 1)).toEqual(['10.213.0.0/24']);
  });

  it('a /24 pool has one subnet; a /16 has 256', () => {
    expect(first('10.9.8.0/24', [], 5)).toEqual(['10.9.8.0/24']);
    expect([...freeSubnets(parseNetworkPool('10.213.0.0/16'), [])]).toHaveLength(256);
  });
});
