import { PayPayValidationError } from './types.js';

export const PAYPAY_LINK_URL_REGEX = /^https:\/\/pay\.paypay\.ne\.jp\/[A-Za-z0-9_-]+$/;
export const PAYPAY_LINK_ID_REGEX = /^[A-Za-z0-9_-]+$/;
export const PAYPAY_PASSCODE_REGEX = /^\d{4}$/;
export const PAYPAY_LINK_BASE_URL = 'https://pay.paypay.ne.jp/';

export interface ValidatedPayPayLink {
  linkId: string;
  canonicalUrl: string;
}

export function validatePayPayLink(rawUrl: string): ValidatedPayPayLink {
  const trimmed = rawUrl.trim();
  if (!PAYPAY_LINK_URL_REGEX.test(trimmed)) {
    throw new PayPayValidationError(
      'Invalid PayPay link URL; expected https://pay.paypay.ne.jp/<id>',
    );
  }
  const linkId = trimmed.slice(PAYPAY_LINK_BASE_URL.length);
  return {
    linkId,
    canonicalUrl: `${PAYPAY_LINK_BASE_URL}${linkId}`,
  };
}

export function normalizePayPayLinkId(linkUrlOrId: string): string {
  const trimmed = linkUrlOrId.trim();
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    return validatePayPayLink(trimmed).linkId;
  }
  if (!PAYPAY_LINK_ID_REGEX.test(trimmed)) {
    throw new PayPayValidationError('Invalid PayPay link ID');
  }
  return trimmed;
}

export function formatPayPayLinkUrl(linkUrlOrId: string): string {
  const linkId = normalizePayPayLinkId(linkUrlOrId);
  return `${PAYPAY_LINK_BASE_URL}${linkId}`;
}

export function validatePasscode(passcode: string | undefined): string | undefined {
  if (passcode === undefined) {
    return undefined;
  }
  const trimmed = passcode.trim();
  if (!PAYPAY_PASSCODE_REGEX.test(trimmed)) {
    throw new PayPayValidationError('PayPay passcode must be a 4-digit number');
  }
  return trimmed;
}

export function extractOtlAuthCode(authUrlOrCode: string): string {
  const trimmed = authUrlOrCode.trim();
  if (!trimmed) {
    throw new PayPayValidationError('Auth URL or code is required');
  }
  if (trimmed.startsWith('https://') || trimmed.startsWith('http://')) {
    let parsed: URL;
    try {
      parsed = new URL(trimmed);
    } catch {
      throw new PayPayValidationError('Invalid PayPay auth URL');
    }
    if (
      parsed.protocol !== 'https:' ||
      parsed.hostname !== 'www.paypay.ne.jp' ||
      parsed.pathname !== '/portal/oauth2/l'
    ) {
      throw new PayPayValidationError('Invalid PayPay auth URL origin or path');
    }
    const id = parsed.searchParams.get('id');
    if (!id || !PAYPAY_LINK_ID_REGEX.test(id)) {
      throw new PayPayValidationError('Missing or invalid id parameter in PayPay auth URL');
    }
    return id;
  }
  if (!PAYPAY_LINK_ID_REGEX.test(trimmed)) {
    throw new PayPayValidationError('Invalid PayPay OTL code');
  }
  return trimmed;
}
