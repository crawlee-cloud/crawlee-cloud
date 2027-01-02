/**
 * Production deploy configs must carry everything the API and runner refuse
 * to start without. Every path here sets NODE_ENV=production, where a missing
 * PROXY_ENCRYPTION_KEY is fatal (config-validator.ts, runner config.ts), and
 * the runner must attach actor containers to a network that actually exists.
 * These are read from source so a config edit that drops one fails CI
 * instead of failing someone's first deploy.
 *
 * Assertions match the line that does the work, not just the variable name:
 * a comment or a prompt that mentions PROXY_ENCRYPTION_KEY must not be enough
 * to keep a test green.
 */
import { spawnSync } from 'node:child_process';
import { randomBytes, randomInt } from 'node:crypto';
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { parse as parseYaml } from 'yaml';
import securityConstants from '../src/security-constants.json' with { type: 'json' };

const read = (p: string) =>
  readFileSync(fileURLToPath(new URL(`../../../${p}`, import.meta.url)), 'utf8');

/** The text of a heredoc body, from its opening line to its terminator. */
function heredoc(script: string, opener: string, terminator: string): string {
  const start = script.indexOf(opener);
  expect(start, `heredoc opener not found: ${opener}`).toBeGreaterThan(-1);
  const body = script.slice(start + opener.length);
  const end = body.indexOf(`\n${terminator}\n`);
  expect(end, `heredoc terminator not found: ${terminator}`).toBeGreaterThan(-1);
  return body.slice(0, end);
}

describe('DigitalOcean app specs', () => {
  it.each(['.do/deploy.template.yaml', 'deploy/digitalocean/app.yaml'])(
    '%s asks for PROXY_ENCRYPTION_KEY and API_SECRET as secrets with self-describing placeholders',
    (file) => {
      const spec = read(file);
      expect(spec).toMatch(
        /- key: PROXY_ENCRYPTION_KEY\n\s+type: SECRET\n\s+value: REPLACE_WITH_64_HEX_CHARS\n/
      );
      expect(spec).toMatch(
        /- key: API_SECRET\n\s+type: SECRET\n\s+value: REPLACE_WITH_32_PLUS_CHARS\n/
      );
    }
  );

  // The one-click template, the declarative spec and the spec setup.sh writes
  // must deploy the same sizes and cache engine, or the README cost table is
  // wrong for whichever path drifted.
  const specs = {
    '.do/deploy.template.yaml': () => read('.do/deploy.template.yaml'),
    'deploy/digitalocean/app.yaml': () => read('deploy/digitalocean/app.yaml'),
    'setup.sh app spec': () => heredoc(read('deploy/digitalocean/setup.sh'), '<<SPEC\n', 'SPEC'),
  };

  it.each(Object.keys(specs))('%s sizes every service apps-s-1vcpu-2gb', (name) => {
    const slugs = [
      ...specs[name as keyof typeof specs]().matchAll(/instance_size_slug: (\S+)/g),
    ].map((m) => m[1]);
    expect(slugs).toEqual(['apps-s-1vcpu-2gb', 'apps-s-1vcpu-2gb']);
  });

  it.each(['.do/deploy.template.yaml', 'deploy/digitalocean/app.yaml'])(
    '%s binds the cache as Valkey 8, matching the cluster setup.sh creates',
    (file) => {
      const spec = read(file);
      expect(spec).not.toMatch(/engine: REDIS/);
      expect(spec).toMatch(/- engine: VALKEY\n(?:\s+\w+: .*\n)*?\s+version: '8'/);
      expect(read('deploy/digitalocean/setup.sh')).toMatch(/--engine valkey .*\n.*--version 8/);
    }
  );
});

