/** Job spec hard refusals: allowlist bypass attempts, each one refused. */
import { describe, expect, it } from 'vitest';
import { checkJobSpec, type JobSpecRefusal } from '../src/index.js';

const IMAGE = `registry.example.com/acme/scraper@sha256:${'b'.repeat(64)}`;
const ALLOWLIST = ['registry.example.com/acme/'];
const POLICY = { volumePrefix: 'ccrun-abc-' };

describe('checkJobSpec allowlist', () => {
  it.each<[string, Record<string, unknown>, JobSpecRefusal]>([
    ['network container:abc', { networkMode: 'container:abc' }, 'shared_namespace'],
    ['pid container:abc', { pidMode: 'container:abc' }, 'shared_namespace'],
    ['ipc container:abc', { ipcMode: 'container:abc' }, 'shared_namespace'],
    ['network host', { networkMode: 'host' }, 'host_network'],
    ['pid host', { pidMode: 'host' }, 'host_pid'],
    ['ipc host', { ipcMode: 'host' }, 'host_ipc'],
    ['named network', { networkMode: 'some-user-network' }, 'network_mode_not_allowed'],
    ['ipc shareable', { ipcMode: 'shareable' }, 'ipc_mode_not_allowed'],
    ['pid non-string', { pidMode: 1 }, 'pid_mode_not_allowed'],
    // Docker rejects it at create ("invalid PID mode: private").
    ['pid private', { pidMode: 'private' }, 'pid_mode_not_allowed'],
    [
      'too many security options',
      { securityOpt: Array(17).fill('no-new-privileges') },
      'security_options',
    ],
    ['seccomp=unconfined', { securityOpt: ['seccomp=unconfined'] }, 'security_options'],
    ['seccomp:unconfined', { securityOpt: ['seccomp:unconfined'] }, 'security_options'],
    ['seccomp profile path', { securityOpt: ['seccomp=/tmp/allow-all.json'] }, 'security_options'],
    ['apparmor=unconfined', { securityOpt: ['apparmor=unconfined'] }, 'security_options'],
    ['label=disable', { securityOpt: ['label=disable'] }, 'security_options'],
    ['label:type', { securityOpt: ['label:type:spc_t'] }, 'security_options'],
    ['systempaths=unconfined', { securityOpt: ['systempaths=unconfined'] }, 'security_options'],
    ['no-new-privileges:false', { securityOpt: ['no-new-privileges:false'] }, 'security_options'],
    ['securityOpt not an array', { securityOpt: 'no-new-privileges' }, 'security_options'],
    ['UsernsMode', { UsernsMode: 'host' }, 'unknown_field'],
    ['usernsMode', { usernsMode: 'host' }, 'unknown_field'],
    ['CgroupParent', { CgroupParent: '/' }, 'unknown_field'],
    ['cgroupnsMode', { cgroupnsMode: 'host' }, 'unknown_field'],
    ['Sysctls', { Sysctls: { 'kernel.x': '1' } }, 'unknown_field'],
    ['Devices (Docker casing)', { Devices: [{ PathOnHost: '/dev/kvm' }] }, 'unknown_field'],
    ['CapAdd (Docker casing)', { CapAdd: ['ALL'] }, 'unknown_field'],
    ['Privileged (Docker casing)', { Privileged: true }, 'unknown_field'],
    ['Binds', { Binds: ['/:/host'] }, 'unknown_field'],
    ['binds', { binds: ['/:/host'] }, 'host_mount'],
    ['privileged', { privileged: true }, 'privileged'],
    ['privileged as a string', { privileged: 'true' }, 'privileged'],
    ['devices', { devices: ['/dev/kvm'] }, 'devices'],
    ['capAdd', { capAdd: ['NET_ADMIN'] }, 'added_capabilities'],
    ['bind mount', { mounts: [{ type: 'bind', source: '/', target: '/h' }] }, 'host_mount'],
    [
      'docker socket',
      { mounts: [{ type: 'bind', source: '/run/docker.sock', target: '/s' }] },
      'docker_socket',
    ],
    [
      'volume with a path source',
      { mounts: [{ type: 'volume', source: '/etc', target: '/e' }] },
      'host_mount',
    ],
    [
      'mount with extra options',
      { mounts: [{ type: 'volume', source: 'v', target: '/v', propagation: 'shared' }] },
      'invalid_mount',
    ],
    [
      'mount of unknown type',
      { mounts: [{ type: 'npipe', source: 'x', target: '/x' }] },
      'invalid_mount',
    ],
    ['relative mount target', { mounts: [{ type: 'tmpfs', target: 'tmp' }] }, 'invalid_mount'],
    ['mounts not an array', { mounts: 'x' }, 'invalid_mount'],
    ['image tag only', { image: 'registry.example.com/acme/scraper:latest' }, 'image_not_pinned'],
    ['image missing', { image: undefined }, 'image_not_pinned'],
  ])('refuses %s', (_name, extra, refusal) => {
    const check = checkJobSpec({ image: IMAGE, ...extra }, ALLOWLIST);
    expect(check.ok).toBe(false);
    expect(check.refusals).toContain(refusal);
    expect(check.vetted).toBeUndefined();
  });

  it('refuses a non-object', () => {
    expect(checkJobSpec(null, ALLOWLIST).refusals).toEqual(['not_an_object']);
    expect(checkJobSpec([], ALLOWLIST).refusals).toEqual(['not_an_object']);
  });

  it('names refused unknown fields', () => {
    expect(
      checkJobSpec({ image: IMAGE, Sysctls: {}, CgroupParent: '/' }, ALLOWLIST).unknownFields
    ).toEqual(['Sysctls', 'CgroupParent']);
  });

  it.each<[string, Record<string, unknown>]>([
    ['minimal', {}],
    ['bridge network', { networkMode: 'bridge' }],
    ['no network', { networkMode: 'none' }],
    ['private ipc', { ipcMode: 'private' }],
    ['empty pid/ipc', { pidMode: '', ipcMode: '' }],
    ['ipc none', { ipcMode: 'none' }],
    ['no-new-privileges', { securityOpt: ['no-new-privileges', 'no-new-privileges:true'] }],
    ['harmless named fields', { privileged: false, devices: [], capAdd: [] }],
  ])('accepts %s', (_name, extra) => {
    const check = checkJobSpec({ image: IMAGE, ...extra }, ALLOWLIST);
    expect(check).toMatchObject({ ok: true, refusals: [] });
  });

  it('returns a vetted spec built from known fields only', () => {
    const check = checkJobSpec(
      {
        image: IMAGE,
        networkMode: 'none',
        privileged: false,
        mounts: [
          { type: 'volume', source: 'ccrun-abc-storage', target: '/storage' },
          { type: 'tmpfs', target: '/tmp' },
        ],
        securityOpt: ['no-new-privileges'],
      },
      ALLOWLIST,
      POLICY
    );
    expect(check.vetted).toEqual({
      image: IMAGE,
      networkMode: 'none',
      mounts: [
        { type: 'volume', source: 'ccrun-abc-storage', target: '/storage' },
        { type: 'tmpfs', target: '/tmp' },
      ],
      securityOpt: ['no-new-privileges'],
    });
    expect(check.vetted).not.toHaveProperty('privileged');
  });
});

