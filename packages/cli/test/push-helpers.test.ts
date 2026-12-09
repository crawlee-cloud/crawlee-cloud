/**
 * Unit tests for the pure helpers behind `crc push`: actor.json
 * validation, --env collection, .env file parsing, and the env-merge
 * precedence (actor.json < --env-file < --env).
 */
import { describe, it, expect, afterEach } from 'vitest';
import fs from 'fs-extra';
import path from 'path';
import os from 'os';
import {
  claimImage,
  validateActorJson,
  collectEnv,
  loadEnvFile,
  dropEmpty,
  pickRepoDigest,
  parseImageId,
  parseRepoDigests,
} from '../src/commands/push.js';

describe('validateActorJson', () => {
  const valid = { actorSpecification: 1, name: 'my-actor', version: '0.1' };

  it('accepts a well-formed actor.json', () => {
    expect(validateActorJson(valid)).toEqual([]);
  });

  it('requires a name', () => {
    expect(validateActorJson({ ...valid, name: undefined as unknown as string })).toEqual([
      'Missing required field: "name"',
    ]);
  });

  it.each(['My-Actor', 'actor_underscore', 'actor.dot', 'actor space', 'ümlaut'])(
    'rejects the invalid name %j',
    (name) => {
      const errors = validateActorJson({ ...valid, name });
      expect(errors).toEqual(['"name" must contain only lowercase letters, numbers, and hyphens']);
    }
  );

  it('accepts lowercase letters, numbers, and hyphens', () => {
    expect(validateActorJson({ ...valid, name: 'actor-2-scraper' })).toEqual([]);
  });

  it('requires actorSpecification', () => {
    const errors = validateActorJson({
      ...valid,
      actorSpecification: undefined as unknown as number,
    });
    expect(errors).toEqual(['Missing required field: "actorSpecification"']);
  });

  it('accumulates multiple findings', () => {
    expect(validateActorJson({} as never)).toHaveLength(2);
  });
});

describe('collectEnv', () => {
  it('accumulates repeated KEY=VALUE pairs', () => {
    const one = collectEnv('A=1', {});
    const two = collectEnv('B=two', one);
    expect(two).toEqual({ A: '1', B: 'two' });
  });

  it('keeps equals signs inside the value', () => {
    expect(collectEnv('URL=https://x.test/?a=b&c=d', {})).toEqual({
      URL: 'https://x.test/?a=b&c=d',
    });
  });

  it('allows an empty value', () => {
    expect(collectEnv('EMPTY=', {})).toEqual({ EMPTY: '' });
  });

  it.each(['NOVALUE', '=starts-with-eq', ''])('throws on malformed input %j', (arg) => {
    expect(() => collectEnv(arg, {})).toThrow(/Expected KEY=VALUE/);
  });
});

describe('loadEnvFile', () => {
  const tmpFiles: string[] = [];

  afterEach(async () => {
    await Promise.all(tmpFiles.splice(0).map((f) => fs.remove(f)));
  });

  async function writeEnvFile(content: string): Promise<string> {
    const file = path.join(await fs.mkdtemp(path.join(os.tmpdir(), 'crc-envfile-')), '.env');
    await fs.writeFile(file, content);
    tmpFiles.push(path.dirname(file));
    return file;
  }

  it('parses assignments, skipping comments and blank lines', async () => {
    const file = await writeEnvFile(
      ['# a comment', '', 'PLAIN=value', '  SPACED = padded ', 'MISSING_EQ', '=no-key'].join('\n')
    );

    expect(await loadEnvFile(file)).toEqual({ PLAIN: 'value', SPACED: 'padded' });
  });

  it('strips matching single and double quotes', async () => {
    const file = await writeEnvFile(
      ['DQ="double quoted"', "SQ='single quoted'", 'MIXED="keep\'em"'].join('\n')
    );

    expect(await loadEnvFile(file)).toEqual({
      DQ: 'double quoted',
      SQ: 'single quoted',
      MIXED: "keep'em",
    });
  });

  it('does not interpolate shell variables', async () => {
    const file = await writeEnvFile('REF=$HOME/sub');
    expect(await loadEnvFile(file)).toEqual({ REF: '$HOME/sub' });
  });

  it('rejects a missing file', async () => {
    await expect(loadEnvFile('/nonexistent/.env')).rejects.toThrow();
  });
});

describe('dropEmpty', () => {
  it('drops undefined and empty-string values', () => {
    expect(dropEmpty({ KEEP: 'x', EMPTY: '', GONE: undefined, ZERO: '0' })).toEqual({
      KEEP: 'x',
      ZERO: '0',
    });
  });
});

