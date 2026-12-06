import { createHmac, randomBytes, scrypt } from 'node:crypto';

const MAX_SCRYPT_MEMORY = 512 * 1024 * 1024;
const HEX_NRP_PATTERN = /^[0-9a-fA-F]+$/;

export interface ScryptParamsInput {
  hmacKey: string;
  salt: string;
  nrp: string;
  dkLen: number | bigint;
}

export interface ParsedScryptNrp {
  N: number;
  r: number;
  p: number;
  logN: number;
}

export function parseScryptNrp(nrp: string): ParsedScryptNrp {
  if (typeof nrp !== 'string' || !HEX_NRP_PATTERN.test(nrp)) {
    throw new TypeError('Scrypt nrp must be a hexadecimal string');
  }

  const packed = Number.parseInt(nrp, 16);
  if (!Number.isSafeInteger(packed) || packed < 0 || packed > 0xffffff) {
    throw new RangeError('Scrypt nrp is outside the supported 24-bit range');
  }

  const logN = (packed >>> 16) & 0xffff;
  const r = (packed >>> 8) & 0xff;
  const p = packed & 0xff;
  const N = 2 ** logN;

  if (!Number.isSafeInteger(N) || N <= 1 || N >= 65536) {
    throw new RangeError('Scrypt N must be a power of two between 2 and 32768');
  }
  if (r < 1) {
    throw new RangeError('Scrypt r must be at least 1');
  }
  if (p < 1) {
    throw new RangeError('Scrypt p must be at least 1');
  }

  return { N, r, p, logN };
}

function normalizeDkLen(value: number | bigint): number {
  const dkLen = typeof value === 'bigint' ? Number(value) : value;
  if (!Number.isSafeInteger(dkLen) || dkLen < 1) {
    throw new RangeError('Scrypt dkLen must be a positive safe integer');
  }
  return dkLen;
}

function scryptAsync(
  password: Buffer,
  salt: Buffer,
  dkLen: number,
  options: { N: number; r: number; p: number; maxmem: number },
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password, salt, dkLen, options, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey);
    });
  });
}

export async function deriveRegistrationPassword(
  password: string,
  params: ScryptParamsInput,
): Promise<string> {
  if (typeof password !== 'string' || password.length === 0) {
    throw new TypeError('Password must be a non-empty string');
  }
  if (typeof params.hmacKey !== 'string' || params.hmacKey.length === 0) {
    throw new TypeError('hmacKey must be a non-empty Base64 string');
  }
  if (typeof params.salt !== 'string' || params.salt.length === 0) {
    throw new TypeError('salt must be a non-empty Base64 string');
  }

  const { N, r, p } = parseScryptNrp(params.nrp);
  const dkLen = normalizeDkLen(params.dkLen);
  const hmacInput = createHmac('sha256', Buffer.from(params.hmacKey, 'base64'))
    .update(password, 'utf8')
    .digest();
  const saltBytes = Buffer.from(params.salt, 'base64');
  const requiredMemory = 128 * N * r + 128 * r * p + 1024 * 1024;
  const maxmem = Math.max(64 * 1024 * 1024, requiredMemory);

  if (!Number.isSafeInteger(maxmem) || maxmem > MAX_SCRYPT_MEMORY) {
    throw new RangeError('Server-supplied Scrypt parameters exceed the 512 MiB safety limit');
  }

  const derivedKey = await scryptAsync(hmacInput, saltBytes, dkLen, {
    N,
    r,
    p,
    maxmem,
  });

  return `$s0$${params.nrp}$${params.salt}$${derivedKey.toString('base64')}`;
}

export function createPrimaryTokenFromAuthKey(authKey: string, nowMs: number = Date.now()): string {
  const separatorIndex = authKey.indexOf(':');
  if (separatorIndex <= 0) {
    throw new Error('Invalid authKey format: expected mid:base64Key');
  }
  const mid = authKey.slice(0, separatorIndex);
  const secretKey = Buffer.from(authKey.slice(separatorIndex + 1), 'base64');
  const iat = `${Buffer.from(`iat: ${Math.floor(nowMs / 1000) * 60}\n`, 'utf8').toString('base64')}.`;
  const digest = createHmac('sha1', secretKey).update(iat).digest('base64');
  return `${mid}:${iat}.${digest}`;
}

export function generateHexDisplayName(bytesLength = 4): string {
  return `hex_${randomBytes(bytesLength).toString('hex')}`;
}
