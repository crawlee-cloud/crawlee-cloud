import { describe, expect, it } from 'vitest';
import { DockerError } from '../src/docker.js';
import { classifyPullError, registryOf, scrubSecrets } from '../src/pullReport.js';

describe('registryOf', () => {
  it.each([
    ['ghcr.io/acme/x@sha256:' + 'a'.repeat(64), 'ghcr.io'],
    ['localhost:5000/x', 'localhost:5000'],
    ['reg.example.com:5000/a/b:1', 'reg.example.com:5000'],
    ['localhost/x', 'localhost'],
    ['acme/actor', 'docker.io'],
    ['ubuntu', 'docker.io'],
    ['ubuntu:22.04', 'docker.io'],
  ])('%s -> %s', (ref, host) => expect(registryOf(ref)).toBe(host));
});

describe('classifyPullError', () => {
  it.each([401, 403, 404])('status %i is denied', (s) => {
    expect(classifyPullError(new DockerError('x', s)).outcome).toBe('denied');
  });
  it.each([
    'pull x: unauthorized: authentication required',
    'pull x: denied: requested access to the resource is denied',
    'pull x: manifest unknown',
    'pull x: repository does not exist or not found',
  ])('message %s is denied', (m) => {
    expect(classifyPullError(new Error(m)).outcome).toBe('denied');
  });
  it.each([
    [new DockerError('boom', 500)],
    [new DockerError('boom', 503)],
    [new Error('POST /images/create: timed out')],
    [new Error('connect ECONNREFUSED')],
    ['a string'],
    [null],
  ])('%s is failed', (e) => {
    expect(classifyPullError(e).outcome).toBe('failed');
  });
  it('caps detail at 512 and scrubs secrets', () => {
    const r = classifyPullError(new Error('s3cret ' + 'x'.repeat(1000)), ['s3cret']);
    expect(r.detail.length).toBeLessThanOrEqual(512);
    expect(r.detail).not.toContain('s3cret');
  });
});

describe('scrubSecrets', () => {
  it('removes headers, tokens and given secrets', () => {
    const t = scrubSecrets(
      'Authorization: Basic QWxhZGRpbjpvcGVu\nx-registry-auth: abc123==\nBearer tok.en_1 password=pw1 "password":"pw2" pw3xyz',
      ['pw3xyz']
    );
    expect(t).not.toMatch(/QWxhZGRpbjpvcGVu|abc123|tok\.en|pw1|pw2|pw3xyz/);
  });
  it('ignores empty or very short secrets', () => {
    expect(scrubSecrets('a b c', ['', 'a'])).toBe('a b c');
  });
});
