/**
 * Scenario harness: turns scenario definitions into vitest tests.
 *
 * Each scenario produces two tests:
 *
 * 1. "runs and holds its semantics" executes the scenario against the target
 *    with the real `apify-client` (plus raw HTTP where the client hides what
 *    matters, such as Content-Type). Assertions in the scenario are the
 *    golden-free semantics taken from the Apify API reference (limit returns
 *    at most N items, `desc` reverses, `fields` projects, ...). A missing
 *    endpoint or a wrong answer fails here.
 * 2. "matches the golden" compares the normalised observation with the golden
 *    recorded from real Apify. Without a golden it is skipped ("no golden").
 *    In recording mode (CONTRACT_RECORD=1, set by the recorder) it writes the
 *    golden instead.
 *
 * Scenarios that need a capability the target may lack (building and running
 * Actors, delivering webhooks to a public receiver) declare it in `requires`
 * and are skipped unless CONTRACT_CAPABILITIES lists it.
 */
import { createRequire } from 'node:module';
import { ApifyApiError, ApifyClient, type ApifyClientOptions } from 'apify-client';
import { afterAll, beforeAll, describe, it } from 'vitest';
import { loadConfig, type Capability, type ContractConfig } from './config.js';
import { readGolden, writeGolden } from './goldens.js';
import { formatMismatches, matchGolden } from './match.js';
import { normalize } from './normalize.js';
import { shapeMismatches } from './shapes.js';

export interface CapturedError {
  statusCode: number | null;
  type: string | null;
}

export type Captured<T> = { ok: true; value: T } | { ok: false; error: CapturedError };

export interface HttpOptions {
  query?: Record<string, string | number | boolean | undefined>;
  body?: unknown;
  /** Raw body (sent as-is with the given contentType). */
  rawBody?: string | Uint8Array;
  contentType?: string;
  headers?: Record<string, string>;
  /** Send the request without the token. */
  anonymous?: boolean;
}

export interface HttpResult {
  status: number;
  contentType: string | null;
  contentDisposition: string | null;
  /** Parsed JSON, text, or `{ binary: true, magic }` for binary bodies. */
  body: unknown;
  headers: Record<string, string>;
}

export interface ScenarioContext {
  config: ContractConfig;
  client: ApifyClient;
  /** A client with a different token (or none), e.g. for auth checks. */
  clientWithToken(token: string | undefined): ApifyClient;
  /** Unique per suite run; put it in every resource name. */
  tag: string;
  /** `contract-<tag>-<suffix>`, a valid Apify resource name. */
  name(suffix: string): string;
  /** Record a value in the observation (normalised and compared to the golden). */
  observe(label: string, value: unknown): void;
  /**
   * Register a server-chosen id the scenario created (a storage, an Actor),
   * so it becomes `<id>` wherever it shows up in the observation, URLs
   * included, even where no `id`/`*Id` key carries it.
   */
  knownId(id: string): void;
  /** Run a call, record its result or its error (status and type) under `label`. */
  capture<T>(
    label: string,
    fn: () => Promise<T>,
    project?: (value: T) => unknown
  ): Promise<Captured<T>>;
  /** Raw HTTP against the target's /v2 API with the token. */
  http(method: string, path: string, opts?: HttpOptions): Promise<HttpResult>;
  /** Register a cleanup step; steps run in reverse order after the scenario, errors ignored. */
  cleanup(fn: () => Promise<unknown>): void;
  /** Poll `fn` until `done(result)` or the timeout; returns the last result. */
  eventually<T>(fn: () => Promise<T>, done: (v: T) => boolean, timeoutMs?: number): Promise<T>;
}

export interface Scenario {
  /** Kebab-case id, unique within the resource; also the golden's file name. */
  id: string;
  /** One line: what the scenario checks. */
  title: string;
  requires?: Capability[];
  run(ctx: ScenarioContext): Promise<void>;
}

const require = createRequire(import.meta.url);
export const CLIENT_VERSION = (require('apify-client/package.json') as { version: string }).version;