describe('checkJobSpec volumes (runner-named, per-run prefix)', () => {
  const vol = (source: string) => ({
    image: IMAGE,
    mounts: [{ type: 'volume', source, target: '/v' }],
  });

  it.each<[string, string]>([
    ["the runner's own state volume", 'crawlee-runner-state'],
    ["the runner's spool volume", 'runner-spool'],
    ["another run's volume", 'ccrun-xyz-storage'],
    ['a run whose ID extends this one', 'ccrun-abcd-storage'],
    ['the bare prefix', 'ccrun-abc-'],
    ['a pre-existing local-driver volume', 'hostpath-data'],
  ])('refuses %s', (_name, source) => {
    const check = checkJobSpec(vol(source), ALLOWLIST, POLICY);
    expect(check.ok).toBe(false);
    expect(check.refusals).toEqual(['volume_not_allowed']);
  });

  it("accepts this run's volume", () => {
    const check = checkJobSpec(vol('ccrun-abc-storage'), ALLOWLIST, POLICY);
    expect(check.ok).toBe(true);
    expect(check.vetted?.mounts).toEqual([
      { type: 'volume', source: 'ccrun-abc-storage', target: '/v' },
    ]);
  });

  it('refuses every volume without a valid prefix', () => {
    expect(checkJobSpec(vol('ccrun-abc-storage'), ALLOWLIST).refusals).toEqual([
      'volume_not_allowed',
    ]);
    // A prefix without a trailing separator could match other runs: unusable.
    expect(
      checkJobSpec(vol('ccrun-abc-storage'), ALLOWLIST, { volumePrefix: 'ccrun-abc' }).refusals
    ).toEqual(['volume_not_allowed']);
    // tmpfs needs no prefix.
    expect(
      checkJobSpec({ image: IMAGE, mounts: [{ type: 'tmpfs', target: '/tmp' }] }, ALLOWLIST).ok
    ).toBe(true);
  });
});
