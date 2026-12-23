/** The per-run proxy gateway, on loopback, with an injected resolver and refusal rule. */
import http from 'node:http';
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { isRefusedAddress } from '@crawlee-cloud/runner-protocol';
import {
  firstOf,
  ProxyGateway,
  parseAuthority,
  resolverLookup,
  STATUS_BODY,
  type GatewayOptions,
} from '../src/proxy/gateway.js';
import { fillPlaceholders, UpstreamPicker } from '../src/proxy/upstream.js';
import { parseApifyUsername, parseBasicAuth, parseProxyUsername } from '../src/proxy/username.js';

const PASS = 'p'.repeat(43);
const auth = (user = 'auto', pass = PASS) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString('base64')}`;

/** 127.0.0.1 stands in for a public address; everything else follows the real policy. */
const isRefused = (ip: string) => ip !== '127.0.0.1' && isRefusedAddress(ip);
const NAMES: Record<string, string[]> = {
  'site.example': ['127.0.0.1'],
  'rebind.example': ['10.0.0.5'],
  'mixed.example': ['127.0.0.1', '169.254.169.254'],
  'api.example': ['127.0.0.1'],
  'cp.example': ['8.8.4.4'],
  'up.example': ['127.0.0.1'],
  'private-up.example': ['192.168.1.1'],
};
const lookup = async (h: string): Promise<string[]> => {
  const r = NAMES[h];
  if (!r) throw new Error('ENOTFOUND');
  return r;
};

const closers: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  while (closers.length) await closers.pop()?.();
});

async function target(): Promise<number> {
  const s = http.createServer((req, res) => {
    const body = JSON.stringify({
      url: req.url,
      host: req.headers.host,
      pa: req.headers['proxy-authorization'] ?? null,
    });
    res.writeHead(200, { 'content-type': 'text/plain', 'content-length': Buffer.byteLength(body) });
    res.end(body);
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => s.close(() => r())));
  return (s.address() as net.AddressInfo).port;
}

async function gateway(
  o: Partial<GatewayOptions> = {}
): Promise<{ gw: ProxyGateway; port: number }> {
  const gw = new ProxyGateway({
    host: '127.0.0.1',
    password: PASS,
    mode: 'direct',
    lookup,
    isRefused,
    controlPlaneHost: 'cp.example',
    ...o,
  });
  const { port } = await gw.start();
  gw.setAllowedClients(['127.0.0.1']);
  closers.push(() => gw.close());
  return { gw, port };
}

/** Sends raw bytes and collects everything until the server closes or `until` matches. */
function raw(port: number, data: string, until?: RegExp): Promise<string> {
  return new Promise((resolve) => {
    const s = net.connect(port, '127.0.0.1');
    let out = '';
    const done = () => {
      s.destroy();
      resolve(out);
    };
    s.on('data', (d) => {
      out += d.toString('latin1');
      if (until?.test(out)) done();
    });
    s.on('close', done);
    s.on('error', done);
    s.write(data);
    setTimeout(done, 3000);
  });
}

const get = (port: number, url: string, a = auth()) =>
  raw(
    port,
    `GET ${url} HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${a}\r\nConnection: close\r\n\r\n`
  );
const connect = (port: number, authority: string, a = auth(), after = '') =>
  raw(
    port,
    `CONNECT ${authority} HTTP/1.1\r\nHost: ${authority}\r\nProxy-Authorization: ${a}\r\n\r\n${after}`,
    /\r\n\r\n[\s\S]*\}|HTTP\/1\.1 [45]\d\d[\s\S]*\r\n\r\n/
  );
const status = (r: string) => Number(/^HTTP\/1\.1 (\d{3})/.exec(r)?.[1]);

describe('proxy username', () => {
  it.each<[string, object | null]>([
    ['auto', {}],
    ['', {}],
    ['groups-RESIDENTIAL+SHADER,session-abc_1,country-US', { session: 'abc_1', country: 'US' }],
    ['session-s.1~x', { session: 's.1~x' }],
    ['whatever,other-1', {}],
    ['session-a:b', null],
    ['session-' + 'a'.repeat(51), null],
    ['session-', null],
    ['country-USA', null],
    ['country-u1', null],
  ])('%s', (u, want) => expect(parseProxyUsername(u)).toEqual(want));

  it('reads Basic auth', () => {
    expect(parseBasicAuth(auth('a', 'b:c'))).toEqual({ user: 'a', pass: 'b:c' });
    expect(parseBasicAuth('Bearer x')).toBeNull();
    expect(parseBasicAuth(undefined)).toBeNull();
  });

  it('fills placeholders from the decoded URL part', () => {
    const u = new URL('http://user-{session}-c-{country}:pw@a.example');
    expect(fillPlaceholders(u.username, { session: 's1', country: 'DE' })).toBe('user-s1-c-DE');
    expect(fillPlaceholders(u.username, {})).toBe('user--c-');
  });
});

describe('upstream choice', () => {
  const ups = ['http://a.example', 'http://b.example', 'http://c.example'].map((s) => new URL(s));
  it('sticks a session to one upstream', () => {
    const p = new UpstreamPicker(ups);
    const first = p.pick('sess-1');
    for (let i = 0; i < 20; i++) expect(p.pick('sess-1')).toBe(first);
    // and the choice does not depend on the picker instance
    expect(new UpstreamPicker(ups).pick('sess-1')).toBe(first);
  });
  it('spreads sessions', () => {
    const p = new UpstreamPicker(ups);
    const seen = new Set(Array.from({ length: 50 }, (_, i) => p.pick(`s${i}`).hostname));
    expect(seen.size).toBe(3);
  });
  it('round-robins without a session', () => {
    const p = new UpstreamPicker(ups);
    expect([0, 1, 2, 3].map(() => p.pick(undefined).hostname)).toEqual([
      'a.example',
      'b.example',
      'c.example',
      'a.example',
    ]);
  });
});

describe('parseAuthority', () => {
  it.each<[string, object | null]>([
    ['a.example:443', { host: 'a.example', port: 443 }],
    ['A.Example.:443', { host: 'a.example', port: 443 }],
    ['[::1]:8080', { host: '::1', port: 8080 }],
    ['a.example', null],
    ['a.example:0', null],
    ['a.example:70000', null],
    ['u@a.example:443', null],
    ['a.example:443/x', null],
    ['[a.example]:443', null],
  ])('%s', (s, want) => expect(parseAuthority(s)).toEqual(want));
});

describe('ProxyGateway direct mode', () => {
  it('forwards plain HTTP to the checked address, without the proxy credentials', async () => {
    const tp = await target();
    const { gw, port } = await gateway();
    const r = await get(port, `http://site.example:${tp}/a?b=1`);
    expect(status(r)).toBe(200);
    const body = JSON.parse(r.slice(r.indexOf('\r\n\r\n') + 4)) as Record<string, unknown>;
    expect(body).toEqual({ url: '/a?b=1', host: `site.example:${tp}`, pa: null });
    expect(gw.stats.requests).toBe(1);
  });

  it('tunnels CONNECT', async () => {
    const tp = await target();
    const { gw, port } = await gateway();
    const r = await connect(
      port,
      `site.example:${tp}`,
      auth(),
      'GET /t HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\n\r\n'
    );
    expect(r).toMatch(/^HTTP\/1\.1 200 Connection Established/);
    expect(r).toContain('"url":"/t"');
    expect(gw.stats.tunnels).toBe(1);
  });

  it('answers the status host for plain HTTP, with or without a port, in any case', async () => {
    const { gw, port } = await gateway();
    for (const u of [
      'http://proxy-status.invalid/?format=json',
      'http://PROXY-STATUS.invalid:80/',
    ]) {
      const r = await get(port, u);
      expect(status(r)).toBe(200);
      expect(r.endsWith(STATUS_BODY)).toBe(true);
    }
    expect(gw.stats.status).toBe(2);
  });

  it('answers the status host inside a CONNECT tunnel', async () => {
    const { gw, port } = await gateway();
    const r = await connect(
      port,
      'proxy-status.invalid:443',
      auth(),
      'GET /?format=json HTTP/1.1\r\nHost: proxy-status.invalid\r\n\r\n'
    );
    expect(r).toMatch(/^HTTP\/1\.1 200 Connection Established/);
    expect(r).toContain(STATUS_BODY);
    expect(gw.stats.status).toBe(1);
  });

  it.each([
    ['a missing password', undefined],
    ['a wrong password', auth('auto', 'nope')],
    ['a password of the right length', auth('auto', 'q'.repeat(43))],
  ])('asks for auth on %s', async (_n, a) => {
    const { gw, port } = await gateway();
    const head = a ? `Proxy-Authorization: ${a}\r\n` : '';
    const r1 = await raw(
      port,
      `GET http://proxy-status.invalid/ HTTP/1.1\r\nHost: x\r\n${head}\r\n`,
      /\r\n\r\n/
    );
    expect(status(r1)).toBe(407);
    expect(r1).toMatch(/proxy-authenticate: Basic realm="proxy"/i);
    const r2 = await raw(port, `CONNECT site.example:443 HTTP/1.1\r\n${head}\r\n`, /\r\n\r\n/);
    expect(status(r2)).toBe(407);
    expect(gw.stats.authFailed).toBe(2);
  });

  it('accepts any username', async () => {
    const { port } = await gateway();
    expect(
      status(await get(port, 'http://proxy-status.invalid/', auth('groups-X,session-s1')))
    ).toBe(200);
  });

  it('refuses a malformed session', async () => {
    const tp = await target();
    const { port } = await gateway();
    expect(status(await get(port, `http://site.example:${tp}/`, auth('session-a b')))).toBe(400);
  });

  it.each([
    ['a private literal', '10.1.2.3'],
    ['loopback through the real rule', '127.0.0.2'],
    ['the metadata address', '169.254.169.254'],
    ['a name resolving to a private address', 'rebind.example'],
    ['a name with one bad address among good ones', 'mixed.example'],
    ['the control-plane host', 'cp.example'],
    ['the control-plane host with a trailing dot', 'CP.example.'],
    ['IPv6 loopback', '[::1]'],
    ['an IPv4-mapped private address', '[::ffff:192.168.0.1]'],
  ])('refuses %s, for plain HTTP and CONNECT', async (_n, host) => {
    const { gw, port } = await gateway();
    expect(status(await get(port, `http://${host}:80/`))).toBe(403);
    expect(status(await connect(port, `${host}:443`))).toBe(403);
    expect(gw.stats.refused).toBe(2);
  });

  it.each([
    [
      'IPv6',
      '[2606:4700::1]',
      ['[2606:4700:0:0::1]', '[2606:4700:0000::0001]', '[2606:4700::0:1]'],
    ],
    ['IPv4', '1.2.3.4', ['1.2.3.4']],
  ])(
    'an %s literal control plane is refused by its address, in any spelling or behind any name',
    async (_n, cp, spellings) => {
      const plain = cp.replace(/^\[|\]$/g, '');
      const { gw, port } = await gateway({
        controlPlaneHost: new URL(`https://${cp}/`).hostname,
        lookup: async (h) => (h === 'alias.example' ? [plain] : lookup(h)),
        isRefused: () => false,
      });
      for (const h of [...spellings, 'alias.example']) {
        expect(status(await get(port, `http://${h}:80/`))).toBe(403);
        expect(status(await connect(port, `${h}:443`))).toBe(403);
      }
      expect(gw.stats.refused).toBe(2 * (spellings.length + 1));
    }
  );

  it('refuses the control plane by name only: another name on its (CDN) address is allowed', async () => {
    const tp = await target();
    const { port } = await gateway({ controlPlaneHost: 'api.example' });
    expect(status(await get(port, `http://api.example:${tp}/`))).toBe(403);
    expect(status(await connect(port, `api.example:${tp}`))).toBe(403);
    // site.example resolves to the same address as api.example
    expect(status(await get(port, `http://site.example:${tp}/`))).toBe(200);
    expect(
      await connect(
        port,
        `site.example:${tp}`,
        auth(),
        'GET /t HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\n\r\n'
      )
    ).toMatch(/^HTTP\/1\.1 200 Connection Established/);
  });

  it('answers 502 when the destination cannot be resolved or reached', async () => {
    const { gw, port } = await gateway();
    expect(status(await get(port, 'http://nowhere.example/'))).toBe(502);
    const closed = net.createServer();
    await new Promise<void>((r) => closed.listen(0, '127.0.0.1', r));
    const dead = (closed.address() as net.AddressInfo).port;
    await new Promise<void>((r) => closed.close(() => r()));
    expect(status(await connect(port, `site.example:${dead}`))).toBe(502);
    expect(gw.stats.failed).toBe(2);
  });

  it('refuses requests that are not absolute http URLs', async () => {
    const { port } = await gateway();
    expect(status(await get(port, '/relative'))).toBe(400);
    expect(status(await get(port, 'https://site.example/'))).toBe(400);
    expect(status(await connect(port, 'site.example'))).toBe(400);
  });

  it('close() while start() is pending leaves no listener', async () => {
    const gw = new ProxyGateway({
      host: '127.0.0.1',
      password: PASS,
      mode: 'direct',
      lookup,
      isRefused,
    });
    const started = gw.start();
    const closed = gw.close();
    await started.catch(() => undefined);
    await closed;
    const port = gw.address?.port ?? 0;
    expect(port).toBeGreaterThan(0);
    const refused = await new Promise<boolean>((res) => {
      const c = net.connect(port, '127.0.0.1');
      c.on('connect', () => {
        c.destroy();
        res(false);
      });
      c.on('error', () => res(true));
    });
    expect(refused).toBe(true);
  });

  it('drops connections from addresses that are not allowed, and all of them until set', async () => {
    const gw = new ProxyGateway({
      host: '127.0.0.1',
      password: PASS,
      mode: 'direct',
      lookup,
      isRefused,
    });
    const { port } = await gw.start();
    closers.push(() => gw.close());
    expect(await get(port, 'http://proxy-status.invalid/')).toBe('');
    gw.setAllowedClients(['10.9.9.9']);
    expect(await get(port, 'http://proxy-status.invalid/')).toBe('');
    expect(gw.stats.clientsDropped).toBe(2);
    gw.setAllowedClients(['127.0.0.1']);
    expect(status(await get(port, 'http://proxy-status.invalid/'))).toBe(200);
  });

  it('serves a subnet but its exceptions until exact clients are set', async () => {
    const gw = new ProxyGateway({
      host: '127.0.0.1',
      password: PASS,
      mode: 'direct',
      lookup,
      isRefused,
    });
    const { port } = await gw.start();
    closers.push(() => gw.close());
    gw.allowSubnet('127.0.0.0/8', ['127.0.0.1']);
    expect(await get(port, 'http://proxy-status.invalid/')).toBe('');
    gw.allowSubnet('127.0.0.0/30', []);
    expect(status(await get(port, 'http://proxy-status.invalid/'))).toBe(200);
    gw.allowSubnet('10.0.0.0/8', []);
    expect(await get(port, 'http://proxy-status.invalid/')).toBe('');
    gw.allowSubnet('127.0.0.0/8', []);
    gw.setAllowedClients(['10.9.9.9']);
    expect(await get(port, 'http://proxy-status.invalid/')).toBe('');
    expect(() => gw.allowSubnet('fd00::/8', [])).toThrow();
    expect(() => gw.allowSubnet('10.0.0.0/4', [])).toThrow();
  });

  it('caps concurrent connections', async () => {
    const { port } = await gateway({ maxConnections: 1 });
    const held = net.connect(port, '127.0.0.1');
    await new Promise<void>((r) => held.once('connect', () => r()));
    await new Promise((r) => setTimeout(r, 50));
    expect(await get(port, 'http://proxy-status.invalid/')).toBe('');
    held.destroy();
  });

  it('closes open tunnels on close, logs counts only, and stops listening', async () => {
    const tp = await target();
    const logs: string[] = [];
    const { gw, port } = await gateway({ log: (m) => logs.push(m) });
    const s = net.connect(port, '127.0.0.1');
    s.write(
      `CONNECT site.example:${tp} HTTP/1.1\r\nProxy-Authorization: ${auth('session-secret1')}\r\n\r\n`
    );
    await new Promise<void>((r) => s.once('data', () => r()));
    const closed = new Promise<void>((r) => s.once('close', () => r()));
    await gw.close();
    await closed;
    expect(logs).toHaveLength(1);
    expect(logs[0]).toMatch(/^proxy gateway closed: requests=0 tunnels=1 /);
    expect(logs.join()).not.toMatch(/site|secret|127\.0\.0\.1|p{10}/);
    await expect(
      new Promise((resolve, reject) =>
        net.connect(port, '127.0.0.1').on('connect', resolve).on('error', reject)
      )
    ).rejects.toThrow();
    await gw.close();
  });
});