function makeTag(): string {
  const alphabet = 'abcdefghijklmnopqrstuvwxyz0123456789';
  let s = '';
  for (let i = 0; i < 8; i++) s += alphabet[Math.floor(Math.random() * alphabet.length)];
  return s;
}

/** One tag per process, shared by all resource files. */
export const RUN_TAG = makeTag();

/** Major version of the installed apify-client. */
export const CLIENT_MAJOR = Number.parseInt(CLIENT_VERSION.split('.')[0] ?? '0', 10);

/**
 * Client options for one major version of apify-client. 2.x takes `timeoutSecs`
 * and request interceptors and has no `headers` option; 3.x takes `headers` and
 * the timeout tiers and rejects the 2.x options.
 */
export function buildClientOptions(
  config: ContractConfig,
  token: string | undefined,
  major: number
): ApifyClientOptions {
  const extra = config.extraHeaders;
  const common = {
    baseUrl: config.baseUrl,
    token,
    maxRetries: config.maxRetries,
    minDelayBetweenRetriesMillis: 250,
  };
  if (major >= 3) {
    return {
      ...common,
      headers: extra,
      timeoutShortSecs: 120,
      timeoutMediumSecs: 120,
      timeoutLongSecs: 120,
    } as unknown as ApifyClientOptions;
  }
  return {
    ...common,
    timeoutSecs: 120,
    requestInterceptors: Object.keys(extra).length
      ? [
          (req) => {
            req.headers = { ...(req.headers as Record<string, string>), ...extra };
            return req;
          },
        ]
      : [],
  };
}

export function makeClient(
  config: ContractConfig,
  token: string | undefined = config.token
): ApifyClient {
  return new ApifyClient(buildClientOptions(config, token, CLIENT_MAJOR));
}

export function toCapturedError(e: unknown): CapturedError {
  if (e instanceof ApifyApiError) return { statusCode: e.statusCode, type: e.type ?? null };
  const err = e as { statusCode?: unknown; type?: unknown };
  return {
    statusCode: typeof err?.statusCode === 'number' ? err.statusCode : null,
    type: typeof err?.type === 'string' ? err.type : null,
  };
}

const BINARY_TYPES = /(spreadsheet|octet-stream|zip|image\/|application\/pdf)/i;

async function rawHttp(
  config: ContractConfig,
  method: string,
  path: string,
  opts: HttpOptions = {}
): Promise<HttpResult> {
  const url = new URL(`${config.baseUrl}/v2${path.startsWith('/') ? path : `/${path}`}`);
  for (const [k, v] of Object.entries(opts.query ?? {})) {
    if (v !== undefined) url.searchParams.set(k, String(v));
  }
  const headers: Record<string, string> = { ...config.extraHeaders, ...(opts.headers ?? {}) };
  if (!opts.anonymous) headers.Authorization = `Bearer ${config.token}`;
  let body: string | Uint8Array | undefined;
  if (opts.rawBody !== undefined) {
    body = opts.rawBody;
    headers['Content-Type'] = opts.contentType ?? 'application/octet-stream';
  } else if (opts.body !== undefined) {
    body = JSON.stringify(opts.body);
    headers['Content-Type'] = 'application/json';
  }
  const res = await fetch(url, { method, headers, body, redirect: 'manual' });
  const contentType = res.headers.get('content-type');
  const buf = new Uint8Array(await res.arrayBuffer());
  let parsed: unknown;
  if (contentType && BINARY_TYPES.test(contentType)) {
    parsed = { binary: true, magic: Buffer.from(buf.slice(0, 4)).toString('hex') };
  } else {
    // ignoreBOM keeps a leading BOM in the text, so `bom=1` is observable.
    const text = new TextDecoder('utf-8', { ignoreBOM: true }).decode(buf);
    if (contentType?.includes('json') && text.length) {
      try {
        parsed = JSON.parse(text);
      } catch {
        parsed = text;
      }
    } else {
      parsed = text;
    }
  }
  const picked: Record<string, string> = {};
  res.headers.forEach((v, k) => {
    if (k.startsWith('x-apify-pagination-') || k === 'location') picked[k] = v;
  });
  return {
    status: res.status,
    contentType,
    contentDisposition: res.headers.get('content-disposition'),
    body: parsed,
    headers: picked,
  };
}

