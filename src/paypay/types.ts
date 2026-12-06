export type PayPayHttpMethod = 'GET' | 'POST';

export interface PayPayTransportRequest {
  method: PayPayHttpMethod;
  url: string;
  headers: Record<string, string>;
  body?: string | Uint8Array;
  timeoutMs?: number;
  redirect?: 'follow' | 'manual';
}

export interface PayPayTransportResponse {
  status: number;
  headers: Record<string, string | string[]>;
  body: string;
}

export interface IPayPayTransport {
  request(req: PayPayTransportRequest): Promise<PayPayTransportResponse>;
}

export interface PayPayCookieRecord {
  name: string;
  value: string;
  domain: string;
  path: string;
}

export interface PayPaySessionState {
  version: number;
  accessToken: string | null;
  refreshToken: string | null;
  deviceUuid: string;
  clientUuid: string;
  registeredDevice: boolean;
  codeVerifier: string | null;
  cookies: PayPayCookieRecord[];
  updatedAt: number;
}

export interface PayPayLoginResult {
  status: 'logged_in' | 'requires_2fa';
  accessToken: string | null;
  refreshToken: string | null;
  deviceUuid: string;
  clientUuid: string;
}

export interface PayPayBalanceInfo {
  money: number | null;
  moneyLite: number;
  allBalance: number;
  usableBalance: number;
  points: number;
  bankBalance: number | null;
  raw: Record<string, unknown>;
}

export type PayPayLinkStatus =
  | 'PENDING'
  | 'SUCCESS'
  | 'REJECTED'
  | 'FAILED'
  | 'COMPLETED'
  | string;

export interface PayPayLinkInfo {
  linkId: string;
  orderId: string;
  chatRoomId: string;
  messageId: string;
  amount: number;
  status: PayPayLinkStatus;
  messageStatus: PayPayLinkStatus;
  moneyLite: number;
  money: number;
  hasPasscode: boolean;
  senderName: string;
  senderExternalUserId: string;
  senderIcon: string;
  raw: Record<string, unknown>;
}

export interface PayPayReceiveResult {
  linkId: string;
  orderId: string;
  amount: number;
  raw: Record<string, unknown>;
}

export interface PayPayCreateLinkResult {
  link: string;
  linkId: string;
  chatRoomId: string;
  orderId: string;
  amountJpy: number;
  raw: Record<string, unknown>;
}

export interface IAwsWafSolver {
  solveFromHtml(
    html: string,
    domain: string,
    userAgent: string,
  ): Promise<string | null>;
}

export interface IPayPayClient {
  login(phone: string, password: string): Promise<PayPayLoginResult>;
  loginAcceptUrl(authUrl: string): Promise<PayPayLoginResult>;
  getBalance(): Promise<PayPayBalanceInfo>;
  linkCheck(linkUrlOrId: string): Promise<PayPayLinkInfo>;
  linkReceive(linkUrlOrId: string, passcode?: string): Promise<PayPayReceiveResult>;
  createLink(amountJpy: number, passcode?: string): Promise<PayPayCreateLinkResult>;
  exportSession(): PayPaySessionState;
  importSession(session: PayPaySessionState): void;
}

export class PayPayError extends Error {
  readonly code: string | undefined;
  readonly backendCode: string | undefined;
  readonly raw: Record<string, unknown> | undefined;
  readonly isTransient: boolean;

  constructor(
    message: string,
    options?: {
      code?: string;
      backendCode?: string;
      raw?: Record<string, unknown>;
      isTransient?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, options?.cause !== undefined ? { cause: options.cause } : undefined);
    this.name = 'PayPayError';
    this.code = options?.code;
    this.backendCode = options?.backendCode;
    this.raw = options?.raw;
    this.isTransient = options?.isTransient ?? false;
  }
}

export class PayPayAuthError extends PayPayError {
  constructor(
    message: string,
    options?: {
      code?: string;
      backendCode?: string;
      raw?: Record<string, unknown>;
      cause?: unknown;
    },
  ) {
    super(message, { ...options, isTransient: false });
    this.name = 'PayPayAuthError';
  }
}

export class PayPayNetworkError extends PayPayError {
  constructor(
    message: string,
    options?: {
      code?: string;
      raw?: Record<string, unknown>;
      isTransient?: boolean;
      cause?: unknown;
    },
  ) {
    super(message, { ...options, isTransient: options?.isTransient ?? true });
    this.name = 'PayPayNetworkError';
  }
}

export class PayPayValidationError extends PayPayError {
  constructor(message: string) {
    super(message, { isTransient: false });
    this.name = 'PayPayValidationError';
  }
}

export class PayPayWafError extends PayPayError {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, { isTransient: true, cause: options?.cause });
    this.name = 'PayPayWafError';
  }
}

export type PayPayProductKind = 'line_account' | 'bot_permission';

export type PayPayOrderStatus =
  | 'verifying'
  | 'paid'
  | 'delivering'
  | 'completed'
  | 'failed'
  | 'refund_pending'
  | 'refunded';

export type PayPayLogAction = 'receive' | 'send' | 'refund';

export type PayPayLogStatus = 'success' | 'failed';

export type PayPaySubscriptionStatus = 'active' | 'suspended' | 'canceled';

export interface PayPayProductRecord {
  productId: string;
  name: string;
  kind: PayPayProductKind;
  priceJpy: number;
  grantRole: string | null;
  grantMaxGroups: number;
  grantDurationDays: number | null;
  discordRoleId: string | null;
  isActive: boolean;
}

