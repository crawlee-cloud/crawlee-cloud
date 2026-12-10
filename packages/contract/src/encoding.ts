/**
 * Runtime-neutral replacements for the `Buffer` calls the schemas used, with
 * the same results (checked against `Buffer` in encoding.test.ts).
 */

/** Bytes in the UTF-8 encoding of `value` (a lone surrogate counts as U+FFFD, 3 bytes), like `Buffer.byteLength`. */
export function utf8ByteLength(value: string): number {
  return new TextEncoder().encode(value).length;
}

const BASE64_VALUES: Int8Array = (() => {
  const table = new Int8Array(256).fill(-1);
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  for (let i = 0; i < alphabet.length; i++) table[alphabet.charCodeAt(i)] = i;
  // Both the standard and the URL-safe alphabet, as Node accepts.
  table['+'.charCodeAt(0)] = 62;
  table['/'.charCodeAt(0)] = 63;
  table['-'.charCodeAt(0)] = 62;
  table['_'.charCodeAt(0)] = 63;
  return table;
})();

/**
 * Lenient base64 decoding with Node's rules: characters outside both
 * alphabets are skipped, decoding stops at the first `=`, and a trailing
 * group of 2 or 3 characters yields 1 or 2 bytes.
 */
export function decodeBase64(value: string): Uint8Array {
  const out = new Uint8Array(Math.floor((value.length * 3) / 4) + 3);
  let length = 0;
  let acc = 0;
  let count = 0;
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code === 61 /* = */) break;
    const v = code < 256 ? (BASE64_VALUES[code] ?? -1) : -1;
    if (v < 0) continue;
    acc = (acc << 6) | v;
    count++;
    if (count === 4) {
      out[length++] = (acc >> 16) & 0xff;
      out[length++] = (acc >> 8) & 0xff;
      out[length++] = acc & 0xff;
      acc = 0;
      count = 0;
    }
  }
  if (count === 2) {
    out[length++] = (acc >> 4) & 0xff;
  } else if (count === 3) {
    out[length++] = (acc >> 10) & 0xff;
    out[length++] = (acc >> 2) & 0xff;
  }
  return out.subarray(0, length);
}

/** `Buffer.from(value, 'base64').toString('utf8')`: invalid UTF-8 becomes U+FFFD. */
export function decodeBase64Utf8(value: string): string {
  return new TextDecoder('utf-8').decode(decodeBase64(value));
}
