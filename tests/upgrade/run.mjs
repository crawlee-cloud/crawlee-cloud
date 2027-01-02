#!/usr/bin/env node
/**
 * Upgrade and compatibility check (#217, item 2). See README.md.
 *
 *   1. Build the last release's API, migrate a fresh database with it, start
 *      it and seed representative data; snapshot every table and S3.
 *   2. Clone that database, migrate the clone with this checkout: nothing may
 *      be lost or changed beyond intended-changes.json. Migrate again: schema
 *      and data must not change at all.
 *   3. Serve the un-migrated database with the release and the migrated one
 *      with this checkout, send requests.json to both, and fail on any
 *      difference intended-differences.json does not list.
 *
 * Needs PostgreSQL (a role that may create databases), Redis and S3, the
 * same services as the API integration tests, plus `pg_dump` and a prior
 * `npm run build`.
 */

import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildRelease,
  lastReleaseTag,
  migrate,
  resetBucket,
  s3Client,
  s3Snapshot,
  startApi,
} from './lib/api.mjs';
import {
  compareExact,
  compareMigration,
  dbUrl,
  dropDatabase,
  recreateDatabase,
  schemaDump,
  snapshot,
  summarize,
} from './lib/db.mjs';
import { classify, stableStringify } from './lib/diff.mjs';
import { replay } from './lib/replay.mjs';
import { ADMIN_EMAIL, ADMIN_PASSWORD, seed } from './lib/seed.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const ROOT = resolve(HERE, '../..');
const OUT = resolve(process.env.UPGRADE_OUT_DIR || join(HERE, '.out'));
const WORK = resolve(process.env.UPGRADE_WORK_DIR || join(HERE, '.work'));
const PG = process.env.UPGRADE_PG_URL || 'postgresql://test:test@localhost:5432/postgres';
const PREFIX = process.env.UPGRADE_DB_PREFIX || 'crawlee_upgrade';
const PORT = Number(process.env.UPGRADE_PORT_BASE || 3390);
const BUCKET = process.env.UPGRADE_S3_BUCKET || 'crawlee-upgrade';

const log = (msg) => console.log(`[upgrade] ${msg}`);
const readJson = (name) => JSON.parse(readFileSync(join(HERE, name), 'utf8'));
const writeOut = (name, data) =>
  writeFileSync(
    join(OUT, name),
    typeof data === 'string' ? data : JSON.stringify(data, null, 2) + '\n'
  );

const baseEnv = {
  PATH: process.env.PATH,
  HOME: process.env.HOME,
  NODE_ENV: 'development',
  REDIS_URL: process.env.REDIS_URL || 'redis://localhost:6379',
  S3_ENDPOINT: process.env.S3_ENDPOINT || 'http://localhost:9000',
  S3_ACCESS_KEY: process.env.S3_ACCESS_KEY || 'minioadmin',
  S3_SECRET_KEY: process.env.S3_SECRET_KEY || 'minioadmin',
  S3_REGION: process.env.S3_REGION || 'us-east-1',
  S3_FORCE_PATH_STYLE: 'true',
  S3_BUCKET: BUCKET,
  API_SECRET: randomBytes(32).toString('hex'),
  PROXY_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
  CORS_ORIGINS: 'http://localhost:3000',
  // Nothing may write behind the check's back: no retention sweep, and the
  // scheduler only ticks once at boot (seeded schedules are not due).
  RETENTION_ENABLED: 'false',
  SCHEDULER_TICK_SECS: '86400',
  LOG_LEVEL: 'warn',
};

