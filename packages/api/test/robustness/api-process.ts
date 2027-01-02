/**
 * The API under test: the built server (`dist/index.js`) in a child process
 * with a capped V8 heap, restarted when a case kills it so one run reports
 * every failure rather than the first.
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

const API_ENTRY = fileURLToPath(new URL('../../dist/index.js', import.meta.url));
const MIGRATE_ENTRY = fileURLToPath(new URL('../../dist/db/migrate.js', import.meta.url));
const PROBE = fileURLToPath(new URL('./route-probe.mjs', import.meta.url));

export interface ApiOptions {
  port: number;
  heapMb: number;
  env: Record<string, string>;
  routesFile: string;
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  /** The last lines the process wrote, for the report (OOM messages go to stderr). */
  tail: string;
}

export class ApiProcess {
  private child: ChildProcess | undefined;
  private output: string[] = [];
  private exited: Exit | undefined;
  /** Peak resident set size seen by `sampleRss`, in bytes, across restarts. */
  peakRss = 0;
  restarts = 0;
  private sampler: NodeJS.Timeout | undefined;

  constructor(private readonly opts: ApiOptions) {}

  get baseUrl(): string {
    return `http://127.0.0.1:${String(this.opts.port)}`;
  }

  /** Exit of the current process, once it has died. */
  get exit(): Exit | undefined {
    return this.exited;
  }

  /** Runs the built migrations, as an operator would before starting the API. */
  migrate(): void {
    const r = spawnSync(process.execPath, [MIGRATE_ENTRY], {
      env: this.opts.env,
      encoding: 'utf8',
    });
    if (r.status !== 0) throw new Error(`migrations failed:\n${r.stdout}\n${r.stderr}`);
  }

  async start(): Promise<void> {
    // Something else on the port would answer the health checks for us.
    if ((await this.live(1000)) !== 0) {
      throw new Error(`port ${String(this.opts.port)} is already in use`);
    }
    this.output = [];
    this.exited = undefined;
    const child = spawn(
      process.execPath,
      [`--max-old-space-size=${String(this.opts.heapMb)}`, '--import', PROBE, API_ENTRY],
      {
        env: {
          ...this.opts.env,
          PORT: String(this.opts.port),
          ROBUSTNESS_ROUTES_FILE: this.opts.routesFile,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    this.child = child;
    // Don't leave the API running if the test process dies first.
    const killOnExit = () => child.kill('SIGKILL');
    process.once('exit', killOnExit);
    child.once('exit', () => process.removeListener('exit', killOnExit));
    const keep = (chunk: Buffer) => {
      this.output.push(chunk.toString('utf8'));
      if (this.output.length > 200) this.output.splice(0, this.output.length - 200);
    };
    child.stdout?.on('data', keep);
    child.stderr?.on('data', keep);
    child.on('exit', (code, signal) => {
      this.exited = { code, signal, tail: this.tail(30) };
    });
    this.sampler = setInterval(() => this.sampleRss(), 50);
    this.sampler.unref();

    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      if (this.exited) {
        throw new Error(`The API exited during startup:\n${this.exited.tail}`);
      }
      if ((await this.live(1000)) === 200) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    throw new Error(`The API did not start within 60s:\n${this.tail(30)}`);
  }

  /** Reads the child's RSS from /proc (Linux only; elsewhere the bound isn't checked). */
  sampleRss(): void {
    const pid = this.child?.pid;
    if (!pid || this.exited) return;
    try {
      const status = readFileSync(`/proc/${String(pid)}/status`, 'utf8');
      const kb = /VmRSS:\s+(\d+) kB/.exec(status)?.[1];
      if (kb) this.peakRss = Math.max(this.peakRss, Number(kb) * 1024);
    } catch {
      // Not Linux, or the process just exited.
    }
  }

  /** Status of GET /health/live, or 0 when the API does not answer in `timeoutMs`. */
  async live(timeoutMs = 5000): Promise<number> {
    return await new Promise((resolve) => {
      const req = http.get(`${this.baseUrl}/health/live`, { timeout: timeoutMs }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on('timeout', () => req.destroy());
      req.on('error', () => resolve(0));
    });
  }

  /** Whether the API is still up; when it isn't, the caller records why and restarts it. */
  async healthy(): Promise<boolean> {
    if (this.exited) return false;
    return (await this.live()) === 200;
  }

  async restart(): Promise<void> {
    await this.stop();
    this.restarts++;
    await this.start();
  }

  async stop(): Promise<void> {
    if (this.sampler) clearInterval(this.sampler);
    const child = this.child;
    if (!child || this.exited) return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => child.kill('SIGKILL'), 10_000);
      child.once('exit', () => {
        clearTimeout(timer);
        resolve();
      });
      child.kill('SIGTERM');
    });
  }

  tail(lines: number): string {
    return this.output.join('').split('\n').slice(-lines).join('\n');
  }
}

export interface SendOptions {
  method: string;
  path: string;
  headers?: Record<string, string>;
  body?: Buffer;
  chunked?: boolean;
  timeoutMs: number;
}

export type SendResult =
  | { kind: 'response'; status: number; body: Buffer; size: number; ms: number }
  | { kind: 'timeout'; ms: number }
  | { kind: 'error'; message: string; ms: number };

/** Bytes of a response body kept for inspection; the rest is only counted. */
export const MAX_BUFFERED_BODY = 1024 * 1024;

// No keep-alive: a case that breaks a connection must not fail the next one.
const agent = new http.Agent({ keepAlive: false });

/**
 * One request, raw: node:http sends the exact bytes and headers given (fetch
 * would fix up content types and encodings). A server that answers before
 * reading the whole body (413 on Content-Length) may reset the socket while
 * the body is still being written; the response still counts.
 */
export async function send(baseUrl: string, opts: SendOptions): Promise<SendResult> {
  const started = Date.now();
  const ms = () => Date.now() - started;
  return await new Promise((resolve) => {
    let settled = false;
    const done = (r: SendResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(r);
    };
    const headers: Record<string, string> = { ...opts.headers };
    if (opts.body !== undefined && !opts.chunked) {
      headers['content-length'] = String(opts.body.length);
    }
    const req = http.request(`${baseUrl}${opts.path}`, {
      method: opts.method,
      headers,
      agent,
    });
    const timer = setTimeout(() => {
      done({ kind: 'timeout', ms: ms() });
      req.destroy();
    }, opts.timeoutMs);
    req.on('response', (res) => {
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (c: Buffer) => {
        // The body is only read for the error envelope; don't buffer huge ones.
        if (size < MAX_BUFFERED_BODY) chunks.push(c);
        size += c.length;
      });
      res.on('end', () =>
        done({
          kind: 'response',
          status: res.statusCode ?? 0,
          body: Buffer.concat(chunks),
          size,
          ms: ms(),
        })
      );
      res.on('error', (err) => done({ kind: 'error', message: err.message, ms: ms() }));
    });
    // EPIPE/ECONNRESET while writing usually means the server answered early
    // and closed; wait a moment for that answer before calling it an error.
    let gotResponse = false;
    req.on('response', () => (gotResponse = true));
    req.on('error', (err) => {
      const message = err.message;
      const at = ms();
      setTimeout(() => {
        if (!gotResponse) done({ kind: 'error', message, ms: at });
      }, 1000);
    });
    if (opts.body === undefined) {
      req.end();
    } else if (opts.chunked) {
      for (let i = 0; i < opts.body.length; i += 64 * 1024) {
        req.write(opts.body.subarray(i, i + 64 * 1024));
      }
      req.end();
    } else {
      req.end(opts.body);
    }
  });
}