interface ScenarioState {
  observation?: Record<string, unknown>;
  knownIds: string[];
  completed: boolean;
  /** Completed without any (soft) assertion failure. */
  clean: boolean;
}

function createContext(
  config: ContractConfig,
  client: ApifyClient,
  observation: Record<string, unknown>,
  cleanups: (() => Promise<unknown>)[],
  knownIds: string[]
): ScenarioContext {
  const ctx: ScenarioContext = {
    config,
    client,
    clientWithToken: (token) => makeClient(config, token),
    tag: RUN_TAG,
    name: (suffix) => `contract-${RUN_TAG}-${suffix}`.slice(0, 63),
    observe: (label, value) => {
      if (label in observation) throw new Error(`Duplicate observation label "${label}"`);
      observation[label] = value === undefined ? null : value;
    },
    knownId: (id) => {
      if (id) knownIds.push(id);
    },
    capture: async (label, fn, project) => {
      try {
        const value = await fn();
        ctx.observe(label, { ok: true, value: project ? project(value) : value });
        return { ok: true, value };
      } catch (e) {
        const error = toCapturedError(e);
        // A non-API error (network, a bug in the scenario) is not an answer
        // from the target: let it fail the test.
        if (error.statusCode === null) throw e;
        ctx.observe(label, { ok: false, error });
        return { ok: false, error };
      }
    },
    http: (method, path, opts) => rawHttp(config, method, path, opts),
    cleanup: (fn) => {
      cleanups.push(fn);
    },
    eventually: async (fn, done, timeoutMs = 15_000) => {
      const deadline = Date.now() + timeoutMs;
      let last = await fn();
      while (!done(last) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 500));
        last = await fn();
      }
      return last;
    },
  };
  return ctx;
}

const isNonEmptyString = (v: unknown): v is string => typeof v === 'string' && v !== '';

export interface Identity {
  /** Everything to scrub: the credentials and the account's id, username and email. */
  secrets: string[];
  /** The token and access-proxy header values; also scrubbed from object keys. */
  credentials: string[];
}

/**
 * The account values to scrub from goldens. When recording, a failure to read
 * /users/me is fatal (fail closed): without the account's id, username and
 * email the goldens could carry them. Otherwise only the token is scrubbed.
 */
export async function fetchIdentity(
  config: ContractConfig,
  client: ApifyClient
): Promise<Identity> {
  // Extra headers usually carry access-proxy credentials: scrub them like the token.
  const credentials = [config.token, ...Object.values(config.extraHeaders)];
  if (config.extraHeadersRaw) credentials.push(config.extraHeadersRaw);
  const secrets = [...credentials];
  let me: Record<string, unknown> | undefined;
  try {
    me = (await client.user('me').get()) as unknown as Record<string, unknown> | undefined;
  } catch (e) {
    if (config.record) {
      throw new Error(
        `Recording needs users/me to scrub account values from goldens, and it failed: ${JSON.stringify(toCapturedError(e))}`
      );
    }
  }
  // A 404 resolves to undefined rather than throwing: when recording, that
  // (or an answer without the account's id and username) is just as fatal.
  if (config.record && !(isNonEmptyString(me?.id) && isNonEmptyString(me?.username))) {
    throw new Error('Recording needs users/me to answer with the account id and username.');
  }
  for (const k of ['id', 'username', 'email']) {
    const v = me?.[k];
    if (isNonEmptyString(v)) secrets.push(v);
  }
  return { secrets, credentials };
}

let warnedNoTarget = false;

/**
 * Register one resource's scenarios as vitest tests. Call once per
 * `*.contract.ts` file.
 */
export interface SuiteOptions {
  /** Runs once after all scenarios of the file (e.g. delete shared fixture Actors). */
  afterAll?: (client: ApifyClient) => Promise<void>;
}