describe('env-merge precedence (actor.json < --env-file < --env)', () => {
  it('later sources override earlier ones, empties dropped', () => {
    const actorJsonEnv = { FROM_ACTOR: 'actor', SHARED: 'actor' };
    const envFile = dropEmpty({ SHARED: 'file', FILE_ONLY: 'file', DROPPED: '' });
    const cliFlags = dropEmpty(collectEnv('SHARED=cli', {}));

    // Mirrors the merge in push.ts: base < env-file < -e flags.
    const merged = { ...actorJsonEnv, ...envFile, ...cliFlags };

    expect(merged).toEqual({
      FROM_ACTOR: 'actor',
      FILE_ONLY: 'file',
      SHARED: 'cli',
    });
  });
});

describe('image identity helpers', () => {
  const D = `sha256:${'a'.repeat(64)}`;
  const OTHER = `sha256:${'b'.repeat(64)}`;

  it('pickRepoDigest returns the digest recorded for the pushed repository only', () => {
    expect(
      pickRepoDigest(
        [`ghcr.io/other/actor-x@${OTHER}`, `ghcr.io/org/actor-x@${D}`],
        'ghcr.io/org/actor-x:latest'
      )
    ).toBe(D);
    expect(pickRepoDigest([`ghcr.io/other/actor-x@${OTHER}`], 'ghcr.io/org/actor-x:latest')).toBe(
      undefined
    );
    expect(pickRepoDigest([], 'registry.local:5000/actor-x:v1')).toBe(undefined);
    expect(
      pickRepoDigest([`registry.local:5000/actor-x@${D}`], 'registry.local:5000/actor-x:v1')
    ).toBe(D);
    expect(pickRepoDigest([`ghcr.io/org/actor-x@sha256:bad`], 'ghcr.io/org/actor-x')).toBe(
      undefined
    );
  });

  it('parseImageId accepts only a sha256 image ID', () => {
    expect(parseImageId(`${D}\n`)).toBe(D);
    expect(parseImageId('')).toBe(undefined);
    expect(parseImageId('Error: No such image')).toBe(undefined);
  });

  it('parseRepoDigests reads docker inspect JSON output', () => {
    expect(parseRepoDigests(`["ghcr.io/org/actor-x@${D}"]\n`)).toEqual([
      `ghcr.io/org/actor-x@${D}`,
    ]);
    expect(parseRepoDigests('null')).toEqual([]);
    expect(parseRepoDigests('garbage')).toEqual([]);
  });
});

describe('claimImage (before build/upload)', () => {
  const reply = (status: number, body: unknown) =>
    (async () =>
      new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      })) as unknown as typeof fetch;

  it('posts the image and accepts a claim', async () => {
    let seen: { url: string; init?: RequestInit } | undefined;
    const fetchFn = (async (url: string, init?: RequestInit) => {
      seen = { url, init };
      return new Response('{"data":{}}', { status: 200 });
    }) as unknown as typeof fetch;
    expect(await claimImage('https://api.x', 'tok', 'ghcr.io/a/actor-b:1', fetchFn)).toEqual({
      status: 'claimed',
    });
    expect(seen?.url).toBe('https://api.x/v2/image-claims');
    expect(seen?.init?.method).toBe('POST');
    expect(JSON.parse(seen?.init?.body as string)).toEqual({ image: 'ghcr.io/a/actor-b:1' });
  });

  it("stops on another user's repository, with the API's reason", async () => {
    const res = await claimImage(
      'https://api.x',
      'tok',
      'ghcr.io/a/actor-b:1',
      reply(403, { error: { type: 'insufficient-permissions', message: 'owned by another user' } })
    );
    expect(res).toEqual({
      status: 'denied',
      message: 'owned by another user',
    });
  });

  it('falls back to the status line without an API reason', async () => {
    const res = await claimImage('https://api.x', 'tok', 'x/y', reply(502, 'bad gateway'));
    expect(res).toMatchObject({ status: 'denied' });
    expect((res as { message: string }).message).toMatch(/^Image x\/y can't be pushed: 502/);
  });

  it('treats an API without the endpoint as unsupported', async () => {
    expect(await claimImage('https://api.x', 'tok', 'x/y', reply(404, {}))).toEqual({
      status: 'unsupported',
    });
  });

  it('fails closed when the API is unreachable', async () => {
    const down = (async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    const res = await claimImage('https://api.x', 'tok', 'x/y', down);
    expect(res.status).toBe('denied');
  });
});
