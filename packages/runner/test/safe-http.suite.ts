/**
 * Shared behavioural test vectors for the SSRF-safe outbound HTTP client.
 *
 * The client is duplicated byte-for-byte in packages/runner/src/safe-http.ts
 * and packages/api/src/lib/safe-http.ts (the two packages share no runtime
 * package). Each package runs this suite against its own copy, so both
 * copies are proven to agree on every vector below.
 *
 * No test touches real DNS or the internet: every call injects a resolver,
 * and "public" hosts are dialled on a local test server through the
 * `dialAddress` seam, which only runs AFTER the pinned address is checked.
 */
import http from 'node:http';
import type { AddressInfo, BlockList } from 'node:net';
import { describe, it, expect, vi, beforeAll, afterAll, beforeEach } from 'vitest';

interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

interface SafeHttpModule {
  isBlockedIp: (ip: string) => boolean;
  parsePrivateAllowlist: (value: string | undefined) => BlockList | undefined;
  safeRequest: (
    url: string,
    options?: {
      method?: string;
      headers?: Record<string, string>;
      body?: string;
      timeoutMs?: number;
      maxResponseBytes?: number;
      maxRedirects?: number;
      resolveHost?: (hostname: string) => Promise<ResolvedAddress[]>;
      dialAddress?: (pinned: ResolvedAddress) => ResolvedAddress;
      allowPrivate?: BlockList;
    }
  ) => Promise<{
    status: number;
    ok: boolean;
    body: string;
    truncated: boolean;
    url: string;
    privateTarget: boolean;
  }>;
  SafeRequestError: new (...args: never[]) => Error & { reason: string; permanent: boolean };
  publicErrorMessage: (err: unknown) => string;
  RESPONSE_BODY_STORAGE_CAP: number;
}

const PUBLIC_IP = '93.184.216.34';
const PUBLIC_IP_2 = '93.184.216.35';

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void;