describe('deploy/digitalocean/setup.sh', () => {
  const script = read('deploy/digitalocean/setup.sh');

  it('generates a key only when none is supplied, and exactly once', () => {
    expect(script.match(/openssl rand -hex 32/g)).toHaveLength(2); // API_SECRET + this key
    expect(script).toContain(
      'PROXY_KEY_SUPPLIED=0\n    PROXY_ENCRYPTION_KEY=$(openssl rand -hex 32)'
    );
  });

  it('refuses to hand an existing app a freshly generated key', () => {
    // A new key makes every stored proxy credential undecryptable. The check
    // must run before anything is created or written.
    const guard = script.indexOf(
      'if [[ -n "${EXISTING_APP_ID}" && "${PROXY_KEY_SUPPLIED}" != 1 ]]; then'
    );
    const spec = script.indexOf('cat > "${SPEC_FILE}" <<SPEC');
    expect(guard).toBeGreaterThan(-1);
    expect(spec).toBeGreaterThan(-1);
    expect(guard).toBeLessThan(spec);
    expect(script.slice(guard, spec)).toMatch(/exit 1\n/);
  });

  describe('find_app_id, run against a stub doctl', () => {
    const fn = script.slice(script.indexOf('find_app_id() {'));
    const body = fn.slice(0, fn.indexOf('\n}\n') + 3);

    /** Runs find_app_id with `doctl apps list` printing `out` and exiting `code`. */
    function lookup(out: string, code = 0) {
      const dir = mkdtempSync(join(tmpdir(), 'doctl-stub-'));
      try {
        writeFileSync(join(dir, 'out.json'), out);
        const stub = join(dir, 'doctl');
        writeFileSync(stub, `#!/bin/sh\ncat "${join(dir, 'out.json')}"\nexit ${code}\n`);
        chmodSync(stub, 0o755);
        return spawnSync('bash', ['-c', `set -euo pipefail\n${body}\nfind_app_id`], {
          encoding: 'utf8',
          env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
        });
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    }

    it('prints the id of the crawlee-cloud app', () => {
      const r = lookup(
        '[{"id":"a1","spec":{"name":"other"}},{"id":"a2","spec":{"name":"crawlee-cloud"}}]'
      );
      expect([r.status, r.stdout]).toEqual([0, 'a2']);
    });

    it('succeeds with no output when the listing has no such app', () => {
      expect([lookup('[]').status, lookup('[]').stdout]).toEqual([0, '']);
    });

    // A failed lookup must not read as "no app": setup would then generate a
    // key and push it to the existing app, losing every stored proxy password.
    it.each([
      ['doctl exits non-zero', '', 1],
      ['doctl prints something that is not JSON', 'Error: unauthorized', 0],
      ['doctl prints JSON that is not a list', '{"message":"rate limited"}', 0],
    ])('fails when %s', (_, out, code) => {
      expect(lookup(out, code).status).not.toBe(0);
    });
  });

  it('stops on a failed app lookup and reuses that one lookup to pick update vs create', () => {
    expect(script.match(/\$\(find_app_id\)/g)).toHaveLength(1);
    expect(script).toMatch(/if ! EXISTING_APP_ID=\$\(find_app_id\); then\n(?:.*\n)*?\s+exit 1\n/);
    expect(script).toContain('APP_ID="${EXISTING_APP_ID}"');
  });

  it('writes the app spec, which holds secrets, to an owner-only temp file removed on exit', () => {
    expect(script).not.toContain('/tmp/crawlee-app-spec.yaml');
    expect(script).toContain('SPEC_FILE=$(mktemp)');
    expect(script).toContain(`trap 'rm -f "\${SPEC_FILE}"' EXIT`);
  });

  it('passes the key to the API in the app spec', () => {
    expect(script).toMatch(
      /- key: PROXY_ENCRYPTION_KEY\n\s+type: SECRET\n\s+value: "\$\{PROXY_ENCRYPTION_KEY\}"\n/
    );
  });

  it('writes the same key into the runner env file', () => {
    expect(heredoc(script, "cat > /etc/crawlee-runner.env << 'EOF'", 'EOF')).toMatch(
      /^PROXY_ENCRYPTION_KEY=\$\{PROXY_ENCRYPTION_KEY\}$/m
    );
  });
});

describe('deploy/vps', () => {
  const script = read('deploy/vps/deploy.sh');
  const compose = read('deploy/vps/docker-compose.prod.yml');

  it('generates a new key only as a fallback, under a name Compose does not read', () => {
    // Compose prefers a shell variable over .env. If the operator exported
    // PROXY_ENCRYPTION_KEY, assigning a generated value to that same name
    // would override the key preserved in .env.
    expect(script).toContain(
      'NEW_PROXY_ENCRYPTION_KEY="${PROXY_ENCRYPTION_KEY:-$(openssl rand -hex 32)}"\nunset PROXY_ENCRYPTION_KEY\n'
    );
    expect(script.match(/\$\(openssl rand -hex 32\)/g)).toHaveLength(1);
  });

  it('writes the key into a fresh .env', () => {
    expect(heredoc(script, 'cat > .env <<EOF', 'EOF')).toMatch(
      /^PROXY_ENCRYPTION_KEY=\$\{NEW_PROXY_ENCRYPTION_KEY\}$/m
    );
  });

  it('keeps an existing .env on a re-run: appends a missing key, rejects a malformed one', () => {
    const guard = script.indexOf('if [[ -f .env ]]; then');
    const write = script.indexOf('cat > .env <<EOF');
    expect(guard).toBeGreaterThan(-1);
    // The overwrite must sit in the else branch of the guard.
    expect(guard).toBeLessThan(write);
    const branch = script.slice(guard, write);
    expect(branch).toContain('else\n');
    // Presence and validity are separate checks: an assignment that exists
    // but is empty or malformed must stop the script, not get a second,
    // overriding assignment appended after it.
    expect(branch).toContain('if ! grep -Eq "${PROXY_KEY_ANY}" .env; then');
    expect(branch).toContain('elif ! grep -Eq "${PROXY_KEY_VALID}" .env; then');
    expect(branch).toMatch(/elif ! grep -Eq "\$\{PROXY_KEY_VALID\}" \.env; then\n[^]*?exit 1\n/);
    // printf with a leading newline: a hand-edited .env may not end in one,
    // and appending straight onto its last line would corrupt that secret.
    expect(branch).toContain(
      'printf \'\\nPROXY_ENCRYPTION_KEY=%s\\n\' "${NEW_PROXY_ENCRYPTION_KEY}" >> .env'
    );
  });

  it('migrates with a freshly built image before starting the stack', () => {
    const migrate = script.indexOf(
      'docker compose -f docker-compose.prod.yml run --rm --build api node packages/api/dist/db/migrate.js'
    );
    const up = script.indexOf(
      'docker compose -f docker-compose.prod.yml up -d --build --remove-orphans\n'
    );
    expect(migrate).toBeGreaterThan(-1);
    expect(up).toBeGreaterThan(-1);
    expect(migrate).toBeLessThan(up);
  });

  it('removes containers of services the compose file dropped (the old scheduler) on every update path', () => {
    const readme = read('deploy/README.md');
    for (const text of [script, readme]) {
      const ups = text.match(/docker compose -f docker-compose\.prod\.yml up -d[^\n]*/g) ?? [];
      expect(ups.length).toBeGreaterThan(0);
      for (const up of ups) expect(up).toContain('--remove-orphans');
    }
  });

  it('compose passes the same variable to api and runner', () => {
    expect(compose.match(/^ {6}- PROXY_ENCRYPTION_KEY=\$\{PROXY_ENCRYPTION_KEY\}$/gm)).toHaveLength(
      2
    );
  });

  it('compose names its network explicitly and the runner uses that exact name', () => {
    expect(compose).toMatch(/\n {2}crawlee-network:\n {4}name: crawlee-prod-network\n/);
    expect(compose).toMatch(/^ {6}- DOCKER_NETWORK=crawlee-prod-network$/m);
    expect(compose).not.toContain('crawlee-prod_crawlee-network');
  });

  // Text from `  <name>:` up to the next top-level service (or section).
  // Keeps the newline before the first key so every key matches as `\n    key:`.
  const service = (name: string) =>
    compose.match(
      new RegExp(`\\n {2}${name}:(\\n[\\s\\S]*?)(?=\\n {2}[a-z-]+:\\n|\\n[a-z]+:\\n)`)
    )?.[1] ?? '';

  it('gives Caddy the DOMAIN its Caddyfile reads from its own environment', () => {
    // .env only interpolates the compose file; without this the site address
    // is empty and Caddy rejects the file ("unrecognized global option").
    expect(read('deploy/vps/Caddyfile')).toContain('{$DOMAIN} {');
    expect(service('caddy')).toMatch(/\n {4}environment:\n {6}- DOMAIN=\$\{DOMAIN\}\n/);
  });

  it('bakes the public API URL into the dashboard at build time', () => {
    // Next.js inlines NEXT_PUBLIC_* during `next build`; a runtime-only value
    // leaves the browser bundle on the http://localhost:3000 fallback.
    expect(read('docker/Dockerfile.dashboard')).toContain('ARG NEXT_PUBLIC_API_URL');
    expect(service('dashboard')).toMatch(
      /\n {4}build:\n(?: {6}.*\n)*? {6}args:\n {8}- NEXT_PUBLIC_API_URL=https:\/\/\$\{DOMAIN\}\n/
    );
  });
});

describe('deploy/runner/deploy-runner.sh', () => {
  const script = read('deploy/runner/deploy-runner.sh');
  const compose = heredoc(
    script,
    'cat > deploy/runner/docker-compose.runner.yml <<COMPOSE',
    'COMPOSE'
  );

  it('passes the key through to the runner container and writes it to .env', () => {
    // Escaped in the script so it stays a compose variable, not a shell one.
    expect(compose).toMatch(/^ {6}- PROXY_ENCRYPTION_KEY=\\\$\{PROXY_ENCRYPTION_KEY\}$/m);
    expect(heredoc(script, 'cat > deploy/runner/.env <<EOF', 'EOF')).toMatch(
      /^PROXY_ENCRYPTION_KEY=\$\{PROXY_ENCRYPTION_KEY\}$/m
    );
  });

  it('rejects a malformed key at the prompt, before anything is changed', () => {
    const check = script.indexOf('if [[ ! "${PROXY_ENCRYPTION_KEY}" =~ ^[0-9a-fA-F]{64}$ ]]; then');
    const firstChange = script.indexOf('cat > deploy/runner/docker-compose.runner.yml <<COMPOSE');
    expect(check).toBeGreaterThan(-1);
    expect(check).toBeLessThan(firstChange);
  });

  it('removes a runner started under the old project name, and stops if that fails', () => {
    // Before the project name was pinned, the stack ran as project `runner`.
    // Left alone, that container (restart: unless-stopped) keeps claiming
    // runs on the old image next to the new one. `down` exits 0 when there
    // is nothing to remove, so a failure here is real and must abort.
    const down = script.indexOf('docker compose -p runner -f docker-compose.runner.yml down\n');
    const up = script.indexOf('docker compose -f docker-compose.runner.yml up -d --build');
    expect(down).toBeGreaterThan(-1);
    expect(up).toBeGreaterThan(-1);
    expect(down).toBeLessThan(up);
  });

  it('pins the compose project name so DOCKER_NETWORK names a network that exists', () => {
    // Compose names the default network `<project>_default`, and the project
    // defaults to the directory name (`runner`), not `crawlee-runner`.
    expect(compose).toMatch(/^name: crawlee-runner$/m);
    expect(compose).toMatch(/^ {6}- DOCKER_NETWORK=crawlee-runner_default$/m);
  });
});

describe('PaaS blueprints (Railway, Render)', () => {
  // A blueprint deploys only if the API's production startup accepts the env
  // it produces. These tests build that env the way each platform would
  // (generated values, references between services, values asked for at
  // deploy time), run the real start command against a stub `node`, and load
  // the real config and config-validator with the result.
  type Env = Record<string, string>;
  type RenderEnvVar = {
    key: string;
    value?: string | number | boolean;
    generateValue?: boolean;
    sync?: boolean;
    fromDatabase?: { name: string; property: string };
    fromService?: { name: string; type: string; property?: string; envVarKey?: string };
  };
  type RenderService = {
    type: string;
    name: string;
    dockerCommand?: string;
    healthCheckPath?: string;
    envVars?: RenderEnvVar[];
  };
  type Render = {
    databases: { name: string; plan: string; databaseName: string; user: string }[];
    services: RenderService[];
  };
  type RailwayService = {
    deploy?: { startCommand?: string; healthcheckPath?: string };
    variables: Record<string, string | { generator: string }>;
  };

  const render = parseYaml(read('render.yaml')) as Render;
  const railway = JSON.parse(read('railway.json')) as { services: Record<string, RailwayService> };
  const renderService = (name: string) => {
    const s = render.services.find((x) => x.name === name);
    expect(s, `render.yaml service ${name}`).toBeDefined();
    return s;
  };
  const renderApi = renderService('crawlee-api');
  const railwayApi = railway.services.api;

  const ALNUM = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  const randomString = (length: number, alphabet = ALNUM) =>
    Array.from({ length }, () => alphabet[randomInt(alphabet.length)]).join('');
  // Render documents generateValue as a base64-encoded 256-bit value. The
  // alphabet of Railway's `generator: secret` is not pinned here, so it gets
  // the same worst case (+, / and =).
  const generated = () => randomBytes(32).toString('base64');

  // What the operator types at Render's deploy-time prompts (sync: false).
  const RENDER_PROMPTS: Env = {
    PROXY_ENCRYPTION_KEY: randomBytes(32).toString('hex'), // openssl rand -hex 32
    CORS_ORIGINS: 'https://crawlee-dashboard.onrender.com',
  };

  /** The env Render gives `service`. Shared memo: one generated value per variable. */
  function renderEnv(service: RenderService, memo = new Map<string, Env>()): Env {
    const cached = memo.get(service.name);
    if (cached) return cached;
    const env: Env = {};
    memo.set(service.name, env);
    for (const v of service.envVars ?? []) {
      if (v.value !== undefined) env[v.key] = String(v.value);
      else if (v.generateValue) env[v.key] = generated();
      else if (v.sync === false) {
        expect(RENDER_PROMPTS, `${service.name}.${v.key} is asked for`).toHaveProperty(v.key);
        env[v.key] = RENDER_PROMPTS[v.key];
      } else if (v.fromDatabase) {
        const ref = v.fromDatabase;
        const db = render.databases.find((d) => d.name === ref.name);
        expect(db, `${service.name}.${v.key} references database ${ref.name}`).toBeDefined();
        expect(ref.property).toBe('connectionString');
        env[v.key] = `postgresql://${db?.user}:${randomString(32)}@dpg-test-a/${db?.databaseName}`;
      } else if (v.fromService) {
        const ref = v.fromService;
        const target = render.services.find((s) => s.name === ref.name && s.type === ref.type);
        expect(target, `${service.name}.${v.key} references ${ref.type}/${ref.name}`).toBeDefined();
        if (ref.envVarKey === 'RENDER_EXTERNAL_URL') {
          env[v.key] = `https://${ref.name}.onrender.com`; // set by Render, not the blueprint
        } else if (ref.envVarKey) {
          const value = renderEnv(target, memo)[ref.envVarKey];
          expect(value, `${service.name}.${v.key} = ${ref.name}.${ref.envVarKey}`).toBeDefined();
          env[v.key] = value;
        } else if (ref.type === 'redis' && ref.property === 'connectionString') {
          env[v.key] = 'redis://red-test:6379';
        } else {
          throw new Error(`unsimulated fromService ${JSON.stringify(ref)}`);
        }
      } else {
        throw new Error(`unsimulated env var ${JSON.stringify(v)}`);
      }
    }
    return env;
  }

  /** The env Railway gives service `name`, resolving template functions and references. */
  function railwayEnv(name: string, memo = new Map<string, Env>()): Env {
    const cached = memo.get(name);
    if (cached) return cached;
    const env: Env = {};
    memo.set(name, env);
    const plugins: Env = {
      'Postgres.DATABASE_URL': `postgresql://postgres:${randomString(32)}@postgres.railway.internal:5432/railway`,
      'Redis.REDIS_URL': `redis://default:${randomString(32)}@redis.railway.internal:6379`,
      RAILWAY_PUBLIC_DOMAIN: `${name}-production.up.railway.app`,
    };
    for (const [key, raw] of Object.entries(railway.services[name].variables)) {
      if (typeof raw !== 'string') {
        expect(raw, `${name}.${key}`).toEqual({ generator: 'secret' });
        env[key] = generated();
        continue;
      }
      env[key] = raw.replace(/\$\{\{\s*(.+?)\s*\}\}/g, (_, expr: string) => {
        const secret = expr.match(/^secret\((?:(\d+)(?:,\s*"([^"]+)")?)?\)$/);
        if (secret) return randomString(secret[1] ? Number(secret[1]) : 32, secret[2] ?? ALNUM);
        if (expr in plugins) return plugins[expr];
        const [svc, variable] = expr.split('.');
        expect(railway.services, `${name}.${key} references ${expr}`).toHaveProperty(svc);
        if (variable === 'RAILWAY_PRIVATE_DOMAIN') return `${svc}.railway.internal`;
        const value = railwayEnv(svc, memo)[variable];
        expect(value, `${name}.${key} references ${expr}`).toBeDefined();
        return value;
      });
    }
    return env;
  }

  /**
   * Runs a start command through sh (as the platform does: it parses the
   * command line) with a stub `node` on PATH that records each call.
   */
  function start(command: string, env: Env, failMigration = false) {
    const dir = mkdtempSync(join(tmpdir(), 'paas-start-'));
    try {
      const log = join(dir, 'calls.log');
      writeFileSync(
        join(dir, 'node'),
        [
          '#!/bin/sh',
          `printf '%s\\t%s\\n' "$*" "\${S3_ACCESS_KEY-unset}" >> "${log}"`,
          'if [ "$1" = packages/api/dist/db/migrate.js ] && [ -n "$FAIL_MIGRATION" ]; then exit 3; fi',
          '',
        ].join('\n')
      );
      chmodSync(join(dir, 'node'), 0o755);
      const r = spawnSync('sh', ['-c', command], {
        encoding: 'utf8',
        env: {
          ...env,
          PATH: `${dir}:${process.env.PATH}`,
          ...(failMigration ? { FAIL_MIGRATION: '1' } : {}),
        },
      });
      let lines: string[] = [];
      try {
        lines = readFileSync(log, 'utf8').trim().split('\n');
      } catch {
        // node was never called
      }
      const calls = lines.map((l) => {
        const [argv, s3AccessKey] = l.split('\t');
        return { argv, s3AccessKey };
      });
      return { status: r.status, calls };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }

  /** Loads the real config and validator with exactly `env` as process.env. */
  async function validate(env: Env) {
    const saved = process.env;
    process.env = { ...env };
    try {
      vi.resetModules();
      const { config } = await import('../src/config.js');
      const { validateSecurityConfig, assertPlatformConfig } =
        await import('../src/config-validator.js');
      assertPlatformConfig();
      return { config, result: validateSecurityConfig() };
    } finally {
      process.env = saved;
      vi.resetModules();
    }
  }

  const MIGRATE = 'packages/api/dist/db/migrate.js';
  const SERVE = 'packages/api/dist/index.js';
  const blueprints = {
    'render.yaml': {
      command: () => renderApi.dockerCommand ?? '',
      env: () => renderEnv(renderApi),
    },
    'railway.json': {
      command: () => railwayApi.deploy?.startCommand ?? '',
      env: () => railwayEnv('api'),
    },
  };
  const names = Object.keys(blueprints) as (keyof typeof blueprints)[];

  it('probes /health/ready, which answers only once PostgreSQL, Redis and S3 do', () => {
    // Health routes are registered outside the /v2 prefix (packages/api/src/index.ts).
    expect(renderApi.healthCheckPath).toBe('/health/ready');
    expect(railwayApi.deploy?.healthcheckPath).toBe('/health/ready');
  });

  it('render.yaml uses a current Postgres plan (legacy ones are refused for new databases)', () => {
    expect(render.databases.map((d) => d.plan)).toEqual(['basic-256mb']);
  });

  it('render.yaml defines every service and database it references', () => {
    const memo = new Map<string, Env>();
    for (const s of render.services) renderEnv(s, memo); // throws on a dangling reference
    expect(memo.size).toBe(render.services.length);
  });

  it.each(names)('%s migrates, then execs the API with the same env', (name) => {
    const bp = blueprints[name];
    const env = bp.env();
    const r = start(bp.command(), env);
    expect(r.status).toBe(0);
    expect(r.calls).toEqual([
      { argv: MIGRATE, s3AccessKey: env.S3_ACCESS_KEY },
      { argv: SERVE, s3AccessKey: env.S3_ACCESS_KEY },
    ]);
    // exec: node is the signalled process, so a redeploy's SIGTERM reaches it.
    expect(bp.command()).toBe(`sh -c "node ${MIGRATE} && exec node ${SERVE}"`);
  });

  it.each(names)('%s does not start the API when the migration fails', (name) => {
    const bp = blueprints[name];
    const r = start(bp.command(), bp.env(), true);
    expect(r.status).toBe(3);
    expect(r.calls.map((c) => c.argv)).toEqual([MIGRATE]);
  });

  it.each(names)('%s produces an env the API accepts in production', async (name) => {
    const env = blueprints[name].env();
    const { config, result } = await validate(env);
    expect(result).toEqual({ valid: true, errors: [], warnings: [] });
    expect(config.nodeEnv).toBe('production');
    expect(env.PROXY_ENCRYPTION_KEY).toMatch(/^[0-9a-f]{64}$/);
  });

  it('render.yaml asks for PROXY_ENCRYPTION_KEY, because a Render-generated value is refused', async () => {
    expect(renderApi.envVars?.find((v) => v.key === 'PROXY_ENCRYPTION_KEY')).toEqual({
      key: 'PROXY_ENCRYPTION_KEY',
      sync: false,
    });
    const { result } = await validate({
      ...renderEnv(renderApi),
      PROXY_ENCRYPTION_KEY: generated(),
    });
    expect(result.errors).toEqual([
      'PROXY_ENCRYPTION_KEY must be exactly 64 hex characters (32 bytes)',
    ]);
  });

  it('railway.json generates PROXY_ENCRYPTION_KEY as 64 hex characters', () => {
    expect(railwayApi.variables.PROXY_ENCRYPTION_KEY).toBe('${{secret(64, "abcdef0123456789")}}');
  });

  it('generates both S3 keys and hands the storage service the same ones', () => {
    for (const key of ['S3_ACCESS_KEY', 'S3_SECRET_KEY']) {
      expect(renderApi.envVars?.find((v) => v.key === key)).toEqual({ key, generateValue: true });
      expect(railwayApi.variables[key]).toEqual({ generator: 'secret' });
    }
    const renderMemo = new Map<string, Env>();
    const renderApiEnv = renderEnv(renderApi, renderMemo);
    const renderS3 = renderEnv(renderService('crawlee-minio'), renderMemo);
    const railwayMemo = new Map<string, Env>();
    const railwayApiEnv = railwayEnv('api', railwayMemo);
    const railwayS3 = railwayEnv('minio', railwayMemo);
    for (const [apiEnv, s3Env] of [
      [renderApiEnv, renderS3],
      [railwayApiEnv, railwayS3],
    ]) {
      expect([s3Env.MINIO_ROOT_USER, s3Env.MINIO_ROOT_PASSWORD]).toEqual([
        apiEnv.S3_ACCESS_KEY,
        apiEnv.S3_SECRET_KEY,
      ]);
      const insecure = [
        ...securityConstants.insecureS3Credentials,
        ...securityConstants.weakSecrets,
      ];
      for (const value of [...Object.values(apiEnv), ...Object.values(s3Env)]) {
        expect(insecure).not.toContain(value);
      }
    }
  });

  // The deploy buttons read the repository root; deploy/ keeps copies for
  // people who deploy from there. #189 fixed only the root, so the copies
  // still probed /v2/health.
  it.each([
    ['deploy/render/render.yaml', 'render.yaml'],
    ['deploy/railway/railway.json', 'railway.json'],
  ])('%s is identical to %s', (copy, root) => {
    expect(read(copy)).toBe(read(root));
  });
});

describe('stock docker-compose.yml', () => {
  const compose = read('docker-compose.yml');

  it('starts the API only if the migration succeeded, with node as the signalled process', () => {
    expect(compose).toContain(
      'command: sh -c "node packages/api/dist/db/migrate.js && exec node packages/api/dist/index.js"'
    );
  });

  it('uses a network name that does not depend on the checkout directory and differs from the VPS stack', () => {
    expect(compose).toMatch(/\n {2}crawlee-network:\n {4}name: crawlee-network\n/);
    expect(compose).toMatch(/^ {6}- DOCKER_NETWORK=crawlee-network$/m);
  });
});
