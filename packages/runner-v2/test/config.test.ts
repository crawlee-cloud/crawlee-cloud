import { describe, expect, it, vi } from 'vitest';
import { isAllowed, parseAllowedImages, repositoryOf } from '../src/allowedImages.js';
import { inspect } from 'node:util';
import { ConfigError, loadConfig } from '../src/config.js';
import { TEST_KEY_ID, TEST_SECRET } from './bucketSecrets.js';

const base = { RUNNER_API_URL: 'https://api.example.com', RUNNER_ALLOWED_IMAGES: 'ghcr.io/acme/*' };

describe('config: limits', () => {
  it('has a lease grace of 15 minutes and a cpu count of this machine, both settable', () => {
    const c = loadConfig(base);
    expect(c.leaseGraceSecs).toBe(900);
    expect(c.pullTimeoutSecs).toBe(1800);
    expect(c.cpus).toBeGreaterThan(0);
    const d = loadConfig({ ...base, RUNNER_LEASE_GRACE_SECS: '60', RUNNER_CPUS: '2.5' });
    expect(d).toMatchObject({ leaseGraceSecs: 60, cpus: 2.5 });
    expect(() => loadConfig({ ...base, RUNNER_CPUS: '0' })).toThrow(/RUNNER_CPUS/);
    expect(() => loadConfig({ ...base, RUNNER_LEASE_GRACE_SECS: '-1' })).toThrow(
      /RUNNER_LEASE_GRACE_SECS/
    );
  });
});

describe('config', () => {
  it('needs an API URL, defaults to /data and needs no Access headers', () => {
    expect(() => loadConfig({ RUNNER_ALLOWED_IMAGES: 'x/*' })).toThrow(
      /RUNNER_API_URL is required/
    );
    const c = loadConfig({ ...base, RUNNER_MEMORY_MB: '2048' });
    expect(c).toMatchObject({
      apiUrl: 'https://api.example.com',
      dataDir: '/data',
      enrollToken: null,
      accessHeaders: {},
      memoryMb: 2048,
    });
  });
  it('refuses plain http except to this machine, a path, half an Access pair and a missing allow-list', () => {
    expect(() => loadConfig({ ...base, RUNNER_API_URL: 'http://api.example.com' })).toThrow(
      ConfigError
    );
    expect(loadConfig({ ...base, RUNNER_API_URL: 'http://127.0.0.1:8787/' }).apiUrl).toBe(
      'http://127.0.0.1:8787'
    );
    expect(() => loadConfig({ ...base, RUNNER_API_URL: 'https://api.example.com/v2' })).toThrow(
      /without a path/
    );
    expect(() => loadConfig({ ...base, CF_ACCESS_CLIENT_ID: 'x' })).toThrow(/both/);
    expect(() => loadConfig({ RUNNER_API_URL: 'https://api.example.com' })).toThrow(
      /RUNNER_ALLOWED_IMAGES is required/
    );
    expect(
      loadConfig({ ...base, CF_ACCESS_CLIENT_ID: 'i', CF_ACCESS_CLIENT_SECRET: 's' }).accessHeaders
    ).toEqual({ 'CF-Access-Client-Id': 'i', 'CF-Access-Client-Secret': 's' });
  });
});

