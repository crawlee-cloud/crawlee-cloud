/**
 * Apify mode: the customer's own Apify Proxy account is the upstream. The container only ever talks to the gateway;
 * the customer's password stays in this process. The status page is fetched through the upstream, so a wrong
 * password or a missing group shows Apify's real answer.
 */
import http from 'node:http';

/** The page the Apify SDK asks for (through the proxy) before it trusts a proxy configuration. */
export const APIFY_STATUS_URL = 'http://proxy.apify.com/?format=json';
/** What the Actor is told when the upstream cannot be reached. */
export const APIFY_STATUS_DOWN =
  '{"connected":false,"connectionError":"Apify Proxy is not reachable from the runner"}';
const MAX_STATUS_BYTES = 64 * 1024;

export interface ApifyStatusReply {
  statusCode: number;
  contentType: string;
  body: Buffer;
}

/** Asks the upstream (already resolved and checked, at `ip`) for its status page with the Actor's username. Rejects on any failure. */
export function fetchApifyStatus(
  ip: string,
  port: number,
  user: string,
  password: string,
  timeoutMs: number
): Promise<ApifyStatusReply> {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: ip,
      port,
      method: 'GET',
      path: APIFY_STATUS_URL,
      headers: {
        host: 'proxy.apify.com',
        'proxy-authorization': `Basic ${Buffer.from(`${user}:${password}`).toString('base64')}`,
        accept: 'application/json',
        connection: 'close',
      },
      timeout: timeoutMs,
    });
    const timer = setTimeout(() => req.destroy(new Error('timeout')), timeoutMs);
    req.on('error', (e) => {
      clearTimeout(timer);
      reject(e);
    });
    req.on('timeout', () => req.destroy(new Error('timeout')));
    req.on('response', (res) => {
      const code = res.statusCode ?? 0;
      if (!Number.isInteger(code) || code < 200 || code > 999) {
        res.destroy();
        clearTimeout(timer);
        return reject(new Error('bad status'));
      }
      const chunks: Buffer[] = [];
      let size = 0;
      res.on('data', (d: Buffer) => {
        size += d.length;
        if (size > MAX_STATUS_BYTES) return res.destroy(new Error('too large'));
        chunks.push(d);
      });
      res.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      res.on('close', () => {
        clearTimeout(timer);
        if (!res.complete) return reject(new Error('incomplete'));
        resolve({
          statusCode: code,
          contentType: String(res.headers['content-type'] ?? 'application/json'),
          body: Buffer.concat(chunks),
        });
      });
    });
    req.end();
  });
}
