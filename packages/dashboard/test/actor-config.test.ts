/**
 * The config panel's defaultRunOptions payload (#170).
 *
 * After a `crc push` the stored options hold the image's pin (imageDigest /
 * imageId), which the API never returns. The API keeps the stored image and
 * pin when a write leaves `image` out, and replaces both when it sends one,
 * so the property protected here is: a save that did not touch the image
 * field never sends `image`.
 */
import { describe, it, expect } from 'vitest';
import { configRunOptions, type RunOptionsForm } from '@/lib/actor-config';

const IMAGE = 'ghcr.io/acme/actor-x:latest';

const form = (overrides: Partial<RunOptionsForm> = {}): RunOptionsForm => ({
  image: IMAGE,
  build: '',
  timeoutSecs: '',
  memoryMbytes: '',
  envVars: [],
  ...overrides,
});

describe('configRunOptions', () => {
  it('leaves an unchanged image out, so the stored pin is kept', () => {
    const options = configRunOptions(form({ memoryMbytes: 2048 }), IMAGE);
    expect('image' in options).toBe(false);
    expect(options.memoryMbytes).toBe(2048);
    // Sent as JSON: no image key on the wire either.
    expect(JSON.parse(JSON.stringify(options))).toEqual({ memoryMbytes: 2048 });
  });

  it('sends a changed image, which replaces the stored one and its pin', () => {
    const options = configRunOptions(form({ image: 'ghcr.io/acme/actor-x:v2' }), IMAGE);
    expect(options.image).toBe('ghcr.io/acme/actor-x:v2');
  });

  it('sends image: null when the field was cleared', () => {
    const options = configRunOptions(form({ image: '' }), IMAGE);
    expect(options.image).toBeNull();
    expect(JSON.stringify(options)).toContain('"image":null');
  });

  it('sends an image set on an actor that had none', () => {
    expect(configRunOptions(form(), undefined).image).toBe(IMAGE);
  });

  it('leaves the image out for an actor with no image and an empty field', () => {
    expect('image' in configRunOptions(form({ image: '' }), undefined)).toBe(false);
  });

  it('keeps the other fields as before: empties left out, env keys trimmed', () => {
    const options = configRunOptions(
      form({
        build: 'beta',
        timeoutSecs: 600,
        envVars: [
          { key: ' A ', value: '1' },
          { key: '  ', value: 'ignored' },
        ],
      }),
      IMAGE
    );
    expect(JSON.parse(JSON.stringify(options))).toEqual({
      build: 'beta',
      timeoutSecs: 600,
      envVars: { A: '1' },
    });
    expect(configRunOptions(form(), IMAGE).envVars).toBeUndefined();
  });
});
