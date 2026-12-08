import {
  constants,
  createCipheriv,
  createDecipheriv,
  publicEncrypt,
  randomBytes,
  randomInt,
  randomUUID,
} from 'node:crypto';
import { BaseClient } from '@evex-dev/linejs/base';
import { LINEStruct, Protocols, type NestedArray } from '@evex-dev/linejs/thrift';
import {
  createPrimaryTokenFromAuthKey,
  deriveRegistrationPassword,
  generateHexDisplayName,
} from './password.js';
import { UndiciLinePaisTransport } from './transport.js';
import {
  LineRegistrationError,
  type AndroidHeaderProfile,
  type ILinePaisTransport,
  type ILineRegistrar,
  type LineRegistrationResult,
  type LineRegistrationSession,
  type StartLineRegistrationInput,
} from './types.js';

const LEGY_ENCRYPTED_URL = 'https://gf.line.naver.jp/enc';
const LEGY_PLAIN_PAIS_URL = 'https://legy.line-apps.com/acct/pais/v1';
const PAIS_PATH = '/acct/pais/v1';
const LEGY_LE = '7';
const LEGY_LAP = '5';
const LEGY_LPV = '1';
const LEGY_LCS_PREFIX = '0008';
const LEGY_IV = Buffer.from([
  78, 9, 72, 62, 56, 245, 255, 114, 128, 18, 123, 158, 251, 92, 45, 51,
]);
const LINE_PUBLIC_KEY = [
  '-----BEGIN PUBLIC KEY-----',
  'MIIBIjANBgkqhkiG9w0BAQEFAAOCAQ8AMIIBCgKCAQEAsMC6HAYeMq4R59e2yRw6',
  'W1OWT2t9aepiAp4fbSCXzRj7A29BOAFAvKlzAub4oxN13Nt8dbcB+ICAufyDnN5N',
  'd3+vXgDxEXZ/sx2/wuFbC3B3evSNKR4hKcs80suRs8aL6EeWi+bAU2oYIc78Bbqh',
  'Nzx0WCzZSJbMBFw1VlsU/HQ/XdiUufopl5QSa0S246XXmwJmmXRO0v7bNvrxaNV0',
  'cbviGkOvTlBt1+RerIFHMTw3SwLDnCOolTz3CuE5V2OrPZCmC0nlmPRzwUfxoxxs',
  '/6qFdpZNoORH/s5mQenSyqPkmH8TBOlHJWPH3eN1k6aZIlK5S54mcUb/oNRRq9wD',
  '1wIDAQAB',
  '-----END PUBLIC KEY-----',
].join('\n');

const DEFAULT_DEVICE_MODEL = 'SM-N950F';
const DEFAULT_X_LINE_APP = 'ANDROID\t26.11.0\tAndroid OS\t16';
const DEFAULT_USER_AGENT = 'Line/26.11.0';
const DEFAULT_X_LAL = 'ja_JP';

export const ANDROID_REGISTRATION_PROFILES: readonly AndroidHeaderProfile[] = [
  {
    deviceModel: 'SM-N950F',
    xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
    userAgent: 'Line/26.11.0',
    xLal: 'ja_JP',
  },
  {
    deviceModel: 'Pixel 8',
    xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
    userAgent: 'Line/26.11.0',
    xLal: 'ja_JP',
  },
  {
    deviceModel: 'SM-S918B',
    xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
    userAgent: 'Line/26.11.0',
    xLal: 'ja_JP',
  },
  {
    deviceModel: 'XQ-DQ72',
    xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
    userAgent: 'Line/26.11.0',
    xLal: 'ja_JP',
  },
  {
    deviceModel: 'CPH2449',
    xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
    userAgent: 'Line/26.11.0',
    xLal: 'ja_JP',
  },
];

function isReservedIpv4FirstOctet(first: number, second: number): boolean {
  if (first === 0 || first === 10 || first === 127 || first >= 224) {
    return true;
  }
  if (first === 100 && second >= 64 && second <= 127) {
    return true;
  }
  if (first === 169 && second === 254) {
    return true;
  }
  if (first === 172 && second >= 16 && second <= 31) {
    return true;
  }
  if (first === 192 && second === 168) {
    return true;
  }
  return false;
}