export function defineContractSuite(
  resource: string,
  scenarios: Scenario[],
  options: SuiteOptions = {}
): void {
  const config = loadConfig();
  if (!config) {
    if (!warnedNoTarget) {
      warnedNoTarget = true;
      console.warn('CONTRACT_BASE_URL is not set: the contract suite is skipped. See README.md.');
    }
    describe.skip(`${resource} (no target: set CONTRACT_BASE_URL)`, () => {
      for (const s of scenarios) it(s.id, () => {});
    });
    return;
  }

  describe(resource, () => {
    const client = makeClient(config);
    let identity: Identity = { secrets: [config.token], credentials: [config.token] };
    const ids = new Set<string>();

    beforeAll(async () => {
      identity = await fetchIdentity(config, client);
    });

    afterAll(async () => {
      ids.clear();
      await options.afterAll?.(client);
    });

    for (const s of scenarios) {
      if (ids.has(s.id)) throw new Error(`Duplicate scenario id ${resource}/${s.id}`);
      ids.add(s.id);
      const missing = (s.requires ?? []).filter((c) => !config.capabilities.has(c));
      const capabilityNote = missing.length
        ? `target lacks capability: ${missing.join(', ')} (add it to CONTRACT_CAPABILITIES)`
        : undefined;
      const state: ScenarioState = { completed: false, clean: false, knownIds: [] };

      describe(`${s.id}: ${s.title}`, () => {
        it('runs and holds its semantics', async (tctx) => {
          if (capabilityNote) tctx.skip(capabilityNote);
          const observation: Record<string, unknown> = {};
          const cleanups: (() => Promise<unknown>)[] = [];
          const knownIds: string[] = [];
          state.knownIds = knownIds;
          const ctx = createContext(config, client, observation, cleanups, knownIds);
          try {
            await s.run(ctx);
            // Objects the scenario observed must have every key apify-client 3
            // requires (see shapes.ts), on the target and on Apify alike.
            const mismatches = shapeMismatches(resource, s.id, observation);
            if (mismatches.length > 0) {
              throw new Error(`Lacks keys apify-client 3 requires:\n${mismatches.join('\n')}`);
            }
            state.observation = observation;
            state.completed = true;
            // expect.soft failures do not throw; they are collected on the task.
            state.clean = (tctx.task.result?.errors?.length ?? 0) === 0;
          } finally {
            for (const fn of cleanups.reverse()) {
              try {
                await fn();
              } catch {
                // Best effort: the resource may already be gone.
              }
            }
          }
        });

        it('matches the golden', (tctx) => {
          if (capabilityNote) tctx.skip(capabilityNote);
          const normalised = state.observation
            ? normalize(state.observation, {
                secrets: identity.secrets,
                credentials: identity.credentials,
                tag: RUN_TAG,
                baseUrl: config.baseUrl,
                webhookUrl: config.webhookUrl,
                knownIds: state.knownIds,
              })
            : undefined;

          if (config.record) {
            if (!state.clean || normalised === undefined) {
              throw new Error(
                'Not recorded: the scenario failed against the recording target (see the test above). ' +
                  'Against Apify this means the scenario assumes something Apify does not do: fix the scenario.'
              );
            }
            writeGolden(
              config.goldensDir,
              {
                format: 1,
                resource,
                scenario: s.id,
                recordedOn: new Date().toISOString().slice(0, 10),
                clientVersion: CLIENT_VERSION,
                observation: normalised,
              },
              identity.secrets
            );
            return;
          }

          const golden = readGolden(config.goldensDir, resource, s.id);
          if (!golden) tctx.skip('no golden');
          if (!state.completed || normalised === undefined) {
            throw new Error('The scenario did not complete (see the test above).');
          }
          const result = matchGolden(golden!.observation, normalised);
          if (!result.ok) {
            throw new Error(
              `Differs from the golden recorded from Apify on ${golden!.recordedOn}:\n${formatMismatches(result)}`
            );
          }
        });
      });
    }
  });
}