export function runSafeHttpSuite(name: string, load: () => Promise<SafeHttpModule>): void {
  describe(`safe-http (${name})`, () => {
    let mod: SafeHttpModule;
    let server: http.Server;
    let port: number;
    let handler: Handler;
    let received: {
      method?: string;
      url?: string;
      headers: http.IncomingHttpHeaders;
      body: string;
    }[];

    beforeAll(async () => {
      mod = await load();
      server = http.createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (c: Buffer) => chunks.push(c));
        req.on('end', () => {
          const body = Buffer.concat(chunks).toString('utf8');
          received.push({ method: req.method, url: req.url, headers: req.headers, body });
          handler(req, res, body);
        });
      });
      await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
      port = (server.address() as AddressInfo).port;
    });

    afterAll(async () => {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    });

    beforeEach(() => {
      received = [];
      handler = (_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/plain' });
        res.end('ok');
      };
    });

    /** Resolver that maps names via a table and fails loudly on anything else. */
    function resolverFor(table: Record<string, string[]>) {
      return vi.fn(async (hostname: string): Promise<ResolvedAddress[]> => {
        const ips = table[hostname];
        if (!ips) throw new Error(`unexpected DNS lookup for ${hostname}`);
        return ips.map((address) => ({ address, family: address.includes(':') ? 6 : 4 }));
      });
    }

    /** Dial every (already validated) pinned address on the local test server. */
    function dialLocal() {
      return vi.fn(
        (_pinned: ResolvedAddress): ResolvedAddress => ({ address: '127.0.0.1', family: 4 })
      );
    }

    const noDns = () =>
      vi.fn(async (hostname: string): Promise<ResolvedAddress[]> => {
        throw new Error(`DNS must not be queried for ${hostname}`);
      });

    async function expectBlocked(promise: Promise<unknown>, reason = 'BLOCKED') {
      const err = await promise.then(
        () => {
          throw new Error('expected the request to be rejected');
        },
        (e: unknown) => e
      );
      expect(err).toBeInstanceOf(mod.SafeRequestError);
      expect((err as { reason: string }).reason).toBe(reason);
      return err as Error & { reason: string; permanent: boolean };
    }

    describe('isBlockedIp', () => {
      const blocked = [
        '0.0.0.0',
        '0.1.2.3',
        '10.0.0.1',
        '10.255.255.255',
        '100.64.0.1',
        '100.127.255.254',
        '127.0.0.1',
        '127.1.2.3',
        '169.254.169.254',
        '169.254.0.1',
        '172.16.0.1',
        '172.31.255.255',
        '192.0.0.8',
        '192.0.2.1',
        '192.168.1.1',
        '198.18.0.1',
        '198.51.100.7',
        '203.0.113.9',
        '224.0.0.1',
        '239.255.255.250',
        '240.0.0.1',
        '255.255.255.255',
        '::',
        '::1',
        '::ffff:127.0.0.1',
        '::ffff:a9fe:a9fe',
        '::ffff:8.8.8.8', // mapped forms are blocked outright
        '::127.0.0.1', // IPv4-compatible
        '64:ff9b::a9fe:a9fe', // NAT64
        'fc00::1',
        'fd12:3456::1',
        'fe80::1',
        'fe80::1%eth0',
        'febf::1',
        'ff02::1',
        '2001:db8::1',
        '2002:a9fe:a9fe::1', // 6to4
        '2001:0:4136:e378::1', // Teredo
        '[::1]',
        'not-an-ip',
        '',
      ];
      const allowed = [
        '8.8.8.8',
        '1.1.1.1',
        PUBLIC_IP,
        '100.63.255.255',
        '100.128.0.0',
        '172.15.255.255',
        '172.32.0.1',
        '169.253.0.1',
        '2606:4700:4700::1111',
        '2a00:1450:4001:80b::200e',
      ];
      it.each(blocked)('blocks %s', (ip) => {
        expect(mod.isBlockedIp(ip)).toBe(true);
      });
      it.each(allowed)('allows %s', (ip) => {
        expect(mod.isBlockedIp(ip)).toBe(false);
      });
    });

    describe('blocked destinations', () => {
      it('blocks a DNS name that resolves to the metadata address (169.254.169.254.nip.io)', async () => {
        const resolveHost = resolverFor({ '169.254.169.254.nip.io': ['169.254.169.254'] });
        const dialAddress = dialLocal();
        const err = await expectBlocked(
          mod.safeRequest('http://169.254.169.254.nip.io/latest/meta-data', {
            resolveHost,
            dialAddress,
          })
        );
        expect(err.permanent).toBe(true);
        expect(resolveHost).toHaveBeenCalledTimes(1);
        expect(dialAddress).not.toHaveBeenCalled();
        expect(received).toHaveLength(0);
      });

      it.each([
        'http://[::ffff:169.254.169.254]/',
        'http://[::ffff:127.0.0.1]:8080/',
        'http://2130706433/',
        'http://0177.0.0.1/',
        'http://0x7f.1/',
        'http://127.1/',
        'http://100.64.0.1/',
        'http://[fe80::1]/',
        'http://[fd00::1]/',
        'http://0.0.0.0/',
        'http://255.255.255.255/',
      ])('blocks the literal %s without DNS or dialling', async (url) => {
        const resolveHost = noDns();
        const dialAddress = dialLocal();
        await expectBlocked(mod.safeRequest(url, { resolveHost, dialAddress }));
        expect(resolveHost).not.toHaveBeenCalled();
        expect(dialAddress).not.toHaveBeenCalled();
      });

      it('blocks a name resolving to both a public and a private address', async () => {
        const resolveHost = resolverFor({ 'mixed.example': [PUBLIC_IP, '10.0.0.5'] });
        const dialAddress = dialLocal();
        await expectBlocked(mod.safeRequest('http://mixed.example/', { resolveHost, dialAddress }));
        expect(dialAddress).not.toHaveBeenCalled();
      });

      it('blocks localhost via resolution', async () => {
        const resolveHost = resolverFor({ localhost: ['127.0.0.1', '::1'] });
        await expectBlocked(mod.safeRequest('http://localhost:9999/', { resolveHost }));
      });

      it.each(['ftp://example.com/', 'file:///etc/passwd', 'gopher://example.com/', 'nope'])(
        'rejects unsupported or invalid URL %s',
        async (url) => {
          const resolveHost = noDns();
          const err = await expectBlocked(mod.safeRequest(url, { resolveHost }), 'INVALID_URL');
          expect(err.permanent).toBe(true);
          expect(resolveHost).not.toHaveBeenCalled();
        }
      );

      it('fails closed when DNS returns no addresses', async () => {
        const resolveHost = vi.fn(async () => [] as ResolvedAddress[]);
        await expectBlocked(mod.safeRequest('http://empty.example/', { resolveHost }), 'DNS');
      });

      it('maps a resolver failure to a DNS error', async () => {
        const resolveHost = vi.fn(async (): Promise<ResolvedAddress[]> => {
          throw new Error('getaddrinfo ENOTFOUND 10.1.2.3-internal');
        });
        await expectBlocked(mod.safeRequest('http://gone.example/', { resolveHost }), 'DNS');
      });
    });

    describe('allowed destinations', () => {
      it('delivers to a normal public URL, pinned to the checked address', async () => {
        handler = (_req, res) => {
          res.writeHead(201, { 'Content-Type': 'text/plain' });
          res.end('received');
        };
        const resolveHost = resolverFor({ 'hooks.example.com': [PUBLIC_IP] });
        const dialAddress = dialLocal();

        const res = await mod.safeRequest(`http://hooks.example.com:${port}/receive?x=1`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Secret': 's3cr3t' },
          body: '{"hello":"world"}',
          resolveHost,
          dialAddress,
        });

        expect(res).toMatchObject({ status: 201, ok: true, body: 'received', truncated: false });
        expect(dialAddress).toHaveBeenCalledWith({ address: PUBLIC_IP, family: 4 });
        expect(received).toHaveLength(1);
        expect(received[0]).toMatchObject({
          method: 'POST',
          url: '/receive?x=1',
          body: '{"hello":"world"}',
        });
        // Host header keeps the original name (virtual hosting / SNI parity).
        expect(received[0].headers.host).toBe(`hooks.example.com:${port}`);
        expect(received[0].headers['x-secret']).toBe('s3cr3t');
      });

      it('resolves exactly once per hop, so a rebinding resolver cannot swap the address', async () => {
        let calls = 0;
        const resolveHost = vi.fn(async (): Promise<ResolvedAddress[]> => {
          calls += 1;
          return [{ address: calls === 1 ? PUBLIC_IP : '169.254.169.254', family: 4 }];
        });
        const dialAddress = dialLocal();

        const res = await mod.safeRequest(`http://rebind.example:${port}/`, {
          resolveHost,
          dialAddress,
        });

        expect(res.ok).toBe(true);
        expect(resolveHost).toHaveBeenCalledTimes(1);
        expect(dialAddress).toHaveBeenCalledTimes(1);
        expect(dialAddress).toHaveBeenCalledWith({ address: PUBLIC_IP, family: 4 });
      });

      it('returns non-2xx responses with ok=false', async () => {
        handler = (_req, res) => {
          res.writeHead(503);
          res.end('unavailable');
        };
        const res = await mod.safeRequest(`http://hooks.example.com:${port}/`, {
          resolveHost: resolverFor({ 'hooks.example.com': [PUBLIC_IP] }),
          dialAddress: dialLocal(),
        });
        expect(res).toMatchObject({ status: 503, ok: false, body: 'unavailable' });
      });
    });

    describe('redirects', () => {
      it('blocks a public URL that 302-redirects to an internal IP, without dialling it', async () => {
        handler = (_req, res) => {
          res.writeHead(302, { Location: 'http://169.254.169.254/latest/meta-data/' });
          res.end('redirect body that must not be returned');
        };
        const resolveHost = resolverFor({ 'hooks.example.com': [PUBLIC_IP] });
        const dialAddress = dialLocal();

        await expectBlocked(
          mod.safeRequest(`http://hooks.example.com:${port}/`, {
            method: 'POST',
            body: '{}',
            resolveHost,
            dialAddress,
          })
        );

        expect(received).toHaveLength(1);
        expect(dialAddress).toHaveBeenCalledTimes(1);
        expect(dialAddress).toHaveBeenCalledWith({ address: PUBLIC_IP, family: 4 });
      });

      it('blocks a redirect to a name that resolves to a private address', async () => {
        handler = (_req, res) => {
          res.writeHead(307, { Location: 'http://internal.example/admin' });
          res.end();
        };
        const resolveHost = resolverFor({
          'hooks.example.com': [PUBLIC_IP],
          'internal.example': ['10.0.0.1'],
        });
        const dialAddress = dialLocal();

        await expectBlocked(
          mod.safeRequest(`http://hooks.example.com:${port}/`, { resolveHost, dialAddress })
        );
        expect(resolveHost).toHaveBeenCalledWith('internal.example');
        expect(dialAddress).toHaveBeenCalledTimes(1);
      });

      it('follows a public redirect, re-pinning the new host and dropping caller headers cross-origin', async () => {
        handler = (req, res) => {
          if (req.headers.host?.startsWith('first.example')) {
            res.writeHead(307, { Location: `http://second.example:${port}/final` });
            res.end();
            return;
          }
          res.writeHead(200);
          res.end('final');
        };
        const resolveHost = resolverFor({
          'first.example': [PUBLIC_IP],
          'second.example': [PUBLIC_IP_2],
        });
        const dialAddress = dialLocal();

        const res = await mod.safeRequest(`http://first.example:${port}/start`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', Authorization: 'Bearer secret' },
          body: '{"a":1}',
          resolveHost,
          dialAddress,
        });

        expect(res).toMatchObject({ status: 200, body: 'final' });
        expect(res.url).toBe(`http://second.example:${port}/final`);
        expect(dialAddress.mock.calls.map((c) => c[0].address)).toEqual([PUBLIC_IP, PUBLIC_IP_2]);
        expect(received[1]).toMatchObject({ method: 'POST', url: '/final', body: '{"a":1}' });
        expect(received[1].headers.authorization).toBeUndefined();
      });

      it('turns a 303 into a body-less GET and keeps caller headers same-origin', async () => {
        handler = (req, res) => {
          if (req.url === '/start') {
            res.writeHead(303, { Location: '/next' });
            res.end();
            return;
          }
          res.writeHead(200);
          res.end('done');
        };
        const res = await mod.safeRequest(`http://hooks.example.com:${port}/start`, {
          method: 'POST',
          headers: { 'X-Token': 'abc' },
          body: '{"a":1}',
          resolveHost: resolverFor({ 'hooks.example.com': [PUBLIC_IP] }),
          dialAddress: dialLocal(),
        });
        expect(res.body).toBe('done');
        expect(received[1]).toMatchObject({ method: 'GET', url: '/next', body: '' });
        expect(received[1].headers['x-token']).toBe('abc');
      });

      it('caps the number of redirects', async () => {
        handler = (_req, res) => {
          res.writeHead(302, { Location: '/again' });
          res.end();
        };
        const err = await expectBlocked(
          mod.safeRequest(`http://hooks.example.com:${port}/`, {
            maxRedirects: 3,
            resolveHost: resolverFor({ 'hooks.example.com': [PUBLIC_IP] }),
            dialAddress: dialLocal(),
          }),
          'TOO_MANY_REDIRECTS'
        );
        expect(err.permanent).toBe(false);
        expect(received).toHaveLength(4); // initial + 3 redirects
      });
    });

    describe('limits', () => {
      it('caps the response body and reports truncation', async () => {
        handler = (_req, res) => {
          res.writeHead(200);
          res.end('x'.repeat(200_000));
        };
        const res = await mod.safeRequest(`http://hooks.example.com:${port}/`, {
          maxResponseBytes: 100,
          resolveHost: resolverFor({ 'hooks.example.com': [PUBLIC_IP] }),
          dialAddress: dialLocal(),
        });
        expect(res.body).toBe('x'.repeat(100));
        expect(res.truncated).toBe(true);
      });

      it('defaults the body cap to the storage cap and strips NUL bytes', async () => {
        handler = (_req, res) => {
          res.writeHead(200);
          res.end(`a\u0000b${'y'.repeat(5000)}`);
        };
        const res = await mod.safeRequest(`http://hooks.example.com:${port}/`, {
          resolveHost: resolverFor({ 'hooks.example.com': [PUBLIC_IP] }),
          dialAddress: dialLocal(),
        });
        expect(res.body.startsWith('ab')).toBe(true);
        expect(res.body).not.toContain('\u0000');
        expect(res.body.length).toBeLessThanOrEqual(mod.RESPONSE_BODY_STORAGE_CAP);
      });

      it('enforces an overall timeout', async () => {
        handler = () => {
          /* never respond */
        };
        const started = Date.now();
        const err = await expectBlocked(
          mod.safeRequest(`http://hooks.example.com:${port}/`, {
            timeoutMs: 150,
            resolveHost: resolverFor({ 'hooks.example.com': [PUBLIC_IP] }),
            dialAddress: dialLocal(),
          }),
          'TIMEOUT'
        );
        expect(err.permanent).toBe(false);
        expect(Date.now() - started).toBeLessThan(2000);
      });

      it('times out a hanging DNS lookup too', async () => {
        const resolveHost = vi.fn(() => new Promise<ResolvedAddress[]>(() => undefined));
        await expectBlocked(
          mod.safeRequest('http://slow-dns.example/', { timeoutMs: 100, resolveHost }),
          'TIMEOUT'
        );
      });

      it('maps connection failures to a NETWORK error', async () => {
        const closed = http.createServer();
        await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
        const deadPort = (closed.address() as AddressInfo).port;
        await new Promise<void>((resolve) => closed.close(() => resolve()));

        const err = await expectBlocked(
          mod.safeRequest(`http://hooks.example.com:${deadPort}/`, {
            resolveHost: resolverFor({ 'hooks.example.com': [PUBLIC_IP] }),
            dialAddress: dialLocal(),
          }),
          'NETWORK'
        );
        expect(err.permanent).toBe(false);
      });
    });

    describe('private-address allowlist (WEBHOOK_ALLOW_PRIVATE_CIDRS)', () => {
      it('is off by default: empty input allows nothing', () => {
        expect(mod.parsePrivateAllowlist(undefined)).toBeUndefined();
        expect(mod.parsePrivateAllowlist(' , ')).toBeUndefined();
      });

      it.each([
        ['malformed', 'nope'],
        ['bad prefix', '10.0.0.0/x'],
        ['empty prefix', '10.0.0.0/'],
        ['prefix too long', '10.0.0.0/33'],
        ['IPv4 wider than /8', '10.0.0.0/7'],
        ['everything', '0.0.0.0/0'],
        ['loopback', '127.0.0.0/8'],
        ['link-local / metadata', '169.254.169.254/32'],
        ['multicast', '224.0.0.0/8'],
        ['IPv6 wider than /32', 'fd00::/8'],
        ['IPv6 outside fc00::/7', '2001:db8::/32'],
        ['IPv6 loopback', '::1/128'],
        ['IPv4-mapped IPv6', '::ffff:10.0.0.0/104'],
      ])('rejects %s (%s) at startup', (_label, entry) => {
        expect(() => mod.parsePrivateAllowlist(entry)).toThrow(/Invalid CIDR/);
      });

      it('lets a listed private range through, pinned, and flags the response as private', async () => {
        const allowPrivate = mod.parsePrivateAllowlist('10.20.0.0/16, fd12:3456::/32');
        const dialAddress = dialLocal();
        const res = await mod.safeRequest(`http://receiver.internal:${port}/`, {
          resolveHost: resolverFor({ 'receiver.internal': ['10.20.3.4'] }),
          dialAddress,
          allowPrivate,
        });
        expect(res.ok).toBe(true);
        expect(res.privateTarget).toBe(true);
        expect(dialAddress).toHaveBeenCalledWith({ address: '10.20.3.4', family: 4 });
      });

      it('marks public deliveries as not private', async () => {
        const res = await mod.safeRequest(`http://hooks.example.com:${port}/`, {
          resolveHost: resolverFor({ 'hooks.example.com': [PUBLIC_IP] }),
          dialAddress: dialLocal(),
          allowPrivate: mod.parsePrivateAllowlist('10.20.0.0/16'),
        });
        expect(res.privateTarget).toBe(false);
      });

      it('still blocks private addresses outside the listed ranges', async () => {
        const allowPrivate = mod.parsePrivateAllowlist('10.20.0.0/16');
        for (const ip of ['10.21.0.1', '169.254.169.254', '127.0.0.1', '::ffff:10.20.3.4']) {
          const err = await mod
            .safeRequest('http://x.internal/', {
              resolveHost: resolverFor({ 'x.internal': [ip] }),
              allowPrivate,
            })
            .catch((e) => e);
          expect(err).toBeInstanceOf(mod.SafeRequestError);
          expect(err.reason).toBe('BLOCKED');
        }
      });
    });

    describe('publicErrorMessage', () => {
      it('never leaks internal details from the underlying error', async () => {
        const resolveHost = resolverFor({ 'x.example': ['10.9.8.7'] });
        const err = await mod.safeRequest('http://x.example/', { resolveHost }).catch((e) => e);
        const msg = mod.publicErrorMessage(err);
        expect(msg).toBe('Webhook URL targets a private/internal network address');
        expect(msg).not.toContain('10.9.8.7');
      });

      it('uses a generic message for unknown errors', () => {
        const msg = mod.publicErrorMessage(new Error('connect ECONNREFUSED 10.0.0.1:5432'));
        expect(msg).not.toContain('10.0.0.1');
        expect(mod.publicErrorMessage('weird')).toBe(msg);
      });
    });
  });
}
