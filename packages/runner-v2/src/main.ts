#!/usr/bin/env node
/** Entry point: read the settings, enroll once (or load the saved identity), then stay connected until stopped. */
import { BucketClient } from './bucket/client.js';
import { BucketHealth } from './bucket/selfTest.js';
import { ConfigError, loadConfig } from './config.js';
import { RunnerConnection } from './connection.js';
import { SocketDocker } from './docker.js';
import { EnrollError, loadOrEnroll, markStopped, readStopped, stoppedPath } from './identity.js';
import { RunManager } from './runManager.js';

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

async function main(): Promise<number> {
  const cfg = loadConfig();
  log(
    `runner starting: API ${cfg.apiUrl}, ${cfg.allowedImages.length} allowed image pattern(s), ${cfg.memoryMb} MB`
  );
  const stopped = await readStopped(cfg.dataDir, log, cfg.apiUrl);
  if (stopped) {
    // exiting would only make Docker restart it in a loop: wait quietly until the container is stopped
    log(
      `not connecting: stopped for good on ${stopped.at}: ${stopped.reason}. To use this machine again, remove ${stoppedPath(cfg.dataDir)} and the identity next to it (or the whole volume), then enroll with a new token.`
    );
    // a pending promise alone doesn't keep Node alive: without the timer the process would exit 0 at once
    const keepAlive = setInterval(() => {}, 60 * 60_000);
    await new Promise<void>((r) => {
      for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => r());
    });
    clearInterval(keepAlive);
    return 0;
  }
  let delay = 5_000;
  for (;;) {
    try {
      const id = await loadOrEnroll(cfg, fetch, log);
      // the runner's own bucket: tested now and again on a timer, in parallel with connecting
      const client = cfg.bucket ? new BucketClient(cfg.bucket) : null;
      const bucket = new BucketHealth(client, id, { log });
      bucket.start();
      let runs: RunManager | undefined;
      if (cfg.slots > 0) {
        // runs are opt-in (RUNNER_SLOTS). Containers started before a restart are taken back first, so `hello` lists
        // them as leases. Stopping this process leaves running containers running: the next start recovers them.
        runs = new RunManager(
          cfg,
          id,
          new SocketDocker(cfg.dockerSocket, undefined, {
            pullTimeoutMs: cfg.pullTimeoutSecs * 1000,
          }),
          () => {},
          { log, bucket, ...(client ? { bucketClient: client } : {}) }
        );
        const n = await runs.recover().catch((e: unknown) => {
          throw new ConfigError(
            `RUNNER_SLOTS is above 0 but Docker is not reachable at ${cfg.dockerSocket} (mount the socket): ${e instanceof Error ? e.message : String(e)}`
          );
        });
        log(
          `running up to ${cfg.slots} run(s) at a time${n ? `; recovered ${n} from before the restart` : ''}`
        );
      }
      const conn = new RunnerConnection(cfg, id, { log, runs, bucket });
      for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => conn.stop());
      const end = await conn.start().finally(() => {
        bucket.stop();
        client?.destroy();
      });
      if (!end?.permanent) runs?.dispose();
      if (end?.permanent) {
        // told to go away for good: nothing this runner started may keep running
        const n = await runs?.killAll().catch(() => 0);
        if (n) log(`stopped and removed ${n} container(s) this runner had started`);
        await markStopped(cfg.dataDir, id, end.reason);
      }
      return end ? 1 : 0;
    } catch (err) {
      if (err instanceof EnrollError && !err.fatal) {
        const wait = err.retryMs ?? delay;
        log(`${err.message}; retrying in ${Math.round(wait / 1000)} s`);
        await new Promise((r) => setTimeout(r, wait));
        if (err.retryMs === undefined) delay = Math.min(delay * 2, 60_000);
        continue;
      }
      throw err;
    }
  }
}

main().then(
  (code) => process.exit(code),
  (err: unknown) => {
    log(
      err instanceof ConfigError || err instanceof EnrollError
        ? err.message
        : `fatal: ${(err as Error).stack ?? String(err)}`
    );
    process.exit(1);
  }
);