export interface PayPayOrderRecord {
  orderId: string;
  buyerDiscordId: string;
  productId: string | null;
  subscriptionId: string | null;
  amountJpy: number;
  paypayLinkId: string | null;
  sessionUuid: string | null;
  privateChannelId: string | null;
  status: PayPayOrderStatus;
  createdAt: number;
  completedAt: number | null;
}

export interface PayPayLogRecord {
  logId: string;
  orderId: string | null;
  action: PayPayLogAction;
  amountJpy: number;
  paypayLink: string;
  targetDiscordId: string | null;
  actorDiscordId: string;
  status: PayPayLogStatus;
  detail: string | null;
  createdAt: number;
}

export interface PayPaySubscriptionRecord {
  subId: string;
  discordUserId: string;
  groupId: string | null;
  monthlyPriceJpy: number;
  paidTotalJpy: number;
  creditJpy: number;
  currentPeriodEnd: number;
  status: PayPaySubscriptionStatus;
}

export interface CreateCheckoutReservationInput {
  orderId: string;
  buyerDiscordId: string;
  productId: string;
  paypayLinkId: string;
  reservedUntil: number;
  now: number;
}

export type CreateCheckoutReservationResult =
  | {
      ok: true;
      order: PayPayOrderRecord;
      product: PayPayProductRecord;
      reservedSessionUuid: string | null;
    }
  | {
      ok: false;
      reason:
        | 'product_not_found'
        | 'product_inactive'
        | 'duplicate_link'
        | 'out_of_stock';
    };

export interface RollbackCheckoutReservationInput {
  orderId: string;
  sessionUuid: string | null;
  now: number;
}

export interface CompleteCheckoutOrderInput {
  orderId: string;
  buyerDiscordId: string;
  product: PayPayProductRecord;
  paypayLink: string;
  amountJpy: number;
  now: number;
}

export interface RecordPayPayLogInput {
  logId: string;
  orderId: string | null;
  action: PayPayLogAction;
  amountJpy: number;
  paypayLink: string;
  targetDiscordId: string | null;
  actorDiscordId: string;
  status: PayPayLogStatus;
  detail: string | null;
  createdAt: number;
}

export interface AcquireRefundLockInput {
  orderId: string;
  actorDiscordId: string;
  now: number;
}

export type AcquireRefundLockResult =
  | {
      ok: true;
      order: PayPayOrderRecord;
      product: PayPayProductRecord | null;
      previousStatus: PayPayOrderStatus;
    }
  | {
      ok: false;
      reason: 'order_not_found' | 'already_refunded' | 'invalid_status';
    };

export interface RollbackRefundLockInput {
  orderId: string;
  previousStatus: PayPayOrderStatus;
}

export interface FinalizeRefundInput {
  orderId: string;
  actorDiscordId: string;
  buyerDiscordId: string;
  amountJpy: number;
  paypayLink: string;
  revokePermission: boolean;
  now: number;
}

export interface CreateSubscriptionCheckoutInput {
  orderId: string;
  subId: string;
  discordUserId: string;
  paypayLinkId: string;
  now: number;
}

export type CreateSubscriptionCheckoutResult =
  | {
      ok: true;
      order: PayPayOrderRecord;
      subscription: PayPaySubscriptionRecord;
    }
  | {
      ok: false;
      reason:
        | 'subscription_not_found'
        | 'subscription_canceled'
        | 'forbidden'
        | 'duplicate_link';
    };

export interface RollbackSubscriptionCheckoutInput {
  orderId: string;
  now: number;
}

export interface CompleteSubscriptionPaymentInput {
  orderId: string;
  subId: string;
  discordUserId: string;
  amountJpy: number;
  paypayLink: string;
  newPaidTotalJpy: number;
  newCreditJpy: number;
  newCurrentPeriodEnd: number;
  newStatus: PayPaySubscriptionStatus;
  resumeBillingPausedSessions: boolean;
  now: number;
}

export interface CompleteSubscriptionPaymentResult {
  subscription: PayPaySubscriptionRecord;
  resumedSessionCount: number;
}

export interface IPayPayStore {
  createCheckoutReservation(
    input: CreateCheckoutReservationInput,
  ): Promise<CreateCheckoutReservationResult>;
  rollbackCheckoutReservation(
    input: RollbackCheckoutReservationInput,
  ): Promise<void>;
  completeCheckoutOrder(input: CompleteCheckoutOrderInput): Promise<PayPayOrderRecord>;
  recordPayPayLog(input: RecordPayPayLogInput): Promise<PayPayLogRecord>;
  acquireRefundLock(input: AcquireRefundLockInput): Promise<AcquireRefundLockResult>;
  rollbackRefundLock(input: RollbackRefundLockInput): Promise<void>;
  finalizeRefund(input: FinalizeRefundInput): Promise<PayPayOrderRecord>;
  createSubscriptionCheckout(
    input: CreateSubscriptionCheckoutInput,
  ): Promise<CreateSubscriptionCheckoutResult>;
  rollbackSubscriptionCheckout(
    input: RollbackSubscriptionCheckoutInput,
  ): Promise<void>;
  completeSubscriptionPayment(
    input: CompleteSubscriptionPaymentInput,
  ): Promise<CompleteSubscriptionPaymentResult>;
}
