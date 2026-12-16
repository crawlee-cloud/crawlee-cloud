/** The address policy shared by the spec check and the runner's proxy gateway. */
import { describe, expect, it } from 'vitest';
import { expandV6, ipKind, isRefusedAddress, normalizeHost, plainAddress } from '../src/index.js';

describe('isRefusedAddress', () => {
  it.each([
    '0.0.0.0',
    '0.1.2.3',
    '10.1.2.3',
    '100.64.0.1',
    '127.0.0.1',
    '127.255.255.254',
    '169.254.169.254',
    '172.16.0.1',
    '172.31.255.255',
    '192.0.0.10',
    '192.0.2.1',
    '192.168.0.1',
    '198.18.0.1',
    '198.51.100.2',
    '203.0.113.9',
    '224.0.0.1',
    '255.255.255.255',
    '::',
    '::1',
    '::127.0.0.1',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '::ffff:10.0.0.1',
    '64:ff9b::a00:1',
    '2002:a00:1::',
    '2001:db8::1',
    'fc00::1',
    'fd12:3456::1',
    'fe80::1',
    'fe80::1%eth0',
    'fec0::1',
    'ff02::1',
    '::ffff:0:7f00:1',
    '::ffff:0:1.1.1.1',
    '64:ff9b::7f00:1',
    '64:ff9b::101:101',
    '100::1',
    '2001::1',
    '2001:0:4136:e378::1',
    '2001:1ff::1',
    '4000::1',
    'not-an-ip',
    '',
    '010.0.0.1',
    '1.2.3',
  ])('refuses %s', (ip) => expect(isRefusedAddress(ip)).toBe(true));

  it.each([
    '1.1.1.1',
    '8.8.8.8',
    '172.32.0.1',
    '203.0.114.7',
    '2606:4700::1111',
    '2a00:1450:4001::200e',
    '2001:200::1',
  ])('allows %s', (ip) => expect(isRefusedAddress(ip)).toBe(false));
});

describe('address helpers', () => {
  it('classifies', () => {
    expect(ipKind('1.2.3.4')).toBe(4);
    expect(ipKind('::1')).toBe(6);
    expect(ipKind('a.example')).toBe(0);
  });
  it('expands IPv6', () => {
    expect(expandV6('::1')).toEqual([0, 0, 0, 0, 0, 0, 0, 1]);
    expect(expandV6('::ffff:1.2.3.4')).toEqual([0, 0, 0, 0, 0, 0xffff, 0x102, 0x304]);
    expect(expandV6('1::2::3')).toBeNull();
  });
  it('normalizes hosts', () => {
    expect(normalizeHost('Api.Example.COM.')).toBe('api.example.com');
    expect(normalizeHost('[::1]')).toBe('::1');
  });
  it('turns IPv4-mapped and -translated addresses into dotted IPv4, whatever the spelling', () => {
    expect(plainAddress('::ffff:1.2.3.4')).toBe('1.2.3.4');
    expect(plainAddress('::ffff:7f00:1')).toBe('127.0.0.1');
    expect(plainAddress('0:0:0:0:0:FFFF:0A00:0001')).toBe('10.0.0.1');
    expect(plainAddress('[::ffff:7f00:1]')).toBe('127.0.0.1');
    expect(plainAddress('::ffff:0:7f00:1')).toBe('127.0.0.1');
    expect(plainAddress('::ffff:0:10.0.0.1')).toBe('10.0.0.1');
    expect(plainAddress('FE80::1%eth0')).toBe('fe80::1');
    expect(plainAddress('2a00::1')).toBe('2a00::1');
    expect(plainAddress('1.2.3.4')).toBe('1.2.3.4');
  });
});
