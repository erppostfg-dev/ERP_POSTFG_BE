import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';

/*
 * AES-256-GCM for a secret kept in the database (2026-12-09: the saved Uniware web login). The key is 32 bytes, given
 * as base64 (or hex); the box is "v1.<iv>.<tag>.<data>" in base64url. A wrong key or a changed box fails to open.
 */

const VERSION = 'v1';

/** The 32-byte key from base64 / hex text, or null when missing or not 32 bytes. */
export const keyOf = (text: string | null | undefined): Buffer | null => {
  const t = (text ?? '').trim();
  if (!t) return null;
  const k = /^[0-9a-f]{64}$/i.test(t) ? Buffer.from(t, 'hex') : Buffer.from(t, 'base64');
  return k.length === 32 ? k : null;
};

export const seal = (plain: string, key: Buffer): string => {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key, iv);
  const data = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return [VERSION, iv.toString('base64url'), c.getAuthTag().toString('base64url'), data.toString('base64url')].join('.');
};

/** The plain text, or null when the box does not open with this key. */
export const open = (box: string, key: Buffer): string | null => {
  const [v, iv, tag, data] = (box ?? '').split('.');
  if (v !== VERSION || !iv || !tag || data === undefined) return null;
  try {
    const d = createDecipheriv('aes-256-gcm', key, Buffer.from(iv, 'base64url'));
    d.setAuthTag(Buffer.from(tag, 'base64url'));
    return Buffer.concat([d.update(Buffer.from(data, 'base64url')), d.final()]).toString('utf8');
  } catch {
    return null;
  }
};
