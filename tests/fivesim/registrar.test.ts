import { randomBytes } from 'node:crypto';
import { BaseClient } from '@evex-dev/linejs/base';
import { Protocols, type NestedArray } from '@evex-dev/linejs/thrift';
import { describe, expect, it } from 'vitest';
import {
  LineJsRegistrar,
  LineRegistrationError,
  buildIpRotationHeaders,
  decodeLegyHeaders,
  decryptLegyAes,
  deriveRegistrationPassword,
  encodeLegyHeaders,
  encryptLegyAes,
  generateHexDisplayName,
  generateRandomPublicIp,
  normalizeLocalPhoneNumber,
  normalizeRegionCode,
  parseScryptNrp,
  xxhash32,
  type ILinePaisTransport,
  type LinePaisTransportRequest,
  type LinePaisTransportResponse,
} from '../../src/fivesim/index.js';

const base = new BaseClient({ device: 'ANDROID' });

function encodeThriftReply(methodName: string, fields: NestedArray): Uint8Array {
  const bytes = base.thrift.writeThrift(fields, methodName, Protocols[3]);
  bytes[3] = 2;
  return bytes;
}

function encodeThriftAppException(methodName: string, exceptionType: number): Uint8Array {
  const bytes = base.thrift.writeThrift(
    [
      [11, 1, 'exception'],
      [8, 2, exceptionType],
    ],
    methodName,
    Protocols[3],
  );
  bytes[3] = 3;
  return bytes;
}

class MockPaisTransport implements ILinePaisTransport {
  readonly calls: Array<{
    method: string;
    data: Record<string, unknown>;
    request: LinePaisTransportRequest;
  }> = [];

  private readonly handler: (
    method: string,
    data: Record<string, unknown>,
    req: LinePaisTransportRequest,
  ) => Uint8Array;

  constructor(
    handler: (
      method: string,
      data: Record<string, unknown>,
      req: LinePaisTransportRequest,
    ) => Uint8Array,
  ) {
    this.handler = handler;
  }

  async request(req: LinePaisTransportRequest): Promise<LinePaisTransportResponse> {
    const parsed = base.thrift.readThrift(req.body, Protocols[3]);
    const method = parsed._info.fname;
    this.calls.push({ method, data: parsed.data, request: req });
    const reply = this.handler(method, parsed.data, req);
    return {
      status: 200,
      headers: { 'content-type': 'application/x-thrift' },
      body: reply,
    };
  }
}

describe('password derivation and helpers', () => {
  it('derives the expected $s0$ scrypt vector', async () => {
    expect(parseScryptNrp('0a0801')).toEqual({
      N: 1024,
      r: 8,
      p: 1,
      logN: 10,
    });

    const derived = await deriveRegistrationPassword('correct horse battery staple', {
      hmacKey: 'dGVzdC1obWFjLWtleQ==',
      salt: 'dGVzdC1zYWx0',
      nrp: '0a0801',
      dkLen: 32,
    });

    expect(derived).toBe(
      '$s0$0a0801$dGVzdC1zYWx0$NvqFd1qIP5KnxStuL71raAaA4X0rLyYDiCN8CwiE0TI=',
    );
  });

  it('normalizes HK dialing code, phone number, and generates hex_<random> display name', () => {
    expect(normalizeRegionCode('852')).toBe('HK');
    expect(normalizeRegionCode('+852')).toBe('HK');
    expect(normalizeLocalPhoneNumber('+852 9123-4567', 'HK')).toBe('91234567');
    expect(generateHexDisplayName()).toMatch(/^hex_[0-9a-f]{8}$/);
  });
});