/** An HTTP CONNECT upstream that records the credentials it was given. */
async function httpUpstream(): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const s = http.createServer((_q, r) => r.end());
  s.on('connect', (req, sock: net.Socket, head) => {
    seen.push(
      Buffer.from(
        String(req.headers['proxy-authorization']).replace('Basic ', ''),
        'base64'
      ).toString()
    );
    const [h, p] = String(req.url).split(':');
    const up = net.connect(Number(p), h === 'site.example' ? '127.0.0.1' : String(h), () => {
      sock.write('HTTP/1.1 200 OK\r\n\r\n');
      up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => {
    s.closeAllConnections();
    return new Promise<void>((r) => s.close(() => r()));
  });
  return { port: (s.address() as net.AddressInfo).port, seen };
}

/** A SOCKS5 upstream with user/password auth. */
async function socksUpstream(): Promise<{ port: number; seen: string[] }> {
  const seen: string[] = [];
  const s = net.createServer((c) => {
    c.once('data', (greet) => {
      expect(greet[0]).toBe(5);
      c.write(Buffer.from([5, 2]));
      c.once('data', (a) => {
        const ul = a[1] ?? 0;
        const user = a.subarray(2, 2 + ul).toString();
        const pl = a[2 + ul] ?? 0;
        const pass = a.subarray(3 + ul, 3 + ul + pl).toString();
        seen.push(`${user}:${pass}`);
        c.write(Buffer.from([1, 0]));
        c.once('data', (req) => {
          expect(req[3]).toBe(3);
          const hl = req[4] ?? 0;
          seen.push(req.subarray(5, 5 + hl).toString());
          const port = req.readUInt16BE(5 + hl);
          const up = net.connect(port, '127.0.0.1', () => {
            c.write(Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 0]));
            up.pipe(c);
            c.pipe(up);
          });
          up.on('error', () => c.destroy());
        });
      });
    });
    c.on('error', () => c.destroy());
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => new Promise<void>((r) => s.close(() => r())));
  return { port: (s.address() as net.AddressInfo).port, seen };
}

describe('ProxyGateway upstream mode', () => {
  it('tunnels through an HTTP upstream with the session and country filled in', async () => {
    const tp = await target();
    const up = await httpUpstream();
    const { port } = await gateway({
      mode: 'upstream',
      upstreams: [new URL(`http://user-{session}-{country}:pw@up.example:${up.port}`)],
    });
    const r = await get(port, `http://site.example:${tp}/x`, auth('session-s9,country-DE'));
    expect(status(r)).toBe(200);
    expect(r).toContain('"url":"/x"');
    const c = await connect(
      port,
      `site.example:${tp}`,
      auth('auto'),
      'GET /y HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\n\r\n'
    );
    expect(c).toContain('"url":"/y"');
    expect(up.seen).toEqual(['user-s9-DE:pw', 'user--:pw']);
  });

  it('tunnels through a SOCKS5 upstream, sending the name', async () => {
    const tp = await target();
    const up = await socksUpstream();
    const { port } = await gateway({
      mode: 'upstream',
      upstreams: [new URL(`socks5://u-{session}:p%2Bw@up.example:${up.port}`)],
    });
    const r = await get(port, `http://site.example:${tp}/s`, auth('session-k'));
    expect(status(r)).toBe(200);
    expect(r).toContain('"url":"/s"');
    expect(up.seen).toEqual(['u-k:p+w', 'site.example']);
  });

  it('lets the upstream resolve a name it cannot resolve here, but refuses one that resolves privately', async () => {
    const up = await httpUpstream();
    const { port } = await gateway({
      mode: 'upstream',
      upstreams: [new URL(`http://up.example:${up.port}`)],
    });
    expect(status(await connect(port, 'rebind.example:443'))).toBe(403);
    expect(status(await connect(port, '10.0.0.1:443'))).toBe(403);
    // unknown here: handed to the upstream, which cannot reach it either
    expect(status(await connect(port, 'only-upstream.example:443'))).toBe(502);
  });

  it('answers 502 when the upstream address is refused or the upstream fails', async () => {
    const { gw, port } = await gateway({
      mode: 'upstream',
      upstreams: [new URL('http://private-up.example:3128')],
    });
    expect(status(await get(port, 'http://site.example/'))).toBe(502);
    const dead = await gateway({
      mode: 'upstream',
      upstreams: [new URL('http://up.example:1')],
    });
    expect(status(await connect(dead.port, 'site.example:443'))).toBe(502);
    expect(gw.stats.failed).toBe(1);
  });

  it('still answers the status host locally', async () => {
    const { port } = await gateway({
      mode: 'upstream',
      upstreams: [new URL('http://private-up.example:3128')],
    });
    expect(status(await get(port, 'http://proxy-status.invalid/'))).toBe(200);
  });
});

/**
 * A fake Apify Proxy: an HTTP proxy that records the Basic credentials of every request (forward-proxy requests in
 * `forwards`, its own status page in `plain`, CONNECTs in `connects`) and answers its status page.
 * `drip` sends the status headers and then one byte every 100 ms; `huge` sends 100 KiB of status body.
 */
async function fakeApify(
  o: { statusBody?: string; statusCode?: number; drip?: boolean; huge?: boolean } = {}
): Promise<{
  port: number;
  connects: string[];
  plain: { auth: string; url: string }[];
  forwards: { auth: string; url: string }[];
  live: () => number;
  accepted: () => number;
}> {
  const connects: string[] = [];
  const plain: { auth: string; url: string }[] = [];
  const forwards: { auth: string; url: string }[] = [];
  const open = new Set<net.Socket>();
  let accepted = 0;
  const dec = (h: unknown) => Buffer.from(String(h).replace('Basic ', ''), 'base64').toString();
  const s = http.createServer((req, res) => {
    const entry = { auth: dec(req.headers['proxy-authorization']), url: String(req.url) };
    if (!entry.url.startsWith('http://proxy.apify.com/')) {
      forwards.push(entry);
      const u = new URL(entry.url);
      const out = http.request(
        {
          host: u.hostname === 'site.example' ? '127.0.0.1' : u.hostname,
          port: u.port,
          path: u.pathname + u.search,
          method: req.method,
          headers: { host: u.host },
        },
        (r) => {
          res.writeHead(r.statusCode ?? 502, r.headers);
          r.pipe(res);
        }
      );
      out.on('error', () => res.destroy());
      req.pipe(out);
      return;
    }
    plain.push(entry);
    if (o.huge) {
      const big = `{"connected":true,"connectionError":"${'x'.repeat(100 * 1024)}"}`;
      res.writeHead(200, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(big),
      });
      return void res.end(big);
    }
    if (o.drip) {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': 1_000_000 });
      const t = setInterval(() => res.write(' '), 100);
      res.on('close', () => clearInterval(t));
      return;
    }
    const body =
      o.statusBody ?? '{"connected":true,"connectionError":null,"isManInTheMiddle":false}';
    res.writeHead(o.statusCode ?? 200, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(body),
    });
    res.end(body);
  });
  s.on('connection', (c: net.Socket) => {
    accepted++;
    open.add(c);
    c.on('close', () => open.delete(c));
  });
  s.on('connect', (req, sock: net.Socket, head) => {
    connects.push(`${dec(req.headers['proxy-authorization'])} ${String(req.url).split(':')[0]}`);
    const [h, p] = String(req.url).split(':');
    const up = net.connect(Number(p), h === 'site.example' ? '127.0.0.1' : String(h), () => {
      sock.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      up.write(head);
      up.pipe(sock);
      sock.pipe(up);
    });
    up.on('error', () => sock.destroy());
    sock.on('error', () => up.destroy());
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => {
    s.closeAllConnections();
    return new Promise<void>((r) => s.close(() => r()));
  });
  return {
    port: (s.address() as net.AddressInfo).port,
    connects,
    plain,
    forwards,
    live: () => open.size,
    accepted: () => accepted,
  };
}

