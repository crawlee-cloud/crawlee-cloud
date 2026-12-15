/** A raw 32-byte key as standard base64 (44 characters, one `=`). */
export const isRawKey = (v: unknown): v is string =>
  typeof v === 'string' && /^[A-Za-z0-9+/]{43}=$/.test(v) && Buffer.from(v, 'base64').length === 32;
