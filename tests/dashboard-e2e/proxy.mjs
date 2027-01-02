/**
 * Path-stripping reverse proxy, the way DigitalOcean App Platform serves the
 * dashboard (deploy/digitalocean/app.yaml): requests under the prefix go to
 * the dashboard with the prefix removed, everything else goes to the API.
 * The dashboard build for this setup has NEXT_PUBLIC_ROUTE_PREFIX and
 * NEXT_PUBLIC_ASSET_PREFIX set to the prefix, and NEXT_PUBLIC_API_URL set to
 * the proxy's own origin.
 *
 * WebSocket upgrades are forwarded too (run logs stream over one).
 */
import http from 'node:http';
import net from 'node:net';

/**
 * Where a request path goes: `{ target: 'dashboard' | 'api', path }`, with the
 * prefix removed for the dashboard. `/dashboardx` is not under `/dashboard`.
 *
 * @param {string} prefix e.g. `/dashboard` (no trailing slash)
 * @param {string} url request path with query string
 */
export function route(prefix, url) {
  if (url === prefix || url.startsWith(`${prefix}/`) || url.startsWith(`${prefix}?`)) {
    const rest = url.slice(prefix.length);
    return { target: 'dashboard', path: rest.startsWith('/') ? rest : `/${rest}` };
  }
  return { target: 'api', path: url };
}

/**
 * @param {{ port: number, prefix: string, dashboard: string, api: string }} opts
 *   `dashboard` and `api` are origins (`http://127.0.0.1:3243`).
 * @returns {Promise<{ close: () => Promise<void> }>}
 */
export async function startProxy({ port, prefix, dashboard, api }) {
  const origins = { dashboard: new URL(dashboard), api: new URL(api) };

  const server = http.createServer((req, res) => {
    const { target, path } = route(prefix, req.url ?? '/');
    const to = origins[target];
    const upstream = http.request(
      {
        host: to.hostname,
        port: to.port,
        method: req.method,
        path,
        // Host stays the public one, as behind a real proxy.
        headers: req.headers,
      },
      (up) => {
        res.writeHead(up.statusCode ?? 502, up.headers);
        up.pipe(res);
      }
    );
    upstream.on('error', (err) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain' });
      res.end(`proxy error: ${err.message}`);
    });
    req.pipe(upstream);
  });

  server.on('upgrade', (req, socket, head) => {
    const { target, path } = route(prefix, req.url ?? '/');
    const to = origins[target];
    const upstream = net.connect(Number(to.port), to.hostname, () => {
      const lines = [`${req.method} ${path} HTTP/${req.httpVersion}`];
      for (let i = 0; i < req.rawHeaders.length; i += 2) {
        lines.push(`${req.rawHeaders[i]}: ${req.rawHeaders[i + 1]}`);
      }
      upstream.write(`${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) upstream.write(head);
      upstream.pipe(socket);
      socket.pipe(upstream);
    });
    upstream.on('error', () => socket.destroy());
    socket.on('error', () => upstream.destroy());
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
  return {
    close: () =>
      new Promise((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}