describe('allowed images', () => {
  const p = parseAllowedImages('ghcr.io/acme/*, crawlee-cloud/actor-*,docker.io/library/node');
  it('matches the repository, ignoring tag and digest, for registry and local images', () => {
    expect(repositoryOf('localhost:5000/x/y:1.0')).toBe('localhost:5000/x/y');
    expect(repositoryOf('ghcr.io/a/b@sha256:abc')).toBe('ghcr.io/a/b');
    expect(isAllowed('ghcr.io/acme/scraper:1.0', p)).toBe(true);
    expect(isAllowed('ghcr.io/acme/team/scraper@sha256:' + 'a'.repeat(64), p)).toBe(true);
    expect(isAllowed('crawlee-cloud/actor-shop:latest', p)).toBe(true);
    expect(isAllowed('docker.io/library/node:22', p)).toBe(true);
    expect(isAllowed('ghcr.io/evil/scraper:1', p)).toBe(false);
    expect(isAllowed('crawlee-cloud/other:1', p)).toBe(false);
    expect(isAllowed('ghcr.io/acme', p)).toBe(false);
  });
  it('refuses a bare * and junk', () => {
    expect(() => parseAllowedImages('*')).toThrow(/can't be/);
    expect(() => parseAllowedImages('ghcr.io/a b')).toThrow(/invalid/);
    expect(() => parseAllowedImages(' , ')).toThrow(/no images/);
  });
});

describe('config: execution settings', () => {
  it('runs nothing unless RUNNER_SLOTS is above 0', () => {
    expect(loadConfig(base)).toMatchObject({ slots: 0, dockerSocket: '/var/run/docker.sock' });
    expect(loadConfig(base).jobSpecSigningKey).toBeNull();
    expect(loadConfig({ ...base, RUNNER_SLOTS: '4' }).slots).toBe(4);
    for (const bad of ['-1', '1.5', 'x', '1000'])
      expect(() => loadConfig({ ...base, RUNNER_SLOTS: bad })).toThrow(/RUNNER_SLOTS/);
  });
  it('takes a socket path, a pids limit and an optional signing-key override', () => {
    const key = Buffer.alloc(32, 1).toString('base64');
    const c = loadConfig({
      ...base,
      RUNNER_DOCKER_SOCKET: '/run/user/1000/docker.sock',
      RUNNER_PIDS_LIMIT: '512',
      RUNNER_JOBSPEC_SIGNING_KEY: key,
    });
    expect(c).toMatchObject({
      dockerSocket: '/run/user/1000/docker.sock',
      pidsLimit: 512,
      jobSpecSigningKey: key,
    });
    expect(loadConfig(base).pidsLimit).toBe(1024);
    expect(() => loadConfig({ ...base, RUNNER_JOBSPEC_SIGNING_KEY: 'abc' })).toThrow(
      /RUNNER_JOBSPEC_SIGNING_KEY/
    );
    expect(() => loadConfig({ ...base, RUNNER_PIDS_LIMIT: '0' })).toThrow(/RUNNER_PIDS_LIMIT/);
  });
});

describe('config: self container', () => {
  it('is unset by default, takes an id or a name, and refuses anything else', () => {
    expect(loadConfig(base).selfContainer).toBeNull();
    expect(loadConfig({ ...base, RUNNER_SELF_CONTAINER: 'runner' }).selfContainer).toBe('runner');
    expect(loadConfig({ ...base, RUNNER_SELF_CONTAINER: 'a'.repeat(64) }).selfContainer).toBe(
      'a'.repeat(64)
    );
    for (const bad of ['../x', 'a b', '-x', 'x/y'])
      expect(() => loadConfig({ ...base, RUNNER_SELF_CONTAINER: bad })).toThrow(
        /RUNNER_SELF_CONTAINER/
      );
  });
});

describe('config: pull timeout', () => {
  it('is settable and validated, naming the variable', () => {
    expect(loadConfig({ ...base, RUNNER_PULL_TIMEOUT_SECS: '60' }).pullTimeoutSecs).toBe(60);
    expect(() => loadConfig({ ...base, RUNNER_PULL_TIMEOUT_SECS: '1' })).toThrow(
      /RUNNER_PULL_TIMEOUT_SECS/
    );
  });
});

describe('config: apify proxy upstream override', () => {
  it('is unset by default, takes host or host:port, and refuses anything else', () => {
    expect(loadConfig(base).apifyProxyUpstream).toBeNull();
    expect(
      loadConfig({ ...base, RUNNER_APIFY_PROXY_HOST: '127.0.0.1:18000' }).apifyProxyUpstream
    ).toEqual({ hostname: '127.0.0.1', port: 18000 });
    expect(
      loadConfig({ ...base, RUNNER_APIFY_PROXY_HOST: 'fake.test' }).apifyProxyUpstream
    ).toEqual({ hostname: 'fake.test', port: 8000 });
    // an IPv6 literal is kept bare (the gateway brackets it where a URL needs it)
    expect(
      loadConfig({ ...base, RUNNER_APIFY_PROXY_HOST: '[::1]:18000' }).apifyProxyUpstream
    ).toEqual({ hostname: '::1', port: 18000 });
    for (const bad of ['a b', 'x:0', 'x:70000', 'http://x', 'x/y'])
      expect(() => loadConfig({ ...base, RUNNER_APIFY_PROXY_HOST: bad })).toThrow(
        /RUNNER_APIFY_PROXY_HOST/
      );
  });
});

describe('config: API shim', () => {
  it('RUNNER_NETWORK_POOL defaults to 10.213.0.0/16 and is validated', () => {
    expect(loadConfig(base).networkPool).toBe('10.213.0.0/16');
    expect(loadConfig({ ...base, RUNNER_NETWORK_POOL: ' 10.40.0.0/20 ' }).networkPool).toBe(
      '10.40.0.0/20'
    );
    for (const bad of ['10.40.0.0/8', '10.40.0.0/28', '10.40.1.0/16', 'x'])
      expect(() => loadConfig({ ...base, RUNNER_NETWORK_POOL: bad }), bad).toThrow(
        /RUNNER_NETWORK_POOL/
      );
  });

  it('is off unless RUNNER_API_SHIM is 1', () => {
    expect(loadConfig(base).apiShim).toBe(false);
    expect(loadConfig({ ...base, RUNNER_API_SHIM: '' }).apiShim).toBe(false);
    expect(loadConfig({ ...base, RUNNER_API_SHIM: '0' }).apiShim).toBe(false);
    expect(loadConfig({ ...base, RUNNER_API_SHIM: '1' }).apiShim).toBe(true);
    expect(loadConfig({ ...base, RUNNER_API_SHIM: ' 1 ' }).apiShim).toBe(true);
  });

  it('RUNNER_PRIVATE_PREVIEW is on by default, off with 0, and refuses anything else', () => {
    expect(loadConfig(base).privatePreview).toBe(true);
    expect(loadConfig({ ...base, RUNNER_PRIVATE_PREVIEW: '' }).privatePreview).toBe(true);
    expect(loadConfig({ ...base, RUNNER_PRIVATE_PREVIEW: '1' }).privatePreview).toBe(true);
    expect(loadConfig({ ...base, RUNNER_PRIVATE_PREVIEW: ' 0 ' }).privatePreview).toBe(false);
    expect(() => loadConfig({ ...base, RUNNER_PRIVATE_PREVIEW: 'no' })).toThrow(
      /RUNNER_PRIVATE_PREVIEW/
    );
  });
});

describe('config: machine id', () => {
  const load = (v: string) => loadConfig({ ...base, RUNNER_MACHINE_ID: v });

  it('config reads RUNNER_MACHINE_ID', () => {
    expect(loadConfig(base).machineId).toBeUndefined();
    expect(load('   ').machineId).toBeUndefined();
    expect(load('').machineId).toBeUndefined();
    expect(load(' a ').machineId).toBe('a');
    expect(load('vm-1.eu_west:42').machineId).toBe('vm-1.eu_west:42');
    expect(load('m'.repeat(128)).machineId).toBe('m'.repeat(128));
  });

  it('config rejects a machine id with spaces', () => {
    expect(() => load('a b')).toThrow(ConfigError);
    for (const bad of ['a b', 'a/b', 'é', 'a\nb', 'm'.repeat(129)])
      expect(() => load(bad)).toThrow(/RUNNER_MACHINE_ID/);
  });

  it('names the variable and echoes no configuration', () => {
    let message = '';
    try {
      loadConfig({
        ...base,
        RUNNER_MACHINE_ID: 'bad value',
        RUNNER_ENROLL_TOKEN: 'tok-zzz',
        CF_ACCESS_CLIENT_ID: 'cid-zzz',
        CF_ACCESS_CLIENT_SECRET: 'sec-zzz',
      });
    } catch (err) {
      message = (err as Error).message;
    }
    expect(message).toMatch(/RUNNER_MACHINE_ID/);
    expect(message).not.toMatch(/bad value|zzz|example\.com|acme/);
  });
});

describe('config: bucket', () => {
  const bucket = {
    ...base,
    RUNNER_BUCKET_ENDPOINT: 'https://s3.example.com',
    RUNNER_BUCKET_NAME: 'my-bucket',
    RUNNER_BUCKET_ACCESS_KEY_ID: TEST_KEY_ID,
    RUNNER_BUCKET_SECRET_ACCESS_KEY: TEST_SECRET,
  };
  const SECRET = TEST_SECRET;
  it('is null when nothing is set', () => {
    expect(loadConfig(base).bucket).toBeNull();
  });
  it('reads the settings with their defaults', () => {
    expect(loadConfig(bucket).bucket).toEqual({
      endpoint: 'https://s3.example.com',
      bucket: 'my-bucket',
      region: 'us-east-1',
      pathStyle: true,
      credentials: { accessKeyId: TEST_KEY_ID, secretAccessKey: TEST_SECRET },
    });
    const c = loadConfig({
      ...bucket,
      RUNNER_BUCKET_REGION: 'eu-central-1',
      RUNNER_BUCKET_PATH_STYLE: '0',
      RUNNER_BUCKET_ACCESS_KEY_ID: 'id',
      RUNNER_BUCKET_SECRET_ACCESS_KEY: SECRET,
    }).bucket;
    expect(c).toMatchObject({
      region: 'eu-central-1',
      pathStyle: false,
      credentials: { accessKeyId: 'id', secretAccessKey: SECRET },
    });
  });
  it('accepts http only to this machine', () => {
    expect(() => loadConfig({ ...bucket, RUNNER_BUCKET_ENDPOINT: 'http://minio:9000' })).toThrow(
      /RUNNER_BUCKET_ENDPOINT must use https/
    );
    expect(
      loadConfig({ ...bucket, RUNNER_BUCKET_ENDPOINT: 'http://127.0.0.1:9000' }).bucket?.endpoint
    ).toBe('http://127.0.0.1:9000');
    expect(
      loadConfig({ ...bucket, RUNNER_BUCKET_ENDPOINT: 'http://[::1]:9000/' }).bucket?.endpoint
    ).toBe('http://[::1]:9000');
  });
  it.each([
    'https://s3.example.com/path',
    'https://u:p@s3.example.com',
    'https://s3.example.com/?a=1',
    'https://s3.example.com?a=1',
    'https://s3.example.com/#f',
    'https://s3.example.com#f',
    'nonsense',
  ])('refuses the endpoint %s', (RUNNER_BUCKET_ENDPOINT) => {
    expect(() => loadConfig({ ...bucket, RUNNER_BUCKET_ENDPOINT })).toThrow(ConfigError);
  });
  it('refuses a bad name, region and path-style value', () => {
    for (const n of ['a', 'A-bucket', 'a..b', '-ab', 'ab-', 'x'.repeat(64)])
      expect(() => loadConfig({ ...bucket, RUNNER_BUCKET_NAME: n })).toThrow(/RUNNER_BUCKET_NAME/);
    expect(() => loadConfig({ ...bucket, RUNNER_BUCKET_REGION: 'US East' })).toThrow(
      /RUNNER_BUCKET_REGION/
    );
    expect(() => loadConfig({ ...bucket, RUNNER_BUCKET_PATH_STYLE: 'yes' })).toThrow(
      /RUNNER_BUCKET_PATH_STYLE/
    );
  });
  it.each([
    ['RUNNER_BUCKET_ENDPOINT', ['RUNNER_BUCKET_ENDPOINT']],
    ['RUNNER_BUCKET_NAME', ['RUNNER_BUCKET_NAME']],
    ['RUNNER_BUCKET_ACCESS_KEY_ID', ['RUNNER_BUCKET_ACCESS_KEY_ID']],
    ['RUNNER_BUCKET_SECRET_ACCESS_KEY', ['RUNNER_BUCKET_SECRET_ACCESS_KEY']],
  ])('without %s the config is refused, naming it and no value', (drop, named) => {
    const env: Record<string, string> = { ...bucket };
    delete env[drop];
    let msg = '';
    try {
      loadConfig(env);
    } catch (e) {
      msg = (e as Error).message;
    }
    for (const n of named) expect(msg).toContain(n);
    for (const v of [TEST_KEY_ID, TEST_SECRET, 'my-bucket', 's3.example.com'])
      expect(msg).not.toContain(v);
  });
  it.each([
    { RUNNER_BUCKET_REGION: 'eu-central-1' },
    { RUNNER_BUCKET_PATH_STYLE: '0' },
    { RUNNER_BUCKET_NAME: 'my-bucket' },
    { RUNNER_BUCKET_ACCESS_KEY_ID: 'x' },
    { RUNNER_BUCKET_ENDPOINT: 'https://s3.example.com' },
  ])('any single bucket setting (%j) without the full required set is refused', (one) => {
    expect(() => loadConfig({ ...base, ...one })).toThrow(ConfigError);
  });
  it('an endpoint and a name without keys is refused, naming both key variables and no values', () => {
    let msg = '';
    try {
      loadConfig({
        ...base,
        RUNNER_BUCKET_ENDPOINT: 'https://s3.example.com',
        RUNNER_BUCKET_NAME: 'my-bucket',
      });
    } catch (e) {
      msg = (e as Error).message;
    }
    expect(msg).toContain(
      'RUNNER_BUCKET_ACCESS_KEY_ID and RUNNER_BUCKET_SECRET_ACCESS_KEY are missing'
    );
    expect(msg).not.toContain('s3.example.com');
    expect(msg).not.toContain('my-bucket');
  });
  it('names every missing variable', () => {
    expect(() => loadConfig({ ...base, RUNNER_BUCKET_REGION: 'eu-west-1' })).toThrow(
      /ENDPOINT and RUNNER_BUCKET_NAME and RUNNER_BUCKET_ACCESS_KEY_ID and RUNNER_BUCKET_SECRET_ACCESS_KEY are missing/
    );
  });
  it('the credentials print and serialise as redacted', () => {
    const c = loadConfig(bucket);
    expect(JSON.stringify(c)).not.toContain(TEST_SECRET);
    expect(inspect(c, { depth: 5 })).not.toContain(TEST_SECRET);
    expect(`${JSON.stringify(c.bucket)} ${inspect(c.bucket)}`).not.toContain(TEST_KEY_ID);
    expect(c.bucket?.credentials.secretAccessKey).toBe(TEST_SECRET);
  });
  it('writes nothing to the console while loading', () => {
    const spy = vi.spyOn(console, 'log');
    const err = vi.spyOn(console, 'error');
    loadConfig({
      ...bucket,
      RUNNER_BUCKET_ACCESS_KEY_ID: 'id',
      RUNNER_BUCKET_SECRET_ACCESS_KEY: SECRET,
    });
    expect(JSON.stringify([...spy.mock.calls, ...err.mock.calls])).not.toContain(SECRET);
    spy.mockRestore();
    err.mockRestore();
  });
});
