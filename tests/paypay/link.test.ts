import { describe, expect, it } from 'vitest';
import {
  extractOtlAuthCode,
  formatPayPayLinkUrl,
  normalizePayPayLinkId,
  PayPayValidationError,
  validatePasscode,
  validatePayPayLink,
} from '../../src/paypay/index.js';

describe('PayPay link validation and normalization', () => {
  it('accepts valid PayPay link URLs and extracts link ID', () => {
    const result = validatePayPayLink('https://pay.paypay.ne.jp/KT975hvzbH1EulTr_01-a');
    expect(result).toEqual({
      linkId: 'KT975hvzbH1EulTr_01-a',
      canonicalUrl: 'https://pay.paypay.ne.jp/KT975hvzbH1EulTr_01-a',
    });
  });

  it('trims surrounding whitespace on valid PayPay link URLs', () => {
    const result = validatePayPayLink('  https://pay.paypay.ne.jp/Abc123_xy  ');
    expect(result.linkId).toBe('Abc123_xy');
    expect(result.canonicalUrl).toBe('https://pay.paypay.ne.jp/Abc123_xy');
  });

  it('rejects non-whitelisted URLs, query strings, paths, and schemes', () => {
    const invalidInputs = [
      '',
      'http://pay.paypay.ne.jp/abc123',
      'https://pay.paypay.ne.jp/',
      'https://pay.paypay.ne.jp/abc123?foo=bar',
      'https://pay.paypay.ne.jp/abc123#frag',
      'https://pay.paypay.ne.jp/abc/def',
      'https://evil.paypay.ne.jp/abc123',
      'https://pay.paypay.ne.jp.evil.com/abc123',
      'https://www.paypay.ne.jp/abc123',
      'https://pay.paypay.ne.jp/abc 123',
      'abc123',
    ];

    for (const input of invalidInputs) {
      expect(() => validatePayPayLink(input)).toThrow(PayPayValidationError);
    }
  });

  it('normalizes both full URL and raw link ID in normalizePayPayLinkId', () => {
    expect(normalizePayPayLinkId('https://pay.paypay.ne.jp/TestLink_99')).toBe(
      'TestLink_99',
    );
    expect(normalizePayPayLinkId('TestLink_99')).toBe('TestLink_99');
    expect(formatPayPayLinkUrl('TestLink_99')).toBe(
      'https://pay.paypay.ne.jp/TestLink_99',
    );
    expect(() => normalizePayPayLinkId('../etc/passwd')).toThrow(PayPayValidationError);
    expect(() => normalizePayPayLinkId('https://evil.com/TestLink_99')).toThrow(
      PayPayValidationError,
    );
  });

  it('extracts OTL auth code from PayPay 2FA URL or raw code', () => {
    expect(
      extractOtlAuthCode('https://www.paypay.ne.jp/portal/oauth2/l?id=OTL_CODE_123'),
    ).toBe('OTL_CODE_123');
    expect(extractOtlAuthCode('OTL_CODE_123')).toBe('OTL_CODE_123');
    expect(() =>
      extractOtlAuthCode('https://evil.com/portal/oauth2/l?id=OTL_CODE_123'),
    ).toThrow(PayPayValidationError);
    expect(() =>
      extractOtlAuthCode('https://www.paypay.ne.jp/portal/oauth2/l'),
    ).toThrow(PayPayValidationError);
  });

  it('validates 4-digit passcodes strictly', () => {
    expect(validatePasscode(undefined)).toBeUndefined();
    expect(validatePasscode('4602')).toBe('4602');
    expect(() => validatePasscode('123')).toThrow(PayPayValidationError);
    expect(() => validatePasscode('12345')).toThrow(PayPayValidationError);
    expect(() => validatePasscode('abcd')).toThrow(PayPayValidationError);
  });
});