describe('LineJsRegistrar', () => {
  it('completes ANDROID registration flow and forwards optional proxyUrl', async () => {
    const expectedAuthKey = `u0123456789abcdef0123456789abcdef:${Buffer.from('secret-key-bytes').toString('base64')}`;

    const transport = new MockPaisTransport((method, data) => {
      switch (method) {
        case 'openSession':
          return encodeThriftReply(method, [[12, 0, [[11, 1, 'auth-session-hk-1']]]]);
        case 'getCountryInfo':
          return encodeThriftReply(method, [
            [
              12,
              0,
              [
                [11, 1, 'HK'],
                [2, 2, false],
              ],
            ],
          ]);
        case 'getAllowedRegistrationMethod':
          return encodeThriftReply(method, [[12, 0, [[8, 1, 1]]]]);
        case 'getPhoneVerifMethodForRegistration':
          return encodeThriftReply(method, [
            [
              12,
              0,
              [
                [15, 1, [8, [1]]],
                [11, 2, '+852 9123 4567'],
              ],
            ],
          ]);
        case 'requestToSendPhonePinCode':
          return encodeThriftReply(method, [[12, 0, [[15, 1, [8, [1]]]]]]);
        case 'verifyPhonePinCode':
          return encodeThriftReply(method, [
            [
              12,
              0,
              [
                [2, 1, false],
                [2, 2, false],
                [2, 3, true],
              ],
            ],
          ]);
        case 'validateProfile':
          return encodeThriftReply(method, [[12, 0, []]]);
        case 'getPasswordHashingParametersForPwdReg':
          return encodeThriftReply(method, [
            [
              12,
              0,
              [
                [
                  12,
                  1,
                  [
                    [11, 1, 'dGVzdC1obWFjLWtleQ=='],
                    [
                      12,
                      2,
                      [
                        [11, 1, 'dGVzdC1zYWx0'],
                        [11, 2, '0a0801'],
                        [10, 3, 32],
                      ],
                    ],
                  ],
                ],
              ],
            ],
          ]);
        case 'setHashedPassword': {
          const reqStruct = (data[1] as Record<number, unknown>)[2];
          expect(String(reqStruct)).toMatch(/^\$s0\$0a0801\$dGVzdC1zYWx0\$/);
          return encodeThriftReply(method, [[12, 0, []]]);
        }
        case 'registerPrimaryUsingPhoneWithTokenV3':
          return encodeThriftReply(method, [
            [
              12,
              0,
              [
                [11, 1, expectedAuthKey],
                [
                  12,
                  2,
                  [
                    [11, 1, 'jwt-v3-access-token'],
                    [11, 2, 'jwt-v3-refresh-token'],
                    [10, 3, 259200],
                    [11, 5, 'login-sess-1'],
                  ],
                ],
                [11, 3, 'u0123456789abcdef0123456789abcdef'],
              ],
            ],
          ]);
        default:
          return encodeThriftAppException(method, 1);
      }
    });

    const registrar = new LineJsRegistrar({
      transport,
      encryptedLegy: false,
    });

    const session = await registrar.startRegistration({
      phoneNumber: '+85291234567',
      countryCode: '852',
      password: 'HexPassword123!',
      proxyUrl: 'http://127.0.0.1:8888',
    });

    expect(session.device).toBe('ANDROID');
    expect(session.regionCode).toBe('HK');
    expect(session.phoneNumber).toBe('91234567');
    expect(session.displayName).toMatch(/^hex_[0-9a-f]{8}$/);
    expect(session.proxyUrl).toBe('http://127.0.0.1:8888');
    expect(transport.calls[0].request.proxyUrl).toBe('http://127.0.0.1:8888');
    expect(transport.calls[0].request.headers['x-line-application']).toMatch(/^ANDROID\t/);

    const result = await registrar.submitSmsCode(session, '482910');
    expect(result.device).toBe('ANDROID');
    expect(result.mid).toBe('u0123456789abcdef0123456789abcdef');
    expect(result.authToken).toBe('jwt-v3-access-token');
    expect(result.authKey).toBe(expectedAuthKey);
    expect(result.primaryToken).toMatch(/^u0123456789abcdef0123456789abcdef:/);
    expect(result.displayName).toBe(session.displayName);
    expect(transport.calls.map((c) => c.method)).toEqual([
      'openSession',
      'getCountryInfo',
      'getAllowedRegistrationMethod',
      'getPhoneVerifMethodForRegistration',
      'requestToSendPhonePinCode',
      'verifyPhonePinCode',
      'validateProfile',
      'getPasswordHashingParametersForPwdReg',
      'setHashedPassword',
      'registerPrimaryUsingPhoneWithTokenV3',
    ]);
  });

  it('surfaces HUMAN_VERIFICATION_REQUIRED and retryable disallowed phone errors', async () => {
    const captchaTransport = new MockPaisTransport((method) => {
      if (method === 'openSession') {
        return encodeThriftReply(method, [[12, 0, [[11, 1, 'sess-captcha']]]]);
      }
      if (method === 'getCountryInfo') {
        return encodeThriftReply(method, [[12, 0, [[11, 1, 'HK'], [2, 2, false]]]]);
      }
      if (method === 'getAllowedRegistrationMethod') {
        return encodeThriftReply(method, [[12, 0, [[8, 1, 1]]]]);
      }
      if (method === 'getPhoneVerifMethodForRegistration') {
        return encodeThriftReply(method, [
          [
            12,
            1,
            [
              [8, 1, 5],
              [11, 2, 'HUMAN_VERIFICATION_REQUIRED'],
              [12, 3, [[11, 1, 'https://line.me/captcha/verify']]],
            ],
          ],
        ]);
      }
      return encodeThriftReply(method, [[12, 0, []]]);
    });

    const captchaRegistrar = new LineJsRegistrar({
      transport: captchaTransport,
      encryptedLegy: false,
    });

    await expect(
      captchaRegistrar.startRegistration({
        phoneNumber: '+85290001111',
        countryCode: '852',
        password: 'pw',
      }),
    ).rejects.toMatchObject({
      name: 'LineRegistrationError',
      code: 'HUMAN_VERIFICATION_REQUIRED',
      isRetryableNumber: false,
      captchaUrl: 'https://line.me/captcha/verify',
    });

    const usedNumberTransport = new MockPaisTransport((method) => {
      if (method === 'openSession') {
        return encodeThriftReply(method, [[12, 0, [[11, 1, 'sess-used']]]]);
      }
      if (method === 'getCountryInfo') {
        return encodeThriftReply(method, [[12, 0, [[11, 1, 'HK'], [2, 2, false]]]]);
      }
      if (method === 'getAllowedRegistrationMethod') {
        return encodeThriftReply(method, [[12, 0, [[8, 1, 1]]]]);
      }
      if (method === 'getPhoneVerifMethodForRegistration') {
        return encodeThriftReply(method, [
          [12, 0, [[15, 1, [8, [1]]], [11, 2, '+852 9000 2222']]],
        ]);
      }
      if (method === 'requestToSendPhonePinCode') {
        return encodeThriftReply(method, [[12, 0, [[15, 1, [8, [1]]]]]]);
      }
      if (method === 'verifyPhonePinCode') {
        return encodeThriftReply(method, [
          [12, 0, [[2, 1, true], [2, 2, false], [2, 3, false]]],
        ]);
      }
      return encodeThriftReply(method, [[12, 0, []]]);
    });

    const usedRegistrar = new LineJsRegistrar({
      transport: usedNumberTransport,
      encryptedLegy: false,
    });
    const session = await usedRegistrar.startRegistration({
      phoneNumber: '+85290002222',
      countryCode: '852',
      password: 'pw',
    });

    let capturedError: unknown;
    try {
      await usedRegistrar.submitSmsCode(session, '123456');
    } catch (err) {
      capturedError = err;
    }
    expect(capturedError).toBeInstanceOf(LineRegistrationError);
    expect((capturedError as LineRegistrationError).isRetryableNumber).toBe(true);
  });

  it('encodes and decodes LEGY frames, headers, xxHash32, and encrypted outer requests', async () => {
    const aesKey = randomBytes(16);
    const inner = encodeLegyHeaders({ 'x-lpqs': '/acct/pais/v1', 'x-lc': '200' });
    const payload = Buffer.concat([Buffer.from([7]), inner, Buffer.from('thrift-bytes')]);
    const encrypted = encryptLegyAes(aesKey, payload);
    const decrypted = decryptLegyAes(aesKey, encrypted);
    expect(decrypted[0]).toBe(7);
    const decoded = decodeLegyHeaders(decrypted.subarray(1));
    expect(decoded.headers).toEqual({ 'x-lpqs': '/acct/pais/v1', 'x-lc': '200' });
    expect(decoded.data.toString('utf8')).toBe('thrift-bytes');
    expect(xxhash32(Buffer.from('hello-legy'))).toBeGreaterThan(0);

    const capturedRequests: LinePaisTransportRequest[] = [];
    const encryptedTransport: ILinePaisTransport = {
      async request(req) {
        capturedRequests.push(req);
        return {
          status: 403,
          headers: {},
          body: new Uint8Array(0),
        };
      },
    };
    const registrar = new LineJsRegistrar({
      transport: encryptedTransport,
      encryptedLegy: true,
    });

    await expect(
      registrar.startRegistration({
        phoneNumber: '+85291112222',
        countryCode: '852',
        password: 'pw',
      }),
    ).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' });

    expect(capturedRequests).toHaveLength(1);
    expect(capturedRequests[0].url).toBe('https://gf.line.naver.jp/enc');
    expect(capturedRequests[0].headers['x-le']).toBe('7');
    expect(capturedRequests[0].headers['x-lap']).toBe('5');
    expect(capturedRequests[0].headers['x-lcs']).toMatch(/^0008/);
    expect(capturedRequests[0].headers['x-line-application']).toMatch(/^ANDROID\t/);

    await expect(
      registrar.startRegistration({
        phoneNumber: '+85291112222',
        countryCode: '852',
        password: 'pw',
        deviceModel: 'Pixel 8',
        xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t15',
        userAgent: 'Line/26.11.0-custom',
        xLal: 'zh_HK',
        extraHeaders: { 'x-forwarded-for': '203.0.113.9' },
        transportSessionId: 'sess-custom-1',
      }),
    ).rejects.toMatchObject({ code: 'EMPTY_RESPONSE' });

    expect(capturedRequests[1].headers['x-line-application']).toBe('ANDROID\t26.11.0\tAndroid OS\t15');
    expect(capturedRequests[1].headers['user-agent']).toBe('Line/26.11.0-custom');
    expect(capturedRequests[1].headers['x-lal']).toBe('zh_HK');
    expect(capturedRequests[1].headers['x-forwarded-for']).toBe('203.0.113.9');
    expect(capturedRequests[1].sessionId).toBe('sess-custom-1');

    for (let i = 0; i < 50; i++) {
      const ip = generateRandomPublicIp();
      const [o1, o2] = ip.split('.').map(Number);
      expect(o1).toBeGreaterThanOrEqual(1);
      expect(o1).toBeLessThan(224);
      expect(o1).not.toBe(10);
      expect(o1).not.toBe(127);
      expect(o1 === 192 && o2 === 168).toBe(false);
      expect(o1 === 172 && o2 >= 16 && o2 <= 31).toBe(false);
      const ipHeaders = buildIpRotationHeaders(ip);
      expect(ipHeaders['x-forwarded-for']).toBe(ip);
      expect(ipHeaders['x-real-ip']).toBe(ip);
      expect(ipHeaders['x-client-ip']).toBe(ip);
      expect(ipHeaders['true-client-ip']).toBe(ip);
    }
  });
});