const APIFY_PASS = 'fake-pw';
const apifyGateway = (port: number, o: Partial<GatewayOptions> = {}) =>
  gateway({
    mode: 'apify',
    apify: { password: APIFY_PASS, hostname: 'up.example', port },
    ...o,
  });

describe('ProxyGateway apify mode', () => {
  it('forwards plain HTTP through the upstream with the actor username and the customer password', async () => {
    const tp = await target();
    const up = await fakeApify();
    const { port } = await apifyGateway(up.port);
    const r = await get(
      port,
      `http://site.example:${tp}/x`,
      auth('groups-RESIDENTIAL+SHADER,session-abc_1,country-DE')
    );
    expect(status(r)).toBe(200);
    expect(r).toContain('"url":"/x"');
    // the gateway's own password never reaches the upstream, nor the destination
    expect(r).not.toContain(PASS);
    // plain HTTP is an ordinary forward-proxy request to the upstream (absolute URI), not a tunnel
    expect(up.connects).toEqual([]);
    expect(up.forwards).toEqual([
      {
        auth: `groups-RESIDENTIAL+SHADER,session-abc_1,country-DE:${APIFY_PASS}`,
        url: `http://site.example:${tp}/x`,
      },
    ]);
  });

  it('tunnels CONNECT through the upstream', async () => {
    const tp = await target();
    const up = await fakeApify();
    const { port } = await apifyGateway(up.port);
    const c = await connect(
      port,
      `site.example:${tp}`,
      auth('auto'),
      'GET /y HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\n\r\n'
    );
    expect(c).toContain('"url":"/y"');
    expect(up.connects).toEqual([`auto:${APIFY_PASS} site.example`]);
  });

  it('sends a password with / # ? % intact, over HTTP and CONNECT', async () => {
    const tp = await target();
    const up = await fakeApify();
    const odd = 'p/w#x?y%41z!~';
    const { port } = await apifyGateway(up.port, {
      apify: { password: odd, hostname: 'up.example', port: up.port },
    });
    const user = 'groups-A+B,session-s1,country-DE';
    expect(status(await get(port, `http://site.example:${tp}/`, auth(user)))).toBe(200);
    const c = await connect(
      port,
      `site.example:${tp}`,
      auth(user),
      'GET /y HTTP/1.1\r\nHost: site.example\r\nConnection: close\r\n\r\n'
    );
    expect(c).toContain('"url":"/y"');
    expect(up.forwards.map((f) => f.auth)).toEqual([`${user}:${odd}`]);
    expect(up.connects).toEqual([`${user}:${odd} site.example`]);
  });

  it.each([
    'auto',
    'groups-A',
    'groups-RESIDENTIAL+GOOGLE_SERP',
    'session-abc123',
    'country-US',
    'country-us',
    'groups-A+B,session-s.1~x,country-DE',
    'session-x,country-DE',
    'country-DE,session-x',
    `session-${'a'.repeat(50)}`,
  ])('passes the username %s through', async (user) => {
    const tp = await target();
    const up = await fakeApify();
    const { port } = await apifyGateway(up.port);
    const r = await get(port, `http://site.example:${tp}/`, auth(user));
    expect(status(r)).toBe(200);
    expect(up.forwards.map((f) => f.auth)).toEqual([`${user}:${APIFY_PASS}`]);
  });

  it.each([
    '',
    'bogus',
    'auto,session-a',
    'session-',
    'session-a b',
    'session-a:b',
    'session-a@b',
    `session-${'a'.repeat(51)}`,
    'session-a,session-b',
    'country-DEU',
    'country-1',
    'groups-',
    'groups-A++B',
    'groups-A+B C',
    'groups-A,groups-B',
    'groups-{x}',
    'session-a\r\nX: y',
    'proxy-x',
    `groups-${'A'.repeat(300)}`,
  ])('answers 407 for the username %j, before anything is forwarded', async (user) => {
    const tp = await target();
    const up = await fakeApify();
    const { gw, port } = await apifyGateway(up.port);
    expect(status(await get(port, `http://site.example:${tp}/`, auth(user)))).toBe(407);
    expect(status(await connect(port, `site.example:${tp}`, auth(user)))).toBe(407);
    expect(status(await get(port, 'http://proxy-status.invalid/', auth(user)))).toBe(407);
    expect(up.connects).toEqual([]);
    expect(up.plain).toEqual([]);
    expect(gw.stats.requests).toBe(0);
  });

  it('answers 407 for a wrong gateway password, and never tries the customer password as one', async () => {
    const tp = await target();
    const up = await fakeApify();
    const { port } = await apifyGateway(up.port);
    expect(status(await get(port, `http://site.example:${tp}/`, auth('auto', APIFY_PASS)))).toBe(
      407
    );
    expect(up.connects).toEqual([]);
  });

  it("answers the status host by fetching Apify's page through the upstream and returning it as-is", async () => {
    const body =
      '{"connected":false,"connectionError":"Invalid proxy password","isManInTheMiddle":false}';
    const up = await fakeApify({ statusBody: body });
    const { port, gw } = await apifyGateway(up.port);
    const r = await get(
      port,
      'http://proxy-status.invalid/',
      auth('groups-RESIDENTIAL,country-FR')
    );
    expect(status(r)).toBe(200);
    expect(r.split('\r\n\r\n')[1]).toBe(body);
    expect(r.toLowerCase()).toContain('content-type: application/json');
    expect(up.plain).toEqual([
      {
        auth: `groups-RESIDENTIAL,country-FR:${APIFY_PASS}`,
        url: 'http://proxy.apify.com/?format=json',
      },
    ]);
    expect(up.connects).toEqual([]);
    expect(gw.stats.status).toBe(1);
    expect(r).not.toContain(STATUS_BODY);
  });

  it("shows Apify's own error text for a wrong password or group, as a failed status", async () => {
    const up = await fakeApify({
      statusCode: 407,
      statusBody:
        '{"connected":false,"connectionError":"Invalid password provided: User not found."}',
    });
    const { port } = await apifyGateway(up.port);
    const r = await get(port, 'http://proxy-status.invalid/');
    expect(status(r)).toBe(200);
    expect(JSON.parse(r.slice(r.indexOf('{')))).toEqual({
      connected: false,
      connectionError: 'Invalid password provided: User not found.',
      isManInTheMiddle: false,
    });
  });

  it('returns only connected, connectionError and isManInTheMiddle from the status answer', async () => {
    const up = await fakeApify({
      statusBody: JSON.stringify({
        connected: true,
        connectionError: null,
        isManInTheMiddle: false,
        userId: 'u123',
        username: 'auto',
        passwordValid: true,
        rejectUrl: 'https://x.example/reject',
        clientIp: '203.0.113.9',
      }),
    });
    const { port } = await apifyGateway(up.port);
    const r = await get(port, 'http://proxy-status.invalid/');
    const body = r.slice(r.indexOf('{'));
    expect(JSON.parse(body)).toEqual({
      connected: true,
      connectionError: null,
      isManInTheMiddle: false,
    });
    for (const leak of ['u123', 'userId', 'username', 'passwordValid', 'rejectUrl', '203.0.113'])
      expect(r).not.toContain(leak);
  });

  it.each(['not json', '[1]', '{"x":1}'])(
    'answers the failure shape for the status answer %s',
    async (b) => {
      const up = await fakeApify({ statusBody: b });
      const { port } = await apifyGateway(up.port);
      expect(await get(port, 'http://proxy-status.invalid/')).toContain('not reachable');
    }
  );

  describe("Apify's real status host", () => {
    const LEAKY = JSON.stringify({
      connected: true,
      connectionError: null,
      isManInTheMiddle: false,
      userId: 'u123',
      username: 'auto',
    });
    // as in production: proxy.apify.com resolves (here to an address of its own, apart from the sites)
    const real = (upPort: number) =>
      apifyGateway(upPort, {
        isRefused: (ip: string) => ip !== '127.0.0.2' && isRefused(ip),
        lookup: async (h: string) =>
          h === 'proxy.apify.com' || h === 'alias.example' ? ['127.0.0.2'] : lookup(h),
      });

    it('a plain request to it gets the filtered status, never the upstream answer as-is', async () => {
      const up = await fakeApify({ statusBody: LEAKY });
      const { port } = await real(up.port);
      const r = await get(port, 'http://proxy.apify.com/?format=json', auth('auto'));
      expect(status(r)).toBe(200);
      expect(JSON.parse(r.slice(r.indexOf('{')))).toEqual({
        connected: true,
        connectionError: null,
        isManInTheMiddle: false,
      });
      expect(r).not.toContain('u123');
      expect(up.forwards).toEqual([]);
    });

    it.each([
      ['by name', 'proxy.apify.com:80'],
      ['by name, another port', 'proxy.apify.com:8000'],
      ['by another name for its address', 'alias.example:80'],
      ['by its address', '127.0.0.2:80'],
    ])(
      'a CONNECT to it is refused (%s), never tunnelled with the customer password',
      async (_n, t) => {
        const up = await fakeApify({ statusBody: LEAKY });
        const { port } = await real(up.port);
        expect(status(await connect(port, t, auth('auto')))).toBe(403);
        expect(up.connects).toEqual([]);
      }
    );

    it('a CONNECT to its IPv6 address written another way is refused', async () => {
      const up = await fakeApify({ statusBody: LEAKY });
      const { port } = await apifyGateway(up.port, {
        isRefused: (ip: string) => !ip.startsWith('2001:') && isRefused(ip),
        lookup: async (h: string) => (h === 'proxy.apify.com' ? ['2001:db8::7'] : lookup(h)),
      });
      expect(status(await connect(port, '[2001:0db8:0:0::0007]:80', auth('auto')))).toBe(403);
      expect(up.connects).toEqual([]);
    });

    it('a plain request to another name for its address is refused', async () => {
      const up = await fakeApify({ statusBody: LEAKY });
      const { port } = await real(up.port);
      expect(status(await get(port, 'http://alias.example/?format=json', auth('auto')))).toBe(403);
      expect(up.forwards).toEqual([]);
      expect(up.plain).toEqual([]);
    });
  });

  it("answers the status host inside a CONNECT tunnel, with the CONNECT's username", async () => {
    const up = await fakeApify();
    const { port } = await apifyGateway(up.port);
    const c = await connect(
      port,
      'proxy-status.invalid:80',
      auth('session-zz'),
      'GET /?format=json HTTP/1.1\r\nHost: proxy-status.invalid\r\nConnection: close\r\n\r\n'
    );
    expect(c).toContain('200 Connection Established');
    expect(c).toContain('"connected":true');
    expect(up.plain.map((p) => p.auth)).toEqual([`session-zz:${APIFY_PASS}`]);
  });

  it('answers the failure shape when the upstream is down', async () => {
    const { port, gw } = await apifyGateway(1);
    const r = await get(port, 'http://proxy-status.invalid/');
    expect(status(r)).toBe(200);
    expect(JSON.parse(r.split('\r\n\r\n')[1] ?? '')).toEqual({
      connected: false,
      connectionError: 'Apify Proxy is not reachable from the runner',
    });
    expect(gw.stats.failed).toBe(1);
  });

  it('answers the failure shape when the upstream returns something that is not a page, or hangs', async () => {
    const bad = await apifyGateway((await fakeApify({ statusCode: 100 })).port);
    expect(await get(bad.port, 'http://proxy-status.invalid/')).toContain('not reachable');
    const hang = http.createServer(() => undefined);
    await new Promise<void>((r) => hang.listen(0, '127.0.0.1', r));
    closers.push(() => {
      hang.closeAllConnections();
      return new Promise<void>((r) => hang.close(() => r()));
    });
    const h = await apifyGateway((hang.address() as net.AddressInfo).port, {
      connectTimeoutMs: 300,
    });
    expect(await get(h.port, 'http://proxy-status.invalid/')).toContain('not reachable');
  });

  it('still refuses destinations before forwarding anything', async () => {
    const tp = await target();
    const up = await fakeApify();
    const { gw, port } = await apifyGateway(up.port);
    for (const t of [
      'rebind.example',
      '10.0.0.1',
      '169.254.169.254',
      'mixed.example',
      'cp.example',
    ]) {
      expect(status(await get(port, `http://${t}:80/`))).toBe(403);
      expect(status(await connect(port, `${t}:443`))).toBe(403);
    }
    expect(up.connects).toEqual([]);
    expect(gw.stats.refused).toBe(10);
    // a public destination still goes
    expect(status(await get(port, `http://site.example:${tp}/`))).toBe(200);
  });

  it('answers 502 when the upstream is down, and 403 first for a refused destination even then', async () => {
    const { port } = await apifyGateway(1);
    expect(status(await get(port, 'http://site.example:80/'))).toBe(502);
    expect(status(await connect(port, 'site.example:443'))).toBe(502);
    expect(status(await connect(port, 'rebind.example:443'))).toBe(403);
  });

  it('refuses an upstream that resolves to a private address, unless the local-upstream test switch is on', async () => {
    const up = await fakeApify();
    const closed = await apifyGateway(up.port, {
      apify: { password: APIFY_PASS, hostname: 'private-up.example', port: up.port },
    });
    expect(status(await get(closed.port, 'http://site.example:80/'))).toBe(502);
    expect(await get(closed.port, 'http://proxy-status.invalid/')).toContain('not reachable');
    expect(up.connects).toEqual([]);
    expect(up.plain).toEqual([]);
    const tp = await target();
    const open = await apifyGateway(up.port, {
      apify: {
        password: APIFY_PASS,
        hostname: 'up.example',
        port: up.port,
        allowLocalUpstream: true,
      },
      isRefused: () => true,
      lookup: async (h) => (h === 'up.example' ? ['127.0.0.1'] : ['127.0.0.1']),
    });
    // the destination is refused by the (all-refusing) test rule, the upstream address is not checked
    expect(status(await get(open.port, `http://site.example:${tp}/`))).toBe(403);
    expect(await get(open.port, 'http://proxy-status.invalid/')).toContain('"connected":true');
  });

  describe('the upstream and the status fetch', () => {
    const REFUSE_LOOPBACK = {
      isRefused: (ip: string) => ip === '127.0.0.1',
      lookup: async (h: string) => (h === 'dest.example' ? ['93.184.216.34'] : ['127.0.0.1']),
    };
    const refusedUpstream = (upPort: number, allowLocalUpstream = false) =>
      apifyGateway(upPort, {
        ...REFUSE_LOOPBACK,
        apify: { password: APIFY_PASS, hostname: 'up.example', port: upPort, allowLocalUpstream },
      });

    it('never connects to an upstream that resolves to a refused address (forward, CONNECT and status)', async () => {
      const up = await fakeApify();
      const { port } = await refusedUpstream(up.port);
      expect(status(await get(port, 'http://dest.example/', auth('auto')))).toBe(502);
      expect(status(await connect(port, 'dest.example:443', auth('auto')))).toBe(502);
      expect(await get(port, 'http://proxy-status.invalid/')).toContain('not reachable');
      expect(up.accepted()).toBe(0);
    });

    it('does connect when the same upstream address is allowed (control for the test above)', async () => {
      const up = await fakeApify();
      const { port } = await refusedUpstream(up.port, true);
      await get(port, 'http://dest.example/', auth('auto'));
      expect(await get(port, 'http://proxy-status.invalid/')).toContain('"connected":true');
      expect(up.accepted()).toBeGreaterThan(0);
    });

    it('refuses a status answer over 64 KiB', async () => {
      const up = await fakeApify({ huge: true });
      const { port } = await apifyGateway(up.port);
      expect(await get(port, 'http://proxy-status.invalid/')).toContain('not reachable');
    });

    it('gives up on a status answer that drips in, within the overall time limit', async () => {
      const up = await fakeApify({ drip: true });
      const { port } = await apifyGateway(up.port, { connectTimeoutMs: 400 });
      const t0 = Date.now();
      expect(await get(port, 'http://proxy-status.invalid/')).toContain('not reachable');
      expect(Date.now() - t0).toBeLessThan(3000);
    });

    it('counts a status fetch as an outbound connection and cuts it when the gateway closes', async () => {
      const up = await fakeApify({ drip: true });
      const { gw, port } = await apifyGateway(up.port, { connectTimeoutMs: 10_000 });
      const pending = get(port, 'http://proxy-status.invalid/');
      const outbound = () => (gw as unknown as { outbound: number }).outbound;
      for (let i = 0; i < 50 && up.live() === 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(up.live()).toBe(1);
      expect(outbound()).toBe(1);
      await gw.close();
      for (let i = 0; i < 50 && up.live() > 0; i++) await new Promise((r) => setTimeout(r, 20));
      expect(up.live()).toBe(0);
      expect(outbound()).toBe(0);
      await pending;
    });

    it('answers the failure shape when the status fetch is over the outbound cap', async () => {
      const up = await fakeApify();
      const { gw, port } = await apifyGateway(up.port, { maxConnections: 4 });
      (gw as unknown as { outbound: number }).outbound = 4;
      expect(await get(port, 'http://proxy-status.invalid/')).toContain('not reachable');
      expect(up.accepted()).toBe(0);
    });
  });

  it('is built only with a password and an upstream', () => {
    expect(() => new ProxyGateway({ host: '127.0.0.1', password: PASS, mode: 'apify' })).toThrow();
  });

  it('never logs the passwords, usernames or hosts', async () => {
    const tp = await target();
    const up = await fakeApify();
    const logs: string[] = [];
    const { gw, port } = await apifyGateway(up.port, { log: (m) => logs.push(m) });
    await get(port, `http://site.example:${tp}/`, auth('session-topsecret9,groups-GRP'));
    await connect(port, `site.example:${tp}`, auth('session-topsecret9'));
    await get(port, 'http://proxy-status.invalid/', auth('session-topsecret9'));
    await get(port, 'http://site.example:80/', auth('session-badbad', 'wrong'));
    await get(port, 'http://rebind.example:80/', auth('session-topsecret9'));
    await gw.close();
    expect(logs).toHaveLength(1);
    const all = logs.join('\n');
    for (const secret of [
      APIFY_PASS,
      PASS,
      'topsecret9',
      'GRP',
      'badbad',
      'site.example',
      'up.example',
      'rebind',
      '127.0.0.1',
      String(up.port),
    ])
      expect(all).not.toContain(secret);
    expect(all).toMatch(/^proxy gateway closed: requests=\d+ tunnels=\d+ status=1 /);
  });

  it('leaves direct and upstream usernames as they were (any username, 400 for a bad session)', async () => {
    const tp = await target();
    const d = await gateway();
    expect(status(await get(d.port, `http://site.example:${tp}/`, auth('whatever')))).toBe(200);
    expect(status(await get(d.port, `http://site.example:${tp}/`, auth('session-a b')))).toBe(400);
  });
});

// ── review fix round 1: the probes, as tests ──

/** A raw destination on 127.0.0.1 that runs `onData` with the first bytes of each connection. */
async function rawTarget(
  onData: (s: net.Socket) => void
): Promise<{ port: number; open: () => number }> {
  let open = 0;
  const s = net.createServer((c) => {
    open++;
    c.on('close', () => open--);
    c.on('error', () => c.destroy());
    c.once('data', () => onData(c));
  });
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
  closers.push(() => {
    return new Promise<void>((r) => s.close(() => r()));
  });
  return { port: (s.address() as net.AddressInfo).port, open: () => open };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const untilTrue = async (f: () => boolean, ms = 3000) => {
  const end = Date.now() + ms;
  while (!f()) {
    if (Date.now() > end) return false;
    await sleep(10);
  }
  return true;
};

describe('ProxyGateway: the review probes', () => {
  it.each(['099', '000', '101', '100'])(
    'C1: a destination status line of %s gets 502 and the gateway stays up',
    async (code) => {
      const d = await rawTarget((c) => c.end(`HTTP/1.1 ${code} X\r\nContent-Length: 0\r\n\r\n`));
      const { port } = await gateway();
      expect(status(await get(port, `http://site.example:${d.port}/`))).toBe(502);
      expect(status(await get(port, 'http://proxy-status.invalid/'))).toBe(200);
    }
  );

  it('C1: has an error listener on its servers', async () => {
    const { gw } = await gateway();
    const servers = gw as unknown as { server: http.Server; statusServer: http.Server };
    expect(servers.server.listenerCount('error')).toBeGreaterThan(0);
    expect(servers.statusServer.listenerCount('error')).toBeGreaterThan(0);
  });

  it('M9: refuses an Upgrade over plain HTTP with 501', async () => {
    const tp = await target();
    const { port } = await gateway();
    const r = await raw(
      port,
      `GET http://site.example:${tp}/ HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${auth()}\r\n` +
        'Connection: Upgrade\r\nUpgrade: websocket\r\n\r\n',
      /\r\n\r\n/
    );
    expect(status(r)).toBe(501);
  });

  it('I1: destination sockets close with their client, and count against the cap (40 aborts, cap 4)', async () => {
    const d = await rawTarget((c) => {
      c.write('HTTP/1.1 200 OK\r\nContent-Type: text/plain\r\nTransfer-Encoding: chunked\r\n\r\n');
      c.write('400\r\n' + 'x'.repeat(1024) + '\r\n');
      const t = setInterval(() => c.write('1\r\ny\r\n'), 200);
      c.on('close', () => clearInterval(t));
    });
    const { gw, port } = await gateway({ maxConnections: 4 });
    for (let i = 0; i < 40; i++) {
      await new Promise<void>((resolve) => {
        const req = http.request({
          host: '127.0.0.1',
          port,
          path: `http://site.example:${d.port}/`,
          headers: { 'proxy-authorization': auth() },
          agent: false,
        });
        req.on('response', (res) =>
          res.once('data', () => {
            req.destroy();
            resolve();
          })
        );
        req.on('error', () => resolve());
        req.end();
      });
    }
    expect(await untilTrue(() => d.open() === 0)).toBe(true);
    expect((gw as unknown as { outbound: number }).outbound).toBe(0);
    expect((gw as unknown as { sockets: Set<unknown> }).sockets.size).toBe(0);
  });

  it('I1: a destination that stays silent is closed at the idle timeout', async () => {
    const d = await rawTarget(() => {});
    const { port } = await gateway({ idleTimeoutMs: 300 });
    const t0 = Date.now();
    await get(port, `http://site.example:${d.port}/`);
    expect(Date.now() - t0).toBeLessThan(2000);
    expect(await untilTrue(() => d.open() === 0)).toBe(true);
  });

  it('I1: the idle timeout holds for a second request on a kept-alive connection', async () => {
    const d = await rawTarget(() => {});
    const { port } = await gateway({ idleTimeoutMs: 300 });
    const s = net.connect(port, '127.0.0.1');
    let n = 0;
    const closed = new Promise<boolean>((resolve) => {
      s.on('close', () => resolve(true));
      setTimeout(() => resolve(false), 2500);
    });
    s.on('data', () => {
      if (n++ === 0)
        s.write(
          `GET http://site.example:${d.port}/ HTTP/1.1\r\nHost: d\r\nProxy-Authorization: ${auth()}\r\n\r\n`
        );
    });
    s.on('error', () => {});
    s.write(
      `GET http://proxy-status.invalid/ HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${auth()}\r\n\r\n`
    );
    expect(await closed).toBe(true);
    s.destroy();
  });

  it('I1: refuses a new destination socket over the cap with 503', async () => {
    const { gw, port } = await gateway({ maxConnections: 4 });
    (gw as unknown as { outbound: number }).outbound = 4;
    expect(status(await get(port, 'http://site.example:1/'))).toBe(503);
    expect(status(await connect(port, 'site.example:1'))).toBe(503);
    (gw as unknown as { outbound: number }).outbound = 0;
  });

  it('M1: a destination that closes mid-body closes the client too', async () => {
    const d = await rawTarget((c) => {
      c.write('HTTP/1.1 200 X\r\nContent-Length: 1000\r\n\r\nabc');
      setTimeout(() => c.destroy(), 50);
    });
    const { port } = await gateway();
    const t0 = Date.now();
    const r = await get(port, `http://site.example:${d.port}/`);
    expect(status(r)).toBe(200);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it("I2: refuses the host's own addresses", async () => {
    const tp = await target();
    const { port } = await gateway({ localAddresses: () => ['127.0.0.1'] });
    expect(status(await get(port, `http://site.example:${tp}/`))).toBe(403);
    expect(status(await connect(port, `127.0.0.1:${tp}`))).toBe(403);
  });

  it('I2: an own IPv6 address is refused however it is written', async () => {
    const { port } = await gateway({
      localAddresses: () => ['2001:db8::1'],
      isRefused: () => false,
    });
    expect(status(await connect(port, '[2001:DB8:0:0:0:0:0:1]:80'))).toBe(403);
    expect(status(await connect(port, '[2001:db8:0::1]:80'))).toBe(403);
  });

  it('M3: a hanging first address leaves the next one its share of the deadline', async () => {
    const given: number[] = [];
    const t0 = Date.now();
    const r = await firstOf(
      ['hang', 'ok'],
      (x, ms) => {
        given.push(ms);
        if (x === 'ok') return Promise.resolve(x);
        return new Promise<string>((_, rej) => setTimeout(() => rej(new Error('timeout')), ms));
      },
      t0 + 400
    );
    expect(r).toBe('ok');
    expect(given[0]).toBeLessThanOrEqual(200);
    expect(given[1]).toBeGreaterThanOrEqual(150);
  });

  it('M2: a lookup that does not answer gets 502 after the DNS timeout', async () => {
    const { port } = await gateway({
      lookup: () => new Promise<string[]>(() => {}),
      dnsTimeoutMs: 100,
    });
    const t0 = Date.now();
    expect(status(await get(port, 'http://slow.example/'))).toBe(502);
    expect(Date.now() - t0).toBeLessThan(2000);
  });

  it('M3: tries every checked address in order', async () => {
    const tp = await target();
    const { port } = await gateway({
      lookup: async () => ['::1', '127.0.0.1'],
      isRefused: (ip) => ip !== '127.0.0.1' && ip !== '::1',
    });
    expect(status(await get(port, `http://dual.example:${tp}/`))).toBe(200);
  });

  it('a chunked body on a GET, DELETE or OPTIONS reaches the destination framed', async () => {
    const got: string[] = [];
    const s = http.createServer((req, res) => {
      let b = '';
      req.on('data', (d: Buffer) => (b += d.toString()));
      req.on('end', () => {
        got.push(`${req.method} ${b}`);
        res.writeHead(200, { 'content-length': 0 });
        res.end();
      });
    });
    await new Promise<void>((r) => s.listen(0, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => s.close(() => r())));
    const tp = (s.address() as net.AddressInfo).port;
    const { port } = await gateway();
    for (const m of ['GET', 'DELETE', 'OPTIONS']) {
      const r = await raw(
        port,
        `${m} http://site.example:${tp}/ HTTP/1.1\r\nHost: x\r\nProxy-Authorization: ${auth()}\r\n` +
          'Transfer-Encoding: chunked\r\nConnection: close\r\n\r\n7\r\n{"a":1}\r\n0\r\n\r\n'
      );
      expect(status(r)).toBe(200);
    }
    expect(got).toEqual(['GET {"a":1}', 'DELETE {"a":1}', 'OPTIONS {"a":1}']);
  });

  it('the default lookup asks DNS for A and AAAA (no getaddrinfo), IPv4 first', async () => {
    const r = (a: string[] | null, aaaa: string[] | null) =>
      resolverLookup({
        resolve4: () => (a ? Promise.resolve(a) : Promise.reject(new Error('ENODATA'))),
        resolve6: () => (aaaa ? Promise.resolve(aaaa) : Promise.reject(new Error('ENODATA'))),
      })('x.example');
    expect(await r(['1.1.1.1'], ['2606:4700::1111'])).toEqual(['1.1.1.1', '2606:4700::1111']);
    expect(await r(null, ['2606:4700::1111'])).toEqual(['2606:4700::1111']);
    expect(await r(['1.1.1.1'], null)).toEqual(['1.1.1.1']);
    await expect(r(null, null)).rejects.toThrow();
  });

  it('M4: a session holds only what the SDK allows', () => {
    expect(parseProxyUsername('session-a-country-ru')).toBeNull();
    expect(parseProxyUsername('session-a.b~c_d')).toEqual({ session: 'a.b~c_d' });
  });
});

describe('parseApifyUsername', () => {
  it.each([
    'auto',
    'groups-RESIDENTIAL',
    'groups-A+B',
    'session-abc_1.2~3',
    'country-DE',
    'groups-RESIDENTIAL,session-s1,country-us',
    'country-DE,groups-A',
  ])('accepts %s as it is', (u) => expect(parseApifyUsername(u)).toBe(u));
  it.each([
    '',
    'auto,session-1',
    'groups-',
    'groups-A++B',
    'groups-A B',
    'session-',
    `session-${'a'.repeat(51)}`,
    'country-DEU',
    'country-1',
    'session-a,session-b',
    'foo-bar',
    'session',
    'groups-A,,country-DE',
    'a'.repeat(201),
    'groups-A\r\nX: y',
  ])('refuses %j', (u) => expect(parseApifyUsername(u)).toBeNull());
});