async function main() {
  mkdirSync(OUT, { recursive: true });
  const problems = [];
  const fail = (section, list) => {
    for (const p of list) problems.push(`${section}: ${p}`);
  };

  const newApiDir = join(ROOT, 'packages/api');
  if (!existsSync(join(newApiDir, 'dist/index.js'))) {
    throw new Error('packages/api/dist is missing: run `npm run build` first');
  }
  const tag = lastReleaseTag(ROOT);
  const oldRoot = join(WORK, tag);
  const oldApiDir = join(oldRoot, 'packages/api');
  log(
    `comparing ${tag} with ${execFileSync('git', ['describe', '--tags', '--always', '--dirty'], { cwd: ROOT, encoding: 'utf8' }).trim()}`
  );
  buildRelease(ROOT, tag, oldRoot, log);

  const oldDb = `${PREFIX}_old`;
  const newDb = `${PREFIX}_new`;
  const oldUrl = dbUrl(PG, oldDb);
  const newUrl = dbUrl(PG, newDb);
  const s3 = s3Client(baseEnv);

  // 1. Seed with the release.
  log(`creating ${oldDb} and migrating it with ${tag}`);
  await recreateDatabase(PG, oldDb);
  await resetBucket(s3, BUCKET);
  migrate(oldApiDir, baseEnv, oldUrl);
  const seeder = await startApi({
    apiDir: oldApiDir,
    env: { ...baseEnv, DATABASE_URL: oldUrl, ADMIN_EMAIL, ADMIN_PASSWORD },
    port: PORT,
    logFile: join(OUT, 'api-old-seed.log'),
  });
  let ids;
  try {
    ids = await seed({ base: seeder.base, databaseUrl: oldUrl, log });
  } finally {
    await seeder.stop();
  }
  writeOut('seed-ids.json', { ...ids, adminKey: '<redacted>', user2Key: '<redacted>' });
  const before = await snapshot(oldUrl);
  const s3Before = await s3Snapshot(s3, BUCKET);
  const schemaBefore = schemaDump(oldUrl);
  writeOut('snapshot-before.json', {
    tables: summarize(before),
    sequences: before.sequences,
    s3: s3Before,
  });
  writeOut('schema-before.sql', schemaBefore + '\n');
  log(
    `snapshot: ${Object.keys(before.tables).length} tables, ` +
      `${Object.values(before.tables).reduce((n, t) => n + t.rowCount, 0)} rows, ${Object.keys(s3Before).length} S3 objects`
  );

  // 2. Migrate a clone with this checkout, twice.
  log(`cloning ${oldDb} to ${newDb} and migrating it with this checkout`);
  await recreateDatabase(PG, newDb, oldDb);
  migrate(newApiDir, baseEnv, newUrl);
  const after = await snapshot(newUrl);
  const schemaAfter = schemaDump(newUrl);
  writeOut('snapshot-after.json', { tables: summarize(after), sequences: after.sequences });
  writeOut('schema-after.sql', schemaAfter + '\n');
  const intendedChanges = readJson('intended-changes.json').changes;
  const mig = compareMigration(before, after, intendedChanges);
  fail('migration', mig.problems);
  fail(
    'intended-changes.json',
    mig.stale.map((e) => `stale entry (nothing matched it): ${JSON.stringify(e)}`)
  );
  if (stableStringify(await s3Snapshot(s3, BUCKET)) !== stableStringify(s3Before)) {
    fail('migration', ['S3 objects changed during the migration']);
  }

  log('migrating again (must change nothing)');
  migrate(newApiDir, baseEnv, newUrl);
  const again = await snapshot(newUrl);
  const schemaAgain = schemaDump(newUrl);
  fail('second migration', compareExact(after, again));
  if (schemaAgain !== schemaAfter) {
    writeOut('schema-after-second.sql', schemaAgain + '\n');
    fail('second migration', [
      'schema dump differs from the first run (see schema-after-second.sql)',
    ]);
  }

  // 3. Same requests to both versions.
  log(`serving ${oldDb} with ${tag} on :${PORT} and ${newDb} with this checkout on :${PORT + 1}`);
  const oldApi = await startApi({
    apiDir: oldApiDir,
    env: { ...baseEnv, DATABASE_URL: oldUrl },
    port: PORT,
    logFile: join(OUT, 'api-old.log'),
  });
  let newApi;
  let replayed;
  try {
    newApi = await startApi({
      apiDir: newApiDir,
      env: { ...baseEnv, DATABASE_URL: newUrl },
      port: PORT + 1,
      logFile: join(OUT, 'api-new.log'),
    });
    const { volatile, differences } = readJson('intended-differences.json');
    const { requests } = readJson('requests.json');
    replayed = await replay({
      requests,
      ids,
      oldBase: oldApi.base,
      newBase: newApi.base,
      volatile,
      admin: { email: ADMIN_EMAIL, password: ADMIN_PASSWORD },
    });
    const c = classify(replayed.diffs, differences);
    writeOut('replay.json', replayed.results);
    writeOut('differences.json', { explained: c.explained, unexplained: c.unexplained });
    fail(
      'replay',
      c.unexplained.map(
        (d) =>
          `${d.request} ${d.path} ${d.kind}: ${JSON.stringify(d.old)?.slice(0, 200)} -> ${JSON.stringify(d.new)?.slice(0, 200)}`
      )
    );
    fail(
      'intended-differences.json',
      c.stale.map((e) => `stale entry (nothing matched it): ${e.request} ${e.path}`)
    );
    log(
      `replayed ${requests.length} requests: ${replayed.diffs.length} differences, ` +
        `${c.explained.length} intended, ${c.unexplained.length} not`
    );
  } finally {
    await oldApi.stop();
    if (newApi) await newApi.stop();
  }

  if (!process.env.UPGRADE_KEEP_DBS) {
    await dropDatabase(PG, newDb);
    await dropDatabase(PG, oldDb);
  }

  writeOut('problems.txt', problems.join('\n') + (problems.length ? '\n' : ''));
  if (problems.length) {
    console.error(`\n[upgrade] FAILED: ${problems.length} problem(s)`);
    for (const p of problems) console.error(`  - ${p}`);
    console.error(`[upgrade] details in ${OUT}`);
    process.exit(1);
  }
  log(`PASSED (${tag} -> this checkout); details in ${OUT}`);
}

main().catch((err) => {
  console.error('[upgrade] error:', err);
  process.exit(2);
});
