import type { BotType, SessionRecord } from '../db/types.js';

export const FIVESIM_COUNTRY = 'hongkong' as const;
export const FIVESIM_DEFAULT_OPERATOR = 'any' as const;
export const FIVESIM_DEFAULT_PRODUCT = 'line' as const;
export const FIVESIM_BASE_URL = 'https://5sim.net/v1';

export type FivesimHttpMethod = 'GET' | 'POST';

export interface FivesimTransportRequest {
  method: FivesimHttpMethod;
  url: string;
  headers: Record<string, string>;
  body?: string;
  timeoutMs?: number;
}

export interface FivesimTransportResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
}

export interface IFivesimTransport {
  request(req: FivesimTransportRequest): Promise<FivesimTransportResponse>;
}

export interface FivesimBalance {
  id: number;
  email: string;
  balance: number;
  frozenBalance: number;
  rating: number;
  raw: Record<string, unknown>;
}

export interface FivesimOperatorPrice {
  operator: string;
  cost: number;
  count: number;
  rate: number | null;
}

export interface FivesimHongKongStatus {
  country: typeof FIVESIM_COUNTRY;
  operator: string;
  product: string;
  totalCount: number;
  minCost: number | null;
  maxCost: number | null;
  operators: FivesimOperatorPrice[];
  raw: Record<string, unknown>;
}

export interface FivesimSmsMessage {
  id: number | string | null;
  createdAt: string;
  date: string;
  sender: string;
  text: string;
  code: string;
}

export type FivesimOrderStatus =
  | 'PENDING'
  | 'RECEIVED'
  | 'CANCELED'
  | 'TIMEOUT'
  | 'FINISHED'
  | 'BANNED'
  | string;

export interface FivesimOrder {
  id: number;
  phone: string;
  operator: string;
  product: string;
  price: number;
  status: FivesimOrderStatus;
  expires: string;
  sms: FivesimSmsMessage[];
  createdAt: string;
  country: string;
  raw: Record<string, unknown>;
}

export interface IFivesimClient {
  getBalance(): Promise<FivesimBalance>;
  getHongKongStatus(operator?: string, product?: string): Promise<FivesimHongKongStatus>;
  buyActivationNumber(operator?: string, product?: string): Promise<FivesimOrder>;
  checkOrder(orderId: number): Promise<FivesimOrder>;
  finishOrder(orderId: number): Promise<FivesimOrder>;
  cancelOrder(orderId: number): Promise<FivesimOrder>;
  banOrder(orderId: number): Promise<FivesimOrder>;
}

export class FivesimError extends Error {
  readonly code: string;
  readonly status?: number;
  readonly isTransient: boolean;
  readonly raw?: unknown;

  constructor(
    message: string,
    options?: {
      code?: string;
      status?: number;
      isTransient?: boolean;
      raw?: unknown;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'FivesimError';
    this.code = options?.code ?? 'FIVESIM_ERROR';
    this.status = options?.status;
    this.isTransient = options?.isTransient ?? false;
    this.raw = options?.raw;
  }
}

export class FivesimNoPhonesError extends FivesimError {
  constructor(message = 'No free Hong Kong phone numbers available on 5sim', raw?: unknown) {
    super(message, { code: 'NO_FREE_PHONES', isTransient: true, raw });
    this.name = 'FivesimNoPhonesError';
  }
}

export class FivesimBalanceError extends FivesimError {
  constructor(message = 'Insufficient 5sim balance', raw?: unknown) {
    super(message, { code: 'INSUFFICIENT_BALANCE', isTransient: false, raw });
    this.name = 'FivesimBalanceError';
  }
}

export class FivesimTimeoutError extends FivesimError {
  readonly orderId: number;
  readonly refunded: boolean;

  constructor(orderId: number, refunded: boolean, message?: string) {
    super(message ?? `5sim SMS verification timed out for order ${orderId}`, {
      code: 'SMS_TIMEOUT',
      isTransient: true,
    });
    this.name = 'FivesimTimeoutError';
    this.orderId = orderId;
    this.refunded = refunded;
  }
}

export class FivesimCooldownError extends Error {
  readonly retryAfterMs: number;