export function generateRandomPublicIp(): string {
  while (true) {
    const o1 = randomInt(1, 224);
    const o2 = randomInt(0, 256);
    if (isReservedIpv4FirstOctet(o1, o2)) {
      continue;
    }
    const o3 = randomInt(0, 256);
    const o4 = randomInt(1, 255);
    return `${o1}.${o2}.${o3}.${o4}`;
  }
}

export function buildIpRotationHeaders(ip: string = generateRandomPublicIp()): Record<string, string> {
  return {
    'x-forwarded-for': ip,
    'x-real-ip': ip,
    'x-client-ip': ip,
    'true-client-ip': ip,
  };
}

const THRIFT_APP_EXCEPTION_NAMES = new Map<number, string>([
  [0, 'UNKNOWN'],
  [1, 'UNKNOWN_METHOD'],
  [2, 'INVALID_MESSAGE_TYPE'],
  [3, 'WRONG_METHOD_NAME'],
  [4, 'BAD_SEQUENCE_ID'],
  [5, 'MISSING_RESULT'],
  [6, 'INTERNAL_ERROR'],
  [7, 'PROTOCOL_ERROR'],
  [8, 'INVALID_TRANSFORM'],
  [9, 'INVALID_PROTOCOL'],
  [10, 'UNSUPPORTED_CLIENT_TYPE'],
]);

const DIALING_TO_REGION = new Map<string, string>([
  ['852', 'HK'],
  ['81', 'JP'],
  ['886', 'TW'],
  ['82', 'KR'],
  ['1', 'US'],
]);

export interface LineJsRegistrarOptions {
  transport?: ILinePaisTransport;
  encryptedUrl?: string;
  plainPaisUrl?: string;
  encryptedLegy?: boolean;
  deviceModel?: string;
  xLineApplication?: string;
  userAgent?: string;
  xLal?: string;
  extraHeaders?: Record<string, string>;
  timeoutMs?: number;
  debug?: boolean;
  onDebugLog?: (scope: string, message: string, meta?: Record<string, unknown>) => void;
}

function u16be(value: number): Buffer {
  const out = Buffer.alloc(2);
  out.writeUInt16BE(value);
  return out;
}

export function encodeLegyHeaders(headers: Record<string, string>): Buffer {
  const entries = Object.entries(headers);
  const parts: Buffer[] = [u16be(entries.length)];
  for (const [key, value] of entries) {
    const keyBuf = Buffer.from(key, 'ascii');
    const valBuf = Buffer.from(value, 'utf8');
    parts.push(u16be(keyBuf.length), keyBuf, u16be(valBuf.length), valBuf);
  }
  const body = Buffer.concat(parts);
  return Buffer.concat([u16be(body.length), body]);
}

export function decodeLegyHeaders(data: Buffer): {
  headers: Record<string, string>;
  data: Buffer;
} {
  let offset = 0;
  const readU16 = (): number => {
    const value = data.readUInt16BE(offset);
    offset += 2;
    return value;
  };
  const dataLength = readU16() + 2;
  const count = readU16();
  const headers: Record<string, string> = {};
  for (let i = 0; i < count; i++) {
    const keyLength = readU16();
    const key = data.subarray(offset, offset + keyLength).toString('ascii');
    offset += keyLength;
    const valueLength = readU16();
    const value = data.subarray(offset, offset + valueLength).toString('utf8');
    offset += valueLength;
    headers[key] = value;
  }
  return { headers, data: data.subarray(dataLength) };
}

function rotl32(value: number, bits: number): number {
  return ((value << bits) | (value >>> (32 - bits))) >>> 0;
}

function readU32LE(data: Uint8Array, offset: number): number {
  return (
    (data[offset] |
      (data[offset + 1] << 8) |
      (data[offset + 2] << 16) |
      (data[offset + 3] << 24)) >>>
    0
  );
}

function xxhRound(acc: number, input: number): number {
  return Math.imul(rotl32((acc + Math.imul(input, 0x85ebca77)) >>> 0, 13), 0x9e3779b1) >>> 0;
}

