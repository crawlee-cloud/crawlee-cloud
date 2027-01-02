/**
 * The image pin `crc push` records survives a dashboard settings save (#170).
 *
 * `crc push` stores `defaultRunOptions.imageDigest` / `imageId` next to the
 * image; the runner runs `repo@imageDigest` (or checks the local image ID).
 * The API never returns the pin, so the dashboard cannot send it back: it
 * leaves `image` out when the operator didn't change it, and a write without
 * `image` keeps the stored image and pin. A write WITH `image` (a deploy, a
 * changed image, a legacy `crc push` with no digest) still replaces both, so
 * a digest-less push does not keep running the previous build.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { ApifyClient } from 'apify-client';
import type { FastifyInstance } from 'fastify';
import {
  createTestApp,
  runMigrations,
  createTestUser,
  cleanDatabase,
  ensureS3Bucket,
} from './setup.js';

const IMAGE = 'ghcr.io/alice/pin:latest';
const DIGEST = `sha256:${'d'.repeat(64)}`;
const IMAGE_ID = `sha256:${'e'.repeat(64)}`;

describe('image pin across dashboard saves (integration, #170)', () => {
  let app: FastifyInstance;
  let baseUrl: string;
  let alice: { userId: string; token: string };
  let seq = 0;

  const api = (method: string, path: string, body?: unknown) =>
    fetch(`${baseUrl}/v2${path}`, {
      method,
      headers: {
        authorization: `Bearer ${alice.token}`,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });

  /** What the runner reads: the stored default_run_options, pin included. */
  async function stored(actorId: string): Promise<Record<string, unknown> | null> {
    const { pool } = await import('../../src/db/index.js');
    const res = await pool.query<{ default_run_options: Record<string, unknown> | null }>(
      'SELECT default_run_options FROM actors WHERE id = $1',
      [actorId]
    );
    return res.rows[0]!.default_run_options;
  }

  async function builds(actorId: string): Promise<{ image_name: string; image_digest: string }[]> {
    const { pool } = await import('../../src/db/index.js');
    const res = await pool.query<{ image_name: string; image_digest: string }>(
      `SELECT image_name, image_digest FROM actor_builds WHERE actor_id = $1
       ORDER BY created_at`,
      [actorId]
    );
    return res.rows;
  }

  /** `crc push` of a pushed image: POST /v2/acts with image + registry digest. */
  async function pushPinned(pin: Record<string, string> = { imageDigest: DIGEST }) {
    const name = `pin-${++seq}`;
    const res = await api('POST', '/acts', {
      name,
      defaultRunOptions: { image: IMAGE, memoryMbytes: 1024, ...pin },
    });
    expect(res.status).toBe(201);
    return ((await res.json()) as { data: { id: string } }).data.id;
  }

  beforeAll(async () => {
    await ensureS3Bucket();
    app = await createTestApp();
    await runMigrations();
    await cleanDatabase();
    baseUrl = (await app.listen({ port: 0, host: '127.0.0.1' })).replace(/\/$/, '');
    alice = await createTestUser('alice-170@test.local', 'pw-alice-170', 'alice');
  });

  afterAll(async () => {
    await cleanDatabase();
    await app.close();
  });

  it("the dashboard's save (no image) keeps the image and its digest, and records no build", async () => {
    const actorId = await pushPinned();
    // The dashboard's request shape for an unchanged image (configRunOptions).
    const res = await api('PUT', `/acts/${actorId}`, {
      title: 'Pinned',
      defaultRunOptions: { memoryMbytes: 2048, envVars: { A: '1' } },
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { data: { defaultRunOptions: Record<string, unknown> } };
    // The pin stays write-only.
    expect(body.data.defaultRunOptions).toEqual({
      image: IMAGE,
      memoryMbytes: 2048,
      envVars: { A: '1' },
    });

    expect(await stored(actorId)).toEqual({
      image: IMAGE,
      imageDigest: DIGEST,
      memoryMbytes: 2048,
      envVars: { A: '1' },
    });
    expect(await builds(actorId)).toEqual([{ image_name: IMAGE, image_digest: DIGEST }]);
  });

  it('keeps a local image ID pin the same way', async () => {
    const actorId = await pushPinned({ imageId: IMAGE_ID });
    expect((await api('PUT', `/acts/${actorId}`, { defaultRunOptions: {} })).status).toBe(200);
    expect(await stored(actorId)).toEqual({ image: IMAGE, imageId: IMAGE_ID });
  });

  it('a write without image cannot set a pin of its own', async () => {
    const actorId = await pushPinned();
    const other = `sha256:${'f'.repeat(64)}`;
    const res = await api('PUT', `/acts/${actorId}`, {
      defaultRunOptions: { imageDigest: other, imageId: IMAGE_ID },
    });
    expect(res.status).toBe(200);
    expect(await stored(actorId)).toEqual({ image: IMAGE, imageDigest: DIGEST });
  });

  it('a changed image replaces the pin (the new tag runs unpinned)', async () => {
    const actorId = await pushPinned();
    const res = await api('PUT', `/acts/${actorId}`, {
      defaultRunOptions: { image: 'ghcr.io/alice/pin:v2', memoryMbytes: 1024 },
    });
    expect(res.status).toBe(200);
    expect(await stored(actorId)).toEqual({ image: 'ghcr.io/alice/pin:v2', memoryMbytes: 1024 });
  });

  it('image: null clears the image and its pin', async () => {
    const actorId = await pushPinned();
    const res = await api('PUT', `/acts/${actorId}`, {
      defaultRunOptions: { image: null, memoryMbytes: 1024 },
    });
    expect(res.status).toBe(200);
    expect(await stored(actorId)).toEqual({ memoryMbytes: 1024 });
  });

  it('a legacy crc push (same image, no digest) still drops the pin', async () => {
    const actorId = await pushPinned();
    const name = `pin-${seq}`;
    const res = await api('POST', '/acts', {
      name,
      defaultRunOptions: { image: IMAGE, memoryMbytes: 1024 },
    });
    expect(res.status).toBe(200);
    expect(await stored(actorId)).toEqual({ image: IMAGE, memoryMbytes: 1024 });
  });

  it('a POST upsert without image keeps the pin too', async () => {
    const actorId = await pushPinned();
    const res = await api('POST', '/acts', {
      name: `pin-${seq}`,
      defaultRunOptions: { timeoutSecs: 60 },
    });
    expect(res.status).toBe(200);
    expect(await stored(actorId)).toEqual({ image: IMAGE, imageDigest: DIGEST, timeoutSecs: 60 });
  });

  it('a version sent with image-less options records the build with the kept image and digest', async () => {
    const actorId = await pushPinned();
    const res = await api('PUT', `/acts/${actorId}`, {
      defaultRunOptions: { memoryMbytes: 512 },
      version: '0.2',
    });
    expect(res.status).toBe(200);
    expect(await stored(actorId)).toEqual({
      image: IMAGE,
      imageDigest: DIGEST,
      memoryMbytes: 512,
    });
    const rows = await builds(actorId);
    expect(rows).toHaveLength(2);
    expect(rows[1]).toEqual({ image_name: IMAGE, image_digest: DIGEST });
  });

  it('an actorDefinition with image-less options uses the kept image', async () => {
    const actorId = await pushPinned();
    const res = await api('PUT', `/acts/${actorId}`, {
      defaultRunOptions: { memoryMbytes: 512 },
      actorDefinition: { actorSpecification: 1, name: `pin-${seq}`, version: '0.0' },
    });
    expect(res.status).toBe(200);
  });

  it("apify-client's actor.update({ defaultRunOptions }) no longer wipes the image", async () => {
    const actorId = await pushPinned();
    const client = new ApifyClient({ token: alice.token, baseUrl });
    await client.actor(actorId).update({ defaultRunOptions: { memoryMbytes: 4096 } } as never);
    expect(await stored(actorId)).toEqual({
      image: IMAGE,
      imageDigest: DIGEST,
      memoryMbytes: 4096,
    });
  });
});
