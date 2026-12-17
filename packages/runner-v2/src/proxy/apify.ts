/**
 * Apify mode: the customer's own Apify Proxy account is the upstream. The container only ever talks to the gateway;
 * the customer's password stays in this process. The status page is fetched through the upstream, so a wrong
 * password or a missing group shows Apify's real answer.
 */
import http from 'node:http';
import type { Duplex } from 'node:stream';

/** The page the Apify SDK asks for (through the proxy) before it trusts a proxy configuration. */
/**
 * Apify's own status host. Asked through the customer's account it answers with account fields, so in apify mode the
 * gateway never forwards anything to it: a plain request gets the filtered status, anything else is refused.
 */
export const APIFY_STATUS_HOST = 'proxy.apify.com';
export const APIFY_STATUS_URL = `http://${APIFY_STATUS_HOST}/?format=json`;
/** What the Actor is told when the upstream cannot be reached. */
export const APIFY_STATUS_DOWN =
  '{"connected":false,"connectionError":"Apify Proxy is not reachable from the runner"}';
const MAX_STATUS_BYTES = 64 * 1024;

/**
 * Only what the SDK reads is passed on: Apify's answer also carries account fields (user id, username, reject URL)
 * that an Actor, possibly someone else's, must not see. Null when the answer is not the expected JSON.
 */
export function filterStatus(code: number, raw: Buffer): Buffer | null {
  let j: unknown;
  try {
    j = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (typeof j !== 'object' || j === null || Array.isArray(j)) return null;
  const o = j as Record<string, unknown>;
  if (typeof o.connected !== 'boolean') return null;
  const err = typeof o.connectionError === 'string' ? o.connectionError.slice(0, 500) : null;
  return Buffer.from(
    JSON.stringify({
      connected: o.connected && code >= 200 && code < 300,
      connectionError: err,
      isManInTheMiddle: o.isManInTheMiddle === true,
    })
  );
}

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
  timeoutMs: number,
  onSocket?: (s: Duplex) => void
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
    req.on('socket', (s) => onSocket?.(s));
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
        const body = filterStatus(code, Buffer.concat(chunks));
        if (!body) return reject(new Error('unreadable status'));
        resolve({ statusCode: 200, contentType: 'application/json', body });
      });
    });
    req.end();
  });
}