export function xxhash32(data: Uint8Array, seed = 0): number {
  const PRIME1 = 0x9e3779b1;
  const PRIME2 = 0x85ebca77;
  const PRIME3 = 0xc2b2ae3d;
  const PRIME4 = 0x27d4eb2f;
  const PRIME5 = 0x165667b1;
  const len = data.length;
  let offset = 0;
  let h32: number;

  if (len >= 16) {
    let v1 = (seed + PRIME1 + PRIME2) >>> 0;
    let v2 = (seed + PRIME2) >>> 0;
    let v3 = seed >>> 0;
    let v4 = (seed - PRIME1) >>> 0;
    const limit = len - 16;
    while (offset <= limit) {
      v1 = xxhRound(v1, readU32LE(data, offset));
      offset += 4;
      v2 = xxhRound(v2, readU32LE(data, offset));
      offset += 4;
      v3 = xxhRound(v3, readU32LE(data, offset));
      offset += 4;
      v4 = xxhRound(v4, readU32LE(data, offset));
      offset += 4;
    }
    h32 = (rotl32(v1, 1) + rotl32(v2, 7) + rotl32(v3, 12) + rotl32(v4, 18)) >>> 0;
  } else {
    h32 = (seed + PRIME5) >>> 0;
  }

  h32 = (h32 + len) >>> 0;
  while (offset <= len - 4) {
    h32 =
      Math.imul(rotl32((h32 + Math.imul(readU32LE(data, offset), PRIME3)) >>> 0, 17), PRIME4) >>> 0;
    offset += 4;
  }
  while (offset < len) {
    h32 = Math.imul(rotl32((h32 + Math.imul(data[offset], PRIME5)) >>> 0, 11), PRIME1) >>> 0;
    offset++;
  }

  h32 ^= h32 >>> 15;
  h32 = Math.imul(h32, PRIME2) >>> 0;
  h32 ^= h32 >>> 13;
  h32 = Math.imul(h32, PRIME3) >>> 0;
  h32 ^= h32 >>> 16;
  return h32 >>> 0;
}

function legyHmac(key: Buffer, data: Buffer): Buffer {
  const opad = Buffer.alloc(16);
  const ipad = Buffer.alloc(16);
  for (let i = 0; i < 16; i++) {
    opad[i] = 0x5c ^ key[i];
    ipad[i] = 0x36 ^ key[i];
  }
  const innerHex = xxhash32(Buffer.concat([ipad, data]))
    .toString(16)
    .padStart(8, '0');
  const outerHex = xxhash32(Buffer.concat([opad, Buffer.from(innerHex, 'hex')]))
    .toString(16)
    .padStart(8, '0');
  return Buffer.from(outerHex, 'hex');
}

function pkcs7Pad(buf: Buffer, blockSize: number): Buffer {
  const size = blockSize - (buf.length % blockSize);
  return Buffer.concat([buf, Buffer.alloc(size, size)]);
}

function pkcs7Unpad(buf: Buffer): Buffer {
  if (buf.length === 0) {
    return buf;
  }
  const size = buf[buf.length - 1];
  return size > 0 && size <= 16 ? buf.subarray(0, buf.length - size) : buf;
}

