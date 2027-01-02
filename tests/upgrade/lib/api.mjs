/**
 * Processes and storage around the two API versions: build the last release
 * in a git worktree, run a version's migrations, start and stop its API, and
 * list the S3 bucket.
 */

import { execFileSync, spawn } from 'node:child_process';
import { createWriteStream, existsSync } from 'node:fs';
import { join } from 'node:path';
import {
  CreateBucketCommand,
  DeleteObjectsCommand,
  GetObjectCommand,
  ListObjectsV2Command,
  S3Client,
} from '@aws-sdk/client-s3';
import { sha256 } from './diff.mjs';

const run = (cmd, args, opts = {}) =>
  execFileSync(cmd, args, { stdio: ['ignore', 'pipe', 'inherit'], encoding: 'utf8', ...opts });

/**
 * The newest release tag (`vX.Y.Z`, no pre-releases) that does not contain
 * HEAD: on a branch, the newest release, including a patch release tagged on
 * a release branch (v1.7.1 is not an ancestor of main); on a release commit,
 * the release before it. UPGRADE_FROM overrides it.
 */
export function lastReleaseTag(root) {
  if (process.env.UPGRADE_FROM) return process.env.UPGRADE_FROM;
  const tags = run('git', ['tag', '--list', 'v*', '--no-contains', 'HEAD', '--sort=-v:refname'], {
    cwd: root,
  })
    .split('\n')
    .filter((t) => /^v\d+\.\d+\.\d+$/.test(t));
  if (!tags.length) throw new Error('no release tag found (fetch tags: git fetch --tags)');
  return tags[0];
}

/**
 * Checks `tag` out in `dir` (a detached git worktree, reused when it is
 * already at that commit), installs and builds its API.
 */
export function buildRelease(root, tag, dir, log) {
  const want = run('git', ['rev-parse', `${tag}^{commit}`], { cwd: root }).trim();
  if (existsSync(join(dir, '.git'))) {
    const have = run('git', ['rev-parse', 'HEAD'], { cwd: dir }).trim();
    if (have !== want) throw new Error(`${dir} is at ${have}, not ${tag}; remove it first`);
  } else {
    log(`checking out ${tag} in ${dir}`);
    run('git', ['worktree', 'add', '--detach', dir, want], { cwd: root, stdio: 'ignore' });
  }
  if (!existsSync(join(dir, 'packages/api/dist/index.js'))) {
    log(`installing and building ${tag} (npm ci, turbo build of the API)`);
    const env = { ...process.env, TURBO_TELEMETRY_DISABLED: '1', HUSKY: '0' };
    run('npm', ['ci', '--no-audit', '--no-fund', '--ignore-scripts'], {
      cwd: dir,
      env,
      stdio: 'ignore',
    });
    run('npx', ['turbo', 'run', 'build', '--filter=@crawlee-cloud/api'], {
      cwd: dir,
      env,
      stdio: 'ignore',
    });
  }
}

/** Runs `<apiDir>/dist/db/migrate.js` (the built migration) against `databaseUrl`. */
export function migrate(apiDir, env, databaseUrl) {
  return run('node', [join(apiDir, 'dist/db/migrate.js')], {
    cwd: apiDir,
    env: { ...env, DATABASE_URL: databaseUrl },
  });
}

/** Starts `<apiDir>/dist/index.js` and resolves once /health answers. */
export async function startApi({ apiDir, env, port, logFile }) {
  const out = createWriteStream(logFile);
  const child = spawn('node', [join(apiDir, 'dist/index.js')], {
    cwd: apiDir,
    env: { ...env, PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.pipe(out);
  child.stderr.pipe(out);
  let exited = null;
  child.on('exit', (code) => (exited = code ?? -1));
  const base = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 120; i++) {
    if (exited !== null) throw new Error(`API in ${apiDir} exited (${exited}); see ${logFile}`);
    try {
      const r = await fetch(`${base}/health`, { signal: AbortSignal.timeout(2000) });
      if (r.ok) return { base, child, stop: () => stopApi(child) };
    } catch {
      // not up yet
    }
    await new Promise((r) => setTimeout(r, 500));
  }
  child.kill('SIGKILL');
  throw new Error(`API in ${apiDir} did not answer /health on ${base}; see ${logFile}`);
}

export async function stopApi(child) {
  if (child.exitCode !== null) return;
  const done = new Promise((r) => child.once('exit', r));
  child.kill('SIGTERM');
  const timer = setTimeout(() => child.kill('SIGKILL'), 15000);
  await done;
  clearTimeout(timer);
}

export function s3Client(env) {
  return new S3Client({
    endpoint: env.S3_ENDPOINT,
    region: env.S3_REGION || 'us-east-1',
    forcePathStyle: true,
    credentials: { accessKeyId: env.S3_ACCESS_KEY, secretAccessKey: env.S3_SECRET_KEY },
  });
}

async function listAll(s3, bucket) {
  const keys = [];
  let token;
  do {
    const r = await s3.send(new ListObjectsV2Command({ Bucket: bucket, ContinuationToken: token }));
    for (const o of r.Contents ?? []) keys.push(o.Key);
    token = r.IsTruncated ? r.NextContinuationToken : undefined;
  } while (token);
  return keys.sort();
}

/** Creates the bucket if needed and deletes everything in it. */
export async function resetBucket(s3, bucket) {
  try {
    await s3.send(new CreateBucketCommand({ Bucket: bucket }));
  } catch (err) {
    if (!/BucketAlready|already/i.test(`${err.name} ${err.message}`)) throw err;
  }
  const keys = await listAll(s3, bucket);
  for (let i = 0; i < keys.length; i += 1000) {
    await s3.send(
      new DeleteObjectsCommand({
        Bucket: bucket,
        Delete: { Objects: keys.slice(i, i + 1000).map((Key) => ({ Key })) },
      })
    );
  }
}

/** `{ key: sha256 }` of every object in the bucket. */
export async function s3Snapshot(s3, bucket) {
  const out = {};
  for (const Key of await listAll(s3, bucket)) {
    const r = await s3.send(new GetObjectCommand({ Bucket: bucket, Key }));
    out[Key] = sha256(Buffer.from(await r.Body.transformToByteArray()));
  }
  return out;
}
