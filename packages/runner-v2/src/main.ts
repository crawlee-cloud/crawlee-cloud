#!/usr/bin/env node
/** Entry point: read the settings, enroll once (or load the saved identity), then stay connected until stopped. */
import { ConfigError, loadConfig } from './config.js';
import { RunnerConnection } from './connection.js';
import { EnrollError, loadOrEnroll } from './identity.js';

const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

async function main(): Promise<number> {
  const cfg = loadConfig();
  log(
    `runner starting: API ${cfg.apiUrl}, ${cfg.allowedImages.length} allowed image pattern(s), ${cfg.memoryMb} MB`
  );
  let delay = 5_000;
  for (;;) {
    try {
      const id = await loadOrEnroll(cfg, fetch, log);
      const conn = new RunnerConnection(cfg, id, { log });
      for (const sig of ['SIGTERM', 'SIGINT'] as const) process.once(sig, () => conn.stop());
      const end = await conn.start();
      return end ? 1 : 0;
    } catch (err) {
      if (err instanceof EnrollError && !err.fatal) {
        log(`${err.message}; retrying in ${delay / 1000} s`);
        await new Promise((r) => setTimeout(r, delay));
        delay = Math.min(delay * 2, 60_000);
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