export function encryptLegyAes(aesKey: Buffer, plaintext: Buffer): Buffer {
  const cipher = createCipheriv('aes-128-cbc', aesKey, LEGY_IV);
  cipher.setAutoPadding(true);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function decryptLegyAes(aesKey: Buffer, ciphertext: Buffer): Buffer {
  const padded = pkcs7Pad(ciphertext, 16);
  const decipher = createDecipheriv('aes-128-cbc', aesKey, LEGY_IV);
  decipher.setAutoPadding(false);
  const decrypted = Buffer.concat([decipher.update(padded), decipher.final()]);
  return pkcs7Unpad(decrypted.subarray(0, decrypted.length - 16));
}

export function normalizeRegionCode(countryCode?: string): string {
  const raw = (countryCode ?? '852').trim().replace(/^\+/, '');
  if (!raw) {
    return 'HK';
  }
  const mapped = DIALING_TO_REGION.get(raw);
  if (mapped) {
    return mapped;
  }
  return raw.toUpperCase();
}

export function normalizeLocalPhoneNumber(phoneNumber: string, regionCode: string): string {
  const compact = phoneNumber.replace(/[\s()-]/g, '');
  const digitsOnly = compact.replace(/^\+/, '');
  if (regionCode === 'HK' && digitsOnly.startsWith('852') && digitsOnly.length > 8) {
    return digitsOnly.slice(3);
  }
  return digitsOnly;
}

function extractCaptchaUrl(rawMeta: unknown): string | null {
  if (typeof rawMeta === 'string' && /^https?:\/\//i.test(rawMeta)) {
    return rawMeta;
  }
  if (rawMeta !== null && typeof rawMeta === 'object') {
    for (const value of Object.values(rawMeta as Record<string, unknown>)) {
      const nested = extractCaptchaUrl(value);
      if (nested) {
        return nested;
      }
    }
  }
  return null;
}

function classifyPaisException(
  method: string,
  ex: Record<string, unknown>,
): LineRegistrationError {
  const rawCode = ex[1];
  const codeStr = typeof rawCode === 'number' || typeof rawCode === 'string'
    ? String(rawCode)
    : 'PAIS_EXCEPTION';
  const message = typeof ex[2] === 'string' && ex[2].length > 0
    ? ex[2]
    : `PAIS error ${codeStr}`;
  const captchaUrl = extractCaptchaUrl(ex[3]);

  const isHumanVerification =
    rawCode === 5 || codeStr === 'HUMAN_VERIFICATION_REQUIRED' || captchaUrl !== null;

  if (isHumanVerification) {
    return new LineRegistrationError(method, 'HUMAN_VERIFICATION_REQUIRED', message, {
      isRetryableNumber: false,
      captchaUrl,
      raw: ex,
    });
  }

  const lowerMsg = message.toLowerCase();
  const isPhoneStep =
    method === 'getPhoneVerifMethodForRegistration' ||
    method === 'requestToSendPhonePinCode';
  const indicatesBadNumber =
    lowerMsg.includes('banned') ||
    lowerMsg.includes('blocked') ||
    lowerMsg.includes('already') ||
    lowerMsg.includes('registered') ||
    lowerMsg.includes('invalid phone') ||
    lowerMsg.includes('invalid_phone') ||
    lowerMsg.includes('unavailable') ||
    (isPhoneStep && (rawCode === 1 || rawCode === 2 || rawCode === 4));

  return new LineRegistrationError(method, codeStr, message, {
    isRetryableNumber: indicatesBadNumber,
    captchaUrl: null,
    raw: ex,
  });
}

function asNumericKeyedRecord(value: unknown): Record<number, unknown> {
  if (value !== null && typeof value === 'object') {
    return value as Record<number, unknown>;
  }
  return {};
}

export class LineJsRegistrar implements ILineRegistrar {
  private readonly base: BaseClient;
  private readonly transport: ILinePaisTransport;
  private readonly encryptedUrl: string;
  private readonly plainPaisUrl: string;
  private readonly defaultEncryptedLegy: boolean;
  private readonly defaultDeviceModel: string;
  private readonly defaultXLineApp: string;
  private readonly defaultUserAgent: string;
  private readonly defaultXLal: string;
  private readonly defaultExtraHeaders?: Record<string, string>;
  private readonly timeoutMs: number;
  private readonly debug: boolean;
  private readonly onDebugLog?: (scope: string, message: string, meta?: Record<string, unknown>) => void;

  constructor(options: LineJsRegistrarOptions = {}) {
    this.base = new BaseClient({ device: 'ANDROID' });
    this.timeoutMs = options.timeoutMs ?? 30_000;
    this.transport =
      options.transport ?? new UndiciLinePaisTransport({ defaultTimeoutMs: this.timeoutMs });
    this.encryptedUrl = options.encryptedUrl ?? LEGY_ENCRYPTED_URL;
    this.plainPaisUrl = options.plainPaisUrl ?? LEGY_PLAIN_PAIS_URL;
    this.defaultEncryptedLegy = options.encryptedLegy ?? true;
    this.defaultDeviceModel = options.deviceModel ?? DEFAULT_DEVICE_MODEL;
    this.defaultXLineApp = options.xLineApplication ?? DEFAULT_X_LINE_APP;
    this.defaultUserAgent = options.userAgent ?? DEFAULT_USER_AGENT;
    this.defaultXLal = options.xLal ?? DEFAULT_X_LAL;
    this.defaultExtraHeaders = options.extraHeaders;
    this.debug = options.debug ?? false;
    this.onDebugLog = options.onDebugLog;
  }

  async disposeRegistrationSession(sessionId: string): Promise<void> {
    await this.transport.disposeSession?.(sessionId);
  }

  private async callPais(
    args: NestedArray,
    method: string,
    context: {
      aesKey: Buffer;
      proxyUrl: string | null;
      encryptedLegy: boolean;
      xLineApplication: string;
      userAgent: string;
      xLal: string;
      extraHeaders?: Record<string, string>;
      transportSessionId?: string;
    },
  ): Promise<unknown> {
    const protocol = Protocols[3];
    const thriftBody = Buffer.from(this.base.thrift.writeThrift(args, method, protocol));
    const leInt = Number.parseInt(LEGY_LE, 10);
    const fixBytes = (leInt & 4) === 4;

    if (this.debug) {
      this.onDebugLog?.('line-pais', `rpc:start ${method}`, {
        method,
        encryptedLegy: context.encryptedLegy,
        xLineApplication: context.xLineApplication,
        userAgent: context.userAgent,
        xLal: context.xLal,
        forwardedIp: context.extraHeaders?.['x-forwarded-for'] ?? null,
        proxyConfigured: Boolean(context.proxyUrl),
        sessionId: context.transportSessionId ?? null,
      });
    }

    let responseBytes: Uint8Array;
    if (context.encryptedLegy) {
      const inner = encodeLegyHeaders({ 'x-lpqs': PAIS_PATH });
      const plaintext = Buffer.concat([inner, thriftBody]);
      const toEncrypt = fixBytes
        ? Buffer.concat([Buffer.from([leInt]), plaintext])
        : plaintext;
      let encrypted = encryptLegyAes(context.aesKey, toEncrypt);
      if ((leInt & 2) === 2) {
        encrypted = Buffer.concat([encrypted, legyHmac(context.aesKey, encrypted)]);
      }
      const xLcs =
        LEGY_LCS_PREFIX +
        publicEncrypt(
          {
            key: LINE_PUBLIC_KEY,
            padding: constants.RSA_PKCS1_OAEP_PADDING,
            oaepHash: 'sha1',
          },
          context.aesKey,
        ).toString('base64');

      const res = await this.transport.request({
        url: this.encryptedUrl,
        method: 'POST',
        headers: {
          ...context.extraHeaders,
          'x-line-application': context.xLineApplication,
          'x-le': LEGY_LE,
          'x-lap': LEGY_LAP,
          'x-lpv': LEGY_LPV,
          'x-lcs': xLcs,
          'user-agent': context.userAgent,
          'content-type': 'application/x-thrift; protocol=TBINARY',
          'x-lal': context.xLal,
          'x-lhm': 'POST',
          accept: '*/*',
          'accept-encoding': 'gzip, deflate',
          connection: 'keep-alive',
        },
        body: new Uint8Array(encrypted),
        proxyUrl: context.proxyUrl,
        sessionId: context.transportSessionId,
        timeoutMs: this.timeoutMs,
      });

      if (res.body.length === 0) {
        throw new LineRegistrationError(
          method,
          'EMPTY_RESPONSE',
          `Empty LEGY response body (HTTP ${res.status})`,
          { isRetryableNumber: false },
        );
      }

      let decrypted: Buffer;
      try {
        decrypted = decryptLegyAes(context.aesKey, Buffer.from(res.body));
        if (fixBytes) {
          decrypted = decrypted.subarray(1);
        }
      } catch (err) {
        throw new LineRegistrationError(
          method,
          'LEGY_DECRYPT_FAILED',
          err instanceof Error ? err.message : 'LEGY decryption failed',
          { isRetryableNumber: false, cause: err },
        );
      }

      const decoded = decodeLegyHeaders(decrypted);
      const innerStatus = decoded.headers['x-lc'];
      if (res.status !== 200 || (innerStatus && innerStatus !== '200')) {
        throw new LineRegistrationError(
          method,
          `HTTP_${res.status}_LC_${innerStatus ?? 'NA'}`,
          `LEGY gateway rejected ${method} (HTTP ${res.status}, x-lc=${innerStatus ?? 'n/a'})`,
          { isRetryableNumber: false },
        );
      }
      responseBytes = new Uint8Array(decoded.data);
    } else {
      const res = await this.transport.request({
        url: this.plainPaisUrl,
        method: 'POST',
        headers: {
          ...context.extraHeaders,
          'x-line-application': context.xLineApplication,
          'x-lpv': LEGY_LPV,
          'user-agent': context.userAgent,
          'content-type': 'application/x-thrift; protocol=TBINARY',
          'x-lal': context.xLal,
          'x-lhm': 'POST',
          accept: 'application/x-thrift',
        },
        body: new Uint8Array(thriftBody),
        proxyUrl: context.proxyUrl,
        sessionId: context.transportSessionId,
        timeoutMs: this.timeoutMs,
      });
      if (res.status !== 200 || res.body.length === 0) {
        throw new LineRegistrationError(
          method,
          `HTTP_${res.status}`,
          `Plain PAIS request failed (HTTP ${res.status}, len=${res.body.length})`,
          { isRetryableNumber: false },
        );
      }
      responseBytes = res.body;
    }

    const parsed = this.base.thrift.readThrift(responseBytes, protocol);
    if (parsed._info?.mtype === 3) {
      const exceptionType = Number(parsed.data[2]);
      const typeName = THRIFT_APP_EXCEPTION_NAMES.get(exceptionType) ?? `TYPE_${exceptionType}`;
      throw new LineRegistrationError(
        method,
        `THRIFT_${typeName}`,
        `Thrift application exception: ${typeName}`,
        { isRetryableNumber: false, raw: parsed.data },
      );
    }

    if (parsed.data[1]) {
      const classified = classifyPaisException(method, asNumericKeyedRecord(parsed.data[1]));
      if (this.debug) {
        this.onDebugLog?.('line-pais', `rpc:exception ${method}`, {
          method,
          code: classified.code,
          message: classified.message,
          isRetryableNumber: classified.isRetryableNumber,
          hasCaptcha: Boolean(classified.captchaUrl),
        });
      }
      throw classified;
    }

    if (this.debug) {
      this.onDebugLog?.('line-pais', `rpc:ok ${method}`, { method });
    }

    return parsed.data[0];
  }

  async startRegistration(input: StartLineRegistrationInput): Promise<LineRegistrationSession> {
    if (!input.password || input.password.length === 0) {
      throw new LineRegistrationError(
        'startRegistration',
        'INVALID_PASSWORD',
        'Registration password must be non-empty',
      );
    }

    const regionCode = normalizeRegionCode(input.countryCode);
    const localPhone = normalizeLocalPhoneNumber(input.phoneNumber, regionCode);
    if (!localPhone) {
      throw new LineRegistrationError(
        'startRegistration',
        'INVALID_PHONE_NUMBER',
        'Phone number must be non-empty',
        { isRetryableNumber: true },
      );
    }

    const udid = randomUUID().replace(/-/g, '');
    const aesKey = randomBytes(16);
    const deviceModel = input.deviceModel ?? this.defaultDeviceModel;
    const xLineApplication = input.xLineApplication ?? this.defaultXLineApp;
    const userAgent = input.userAgent ?? this.defaultUserAgent;
    const xLal = input.xLal ?? this.defaultXLal;
    const extraHeaders =
      this.defaultExtraHeaders || input.extraHeaders
        ? { ...this.defaultExtraHeaders, ...input.extraHeaders }
        : undefined;
    const transportSessionId = input.transportSessionId ?? randomUUID();
    const encryptedLegy = input.encryptedLegy ?? this.defaultEncryptedLegy;
    const proxyUrl = input.proxyUrl ?? null;
    const displayName = input.displayName?.trim() || generateHexDisplayName();

    const ctx = {
      aesKey,
      proxyUrl,
      encryptedLegy,
      xLineApplication,
      userAgent,
      xLal,
      extraHeaders,
      transportSessionId,
    };

    const sessionRes = await this.callPais(
      LINEStruct.openSession_args({ request: { metaData: {} } }),
      'openSession',
      ctx,
    );
    const authSessionId =
      typeof sessionRes === 'string'
        ? sessionRes
        : String(asNumericKeyedRecord(sessionRes)[1] ?? '');

    if (!authSessionId) {
      throw new LineRegistrationError(
        'openSession',
        'MISSING_SESSION_ID',
        'LINE openSession did not return an authSessionId',
      );
    }

    await this.callPais(
      LINEStruct.getCountryInfo_args({ authSessionId }),
      'getCountryInfo',
      ctx,
    );

    const allowedRes = await this.callPais(
      LINEStruct.getAllowedRegistrationMethod_args({
        authSessionId,
        countryCode: regionCode,
      }),
      'getAllowedRegistrationMethod',
      ctx,
    );
    const registrationMethod =
      typeof allowedRes === 'number'
        ? allowedRes
        : Number(asNumericKeyedRecord(allowedRes)[1]);

    if (registrationMethod !== 1) {
      throw new LineRegistrationError(
        'getAllowedRegistrationMethod',
        'PHONE_VERIF_NOT_ALLOWED',
        `Phone verification registration is not allowed for region ${regionCode}`,
        { isRetryableNumber: false, raw: allowedRes },
      );
    }

    const pvRes = asNumericKeyedRecord(
      await this.callPais(
        LINEStruct.getPhoneVerifMethodForRegistration_args({
          request: {
            authSessionId,
            device: { udid, deviceModel },
            userPhoneNumber: {
              phoneNumber: localPhone,
              countryCode: regionCode,
            },
          },
        }),
        'getPhoneVerifMethodForRegistration',
        ctx,
      ),
    );

    const rawMethods = Array.isArray(pvRes[1]) ? pvRes[1] : [1];
    const availableMethods = rawMethods
      .map((entry) => Number(entry))
      .filter((entry) => Number.isFinite(entry));
    const candidateMethod = availableMethods[0] ?? 1;
    const selectedMethod: 0 | 1 | 2 | 3 =
      candidateMethod === 0 || candidateMethod === 2 || candidateMethod === 3
        ? candidateMethod
        : 1;
    const formattedPhoneNumber =
      typeof pvRes[2] === 'string' && pvRes[2].length > 0 ? pvRes[2] : localPhone;

    await this.callPais(
      LINEStruct.requestToSendPhonePinCode_args({
        request: {
          authSessionId,
          userPhoneNumber: {
            phoneNumber: formattedPhoneNumber,
            countryCode: regionCode,
          },
          verifMethod: selectedMethod,
        },
      }),
      'requestToSendPhonePinCode',
      ctx,
    );

    return {
      authSessionId,
      udid,
      deviceModel,
      device: 'ANDROID',
      countryCode: input.countryCode ?? '852',
      regionCode,
      phoneNumber: localPhone,
      formattedPhoneNumber,
      displayName,
      password: input.password,
      proxyUrl,
      availableMethods,
      aesKeyHex: aesKey.toString('hex'),
      encryptedLegy,
      xLineApplication,
      userAgent,
      xLal,
      extraHeaders,
      transportSessionId,
    };
  }

  async submitSmsCode(
    session: LineRegistrationSession,
    pinCode: string,
  ): Promise<LineRegistrationResult> {
    const cleanPin = pinCode.trim();
    if (!cleanPin) {
      throw new LineRegistrationError(
        'verifyPhonePinCode',
        'EMPTY_PIN_CODE',
        'SMS verification pinCode must be non-empty',
      );
    }

    const ctx = {
      aesKey: Buffer.from(session.aesKeyHex, 'hex'),
      proxyUrl: session.proxyUrl,
      encryptedLegy: session.encryptedLegy,
      xLineApplication: session.xLineApplication,
      userAgent: session.userAgent,
      xLal: session.xLal ?? this.defaultXLal,
      extraHeaders: session.extraHeaders,
      transportSessionId: session.transportSessionId,
    };

    const verifyRes = asNumericKeyedRecord(
      await this.callPais(
        LINEStruct.verifyPhonePinCode_args({
          request: {
            authSessionId: session.authSessionId,
            userPhoneNumber: {
              phoneNumber: session.phoneNumber,
              countryCode: session.regionCode,
            },
            pinCode: cleanPin,
          },
        }),
        'verifyPhonePinCode',
        ctx,
      ),
    );

    if (verifyRes[3] === false) {
      throw new LineRegistrationError(
        'verifyPhonePinCode',
        'NUMBER_NOT_ALLOWED',
        'Phone number is already registered or not allowed to register on LINE',
        { isRetryableNumber: true, raw: verifyRes },
      );
    }

    await this.callPais(
      LINEStruct.validateProfile_args({
        authSessionId: session.authSessionId,
        displayName: session.displayName,
      }),
      'validateProfile',
      ctx,
    );

    const pwdParamsRes = asNumericKeyedRecord(
      await this.callPais(
        LINEStruct.getPasswordHashingParametersForPwdReg_args({
          request: {
            authSessionId: session.authSessionId,
          },
        }),
        'getPasswordHashingParametersForPwdReg',
        ctx,
      ),
    );

    const hashing = asNumericKeyedRecord(pwdParamsRes[1]);
    const scrypt = asNumericKeyedRecord(hashing[2]);

    const hashedPassword = await deriveRegistrationPassword(session.password, {
      hmacKey: String(hashing[1] ?? ''),
      salt: String(scrypt[1] ?? ''),
      nrp: String(scrypt[2] ?? ''),
      dkLen: typeof scrypt[3] === 'bigint' ? scrypt[3] : Number(scrypt[3] ?? 32),
    });

    await this.callPais(
      LINEStruct.setHashedPassword_args({
        request: {
          authSessionId: session.authSessionId,
          password: hashedPassword,
        },
      }),
      'setHashedPassword',
      ctx,
    );

    const regRes = asNumericKeyedRecord(
      await this.callPais(
        LINEStruct.registerPrimaryUsingPhoneWithTokenV3_args({
          authSessionId: session.authSessionId,
        }),
        'registerPrimaryUsingPhoneWithTokenV3',
        ctx,
      ),
    );

    const authKey = typeof regRes[1] === 'string' ? regRes[1] : '';
    const tokenResult = asNumericKeyedRecord(regRes[2]);
    const mid = typeof regRes[3] === 'string' ? regRes[3] : '';
    const accessTokenV3 =
      typeof tokenResult[1] === 'string' && tokenResult[1].length > 0 ? tokenResult[1] : null;
    const refreshToken =
      typeof tokenResult[2] === 'string' && tokenResult[2].length > 0 ? tokenResult[2] : null;
    const durationUntilRefreshInSec =
      typeof tokenResult[3] === 'number' || typeof tokenResult[3] === 'bigint'
        ? Number(tokenResult[3])
        : null;
    const loginSessionId =
      typeof tokenResult[5] === 'string' && tokenResult[5].length > 0 ? tokenResult[5] : null;

    if (!mid) {
      throw new LineRegistrationError(
        'registerPrimaryUsingPhoneWithTokenV3',
        'MISSING_MID',
        'Registration response did not include MID',
        { raw: regRes },
      );
    }

    const primaryToken = authKey ? createPrimaryTokenFromAuthKey(authKey) : '';
    const authToken = accessTokenV3 ?? primaryToken;

    if (!authToken) {
      throw new LineRegistrationError(
        'registerPrimaryUsingPhoneWithTokenV3',
        'MISSING_AUTH_TOKEN',
        'Registration response did not include authKey or accessTokenV3',
        { raw: regRes },
      );
    }

    return {
      mid,
      authToken,
      authKey,
      primaryToken,
      accessTokenV3,
      refreshToken,
      durationUntilRefreshInSec,
      loginSessionId,
      displayName: session.displayName,
      device: 'ANDROID',
    };
  }
}
