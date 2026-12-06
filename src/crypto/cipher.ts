import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';

const MASTER_KEY_BYTES = 32;
const GCM_IV_BYTES = 12;
const GCM_TAG_BYTES = 16;

const HEX_KEY_PATTERN = /^[0-9a-fA-F]{64}$/;
const BASE64_KEY_PATTERN = /^(?:[A-Za-z0-9+/]{42}==|[A-Za-z0-9+/]{43}=?|[A-Za-z0-9_-]{42}==|[A-Za-z0-9_-]{43}=?)$/;
const HEX_PATTERN = /^[0-9a-fA-F]+$/;

export function validateMasterKey(rawKey: string | undefined | null): Buffer {
  if (typeof rawKey !== 'string' || rawKey.length === 0) {
    throw new Error('MASTER_ENCRYPTION_KEY is required and must decode to 32 bytes');
  }

  const trimmed = rawKey.trim();
  if (trimmed.length === 0) {
    throw new Error('MASTER_ENCRYPTION_KEY is required and must decode to 32 bytes');
  }

  if (HEX_KEY_PATTERN.test(trimmed)) {
    const hexKey = Buffer.from(trimmed, 'hex');
    if (hexKey.length === MASTER_KEY_BYTES) {
      return hexKey;
    }
  }

  if (BASE64_KEY_PATTERN.test(trimmed)) {
    const normalizedBase64 = trimmed.replace(/-/g, '+').replace(/_/g, '/');
    const b64Key = Buffer.from(normalizedBase64, 'base64');
    if (b64Key.length === MASTER_KEY_BYTES) {
      return b64Key;
    }
  }

  const utf8Key = Buffer.from(rawKey, 'utf8');
  if (utf8Key.length === MASTER_KEY_BYTES) {
    return utf8Key;
  }

  throw new Error(
    `Invalid MASTER_ENCRYPTION_KEY: expected strictly 32 bytes (64 hex chars, base64 encoding 32 bytes, or 32-byte UTF-8 string), got ${utf8Key.length} UTF-8 bytes`
  );
}

function assertKeyBuffer(key: Buffer | string): Buffer {
  if (typeof key === 'string') {
    return validateMasterKey(key);
  }
  if (!Buffer.isBuffer(key) || key.length !== MASTER_KEY_BYTES) {
    throw new Error(`Invalid encryption key: expected 32-byte Buffer, got ${Buffer.isBuffer(key) ? key.length : typeof key}`);
  }
  return key;
}

export function encryptSecret(plaintext: string, key: Buffer | string): string {
  if (typeof plaintext !== 'string') {
    throw new Error('Plaintext must be a string');
  }
  const keyBuf = assertKeyBuffer(key);
  const iv = randomBytes(GCM_IV_BYTES);
  const cipher = createCipheriv('aes-256-gcm', keyBuf, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('hex')}:${tag.toString('hex')}:${encrypted.toString('hex')}`;
}

export function decryptSecret(payload: string, key: Buffer | string): string {
  if (typeof payload !== 'string' || payload.length === 0) {
    throw new Error('Encrypted payload must be a non-empty string');
  }
  const keyBuf = assertKeyBuffer(key);
  const parts = payload.split(':');
  if (parts.length !== 3) {
    throw new Error('Malformed encrypted payload: expected iv:tag:cipher format');
  }

  const [ivHex, tagHex, cipherHex] = parts;
  if (!HEX_PATTERN.test(ivHex) || ivHex.length !== GCM_IV_BYTES * 2) {
    throw new Error('Malformed encrypted payload: invalid IV');
  }
  if (!HEX_PATTERN.test(tagHex) || tagHex.length !== GCM_TAG_BYTES * 2) {
    throw new Error('Malformed encrypted payload: invalid auth tag');
  }
  if (cipherHex.length > 0 && (!HEX_PATTERN.test(cipherHex) || cipherHex.length % 2 !== 0)) {
    throw new Error('Malformed encrypted payload: invalid ciphertext');
  }

  const iv = Buffer.from(ivHex, 'hex');
  const tag = Buffer.from(tagHex, 'hex');
  const ciphertext = Buffer.from(cipherHex, 'hex');

  const decipher = createDecipheriv('aes-256-gcm', keyBuf, iv);
  decipher.setAuthTag(tag);

  try {
    const decrypted = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return decrypted.toString('utf8');
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    throw new Error(`Failed to decrypt secret: ${message}`);
  }
}