  constructor(message: string, retryAfterMs = 0) {
    super(message);
    this.name = 'FivesimCooldownError';
    this.retryAfterMs = retryAfterMs;
  }
}

export interface LinePaisTransportRequest {
  url: string;
  method: 'POST';
  headers: Record<string, string>;
  body: Uint8Array;
  proxyUrl?: string | null;
  sessionId?: string;
  timeoutMs?: number;
}

export interface LinePaisTransportResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: Uint8Array;
}

export interface ILinePaisTransport {
  request(req: LinePaisTransportRequest): Promise<LinePaisTransportResponse>;
  disposeSession?: (sessionId: string) => Promise<void> | void;
}

export interface AndroidHeaderProfile {
  deviceModel: string;
  xLineApplication: string;
  userAgent: string;
  xLal?: string;
}

export interface StartLineRegistrationInput {
  phoneNumber: string;
  countryCode?: string;
  displayName?: string;
  password: string;
  proxyUrl?: string | null;
  deviceModel?: string;
  xLineApplication?: string;
  userAgent?: string;
  xLal?: string;
  extraHeaders?: Record<string, string>;
  transportSessionId?: string;
  encryptedLegy?: boolean;
}

export interface LineRegistrationSession {
  authSessionId: string;
  udid: string;
  deviceModel: string;
  device: 'ANDROID';
  countryCode: string;
  regionCode: string;
  phoneNumber: string;
  formattedPhoneNumber: string;
  displayName: string;
  password: string;
  proxyUrl: string | null;
  availableMethods: number[];
  aesKeyHex: string;
  encryptedLegy: boolean;
  xLineApplication: string;
  userAgent: string;
  xLal?: string;
  extraHeaders?: Record<string, string>;
  transportSessionId?: string;
}

export interface LineRegistrationResult {
  mid: string;
  authToken: string;
  authKey: string;
  primaryToken: string;
  accessTokenV3: string | null;
  refreshToken: string | null;
  durationUntilRefreshInSec: number | null;
  loginSessionId: string | null;
  displayName: string;
  device: 'ANDROID';
}

export interface ILineRegistrar {
  startRegistration(input: StartLineRegistrationInput): Promise<LineRegistrationSession>;
  submitSmsCode(
    session: LineRegistrationSession,
    pinCode: string,
  ): Promise<LineRegistrationResult>;
  disposeRegistrationSession?: (sessionId: string) => Promise<void> | void;
}

export class LineRegistrationError extends Error {
  readonly code: string;
  readonly method: string;
  readonly isRetryableNumber: boolean;
  readonly captchaUrl: string | null;
  readonly raw?: unknown;

  constructor(
    method: string,
    code: string,
    message: string,
    options?: {
      isRetryableNumber?: boolean;
      captchaUrl?: string | null;
      raw?: unknown;
      cause?: unknown;
    },
  ) {
    super(`[${method}] ${code}: ${message}`, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'LineRegistrationError';
    this.method = method;
    this.code = code;
    this.isRetryableNumber = options?.isRetryableNumber ?? false;
    this.captchaUrl = options?.captchaUrl ?? null;
    this.raw = options?.raw;
  }
}

export interface RegisterLineAccountOptions {
  purpose?: 'stock' | 'managed';
  type?: BotType;
  operator?: string;
  product?: string;
  groupId?: string | null;
  ownerDiscordId?: string | null;
  actorDiscordId?: string | null;
  displayName?: string;
  password?: string;
  proxyUrl?: string | null;
  headerProfiles?: AndroidHeaderProfile[];
  extraHeaders?: Record<string, string>;
  rotateHeaders?: boolean;
  rotateIpHeaders?: boolean;
  timeoutMs?: number;
  pollIntervalMs?: number;
  maxRetries?: number;
}

export interface RegisterLineAccountResult {
  session: SessionRecord;
  order: FivesimOrder;
  registration: LineRegistrationResult;
  attempts: number;
  proxyUsed: string | null;
}

export interface FivesimCombinedStatus {
  balance: FivesimBalance;
  hongKong: FivesimHongKongStatus;
}
