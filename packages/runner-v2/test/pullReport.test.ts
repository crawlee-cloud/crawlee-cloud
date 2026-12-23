import { describe, expect, it } from 'vitest';
import { DockerError } from '../src/docker.js';
import { registryHostOf } from '../src/allowedImages.js';
import { classifyPullError, scrubSecrets } from '../src/pullReport.js';

describe('registryHostOf', () => {
  it.each([
    ['ghcr.io/acme/x@sha256:' + 'a'.repeat(64), 'ghcr.io'],
    ['localhost:5000/x', 'localhost:5000'],
    ['reg.example.com:5000/a/b:1', 'reg.example.com:5000'],
    ['localhost/x', 'localhost'],
    ['acme/actor', 'docker.io'],
    ['ubuntu', 'docker.io'],
    ['ubuntu:22.04', 'docker.io'],
  ])('%s -> %s', (ref, host) => expect(registryHostOf(ref)).toBe(host));
});

describe('classifyPullError', () => {
  it.each([401, 403, 404])('status %i is denied with a fixed detail', (s) => {
    expect(classifyPullError(new DockerError('anything', s))).toEqual({
      outcome: 'denied',
      detail: `registry returned ${s}`,
    });
  });
  it.each([
    'pull x: unauthorized: authentication required',
    'pull x: denied: requested access to the resource is denied',
    'pull x: manifest unknown',
    'pull x: not found: manifest unknown: manifest unknown',
  ])('explicit daemon message %s is denied', (m) => {
    expect(classifyPullError(new Error(m))).toEqual({
      outcome: 'denied',
      detail: 'registry refused the pull',
    });
  });
  it.each([
    'dial tcp: lookup host404.example.com: no such host',
    'pull x: repository not found in some other sense',
    'error 401 happened',
    'HTTP 403',
  ])('a bare number or "not found" in %s is not denied', (m) => {
    expect(classifyPullError(new Error(m)).outcome).toBe('failed');
  });
  it('a timeout naming a host with 404 in it is failed, with the seconds only', () => {
    expect(
      classifyPullError(
        new Error(
          'docker POST /images/create?fromImage=h404.example.com/x timed out after 1800000 ms'
        )
      )
    ).toEqual({ outcome: 'failed', detail: 'pull timed out after 1800s' });
  });
  it.each([
    [new DockerError('boom', 500), 'registry returned 500'],
    [new DockerError('boom', 503), 'registry returned 503'],
    [Object.assign(new Error('x'), { code: 'ECONNRESET' }), 'network error (ECONNRESET)'],
    [new Error('connect ECONNREFUSED 10.0.0.1:443'), 'network error (ECONNREFUSED)'],
    [Object.assign(new Error('x'), { code: 'weird;secret' }), 'pull failed'],
    ['a string', 'pull failed'],
    [null, 'pull failed'],
  ])('%s is failed with a fixed detail', (e, detail) => {
    expect(classifyPullError(e)).toEqual({ outcome: 'failed', detail });
  });
  it.each([
    'unauthorized Authorization: Basic dXNlcjpwYXNzd29yZA==',
    'unauthorized Bearer eyJhbGciOi.payload.sig',
    'unauthorized identitytoken: idtok-value-123',
    'unauthorized identitytoken=idtok-value-123',
    'unauthorized {\\"password\\":\\"p\\\\\\"w\\"}',
  ])('never lets daemon text through: %s', (m) => {
    for (const status of [undefined, 401, 500]) {
      const e = status === undefined ? new Error(m) : new DockerError(m, status);
      const r = classifyPullError(e);
      expect(r.detail).toMatch(/^(registry refused the pull|registry returned \d{3}|pull failed)$/);
    }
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
