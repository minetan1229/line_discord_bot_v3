import { randomUUID } from 'node:crypto';
import { validatePasscode, validatePayPayLink } from './link.js';
import {
  PayPayError,
  PayPayNetworkError,
  PayPayValidationError,
  type IPayPayClient,
  type IPayPayStore,
  type PayPayLinkInfo,
  type PayPayLogRecord,
  type PayPayOrderRecord,
  type PayPayProductRecord,
  type PayPaySubscriptionRecord,
} from './types.js';

const RESERVATION_TTL_MS = 5 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;

export interface PayPayVendingHooks {
  onPermissionGranted?: (event: {
    orderId: string;
    buyerDiscordId: string;
    product: PayPayProductRecord;
  }) => Promise<void> | void;
  onPermissionRevoked?: (event: {
    orderId: string;
    buyerDiscordId: string;
    product: PayPayProductRecord;
  }) => Promise<void> | void;
}

export interface PayPayVendingServiceOptions {
  client: IPayPayClient;
  store: IPayPayStore;
  hooks?: PayPayVendingHooks;
  now?: () => number;
  reservationTtlMs?: number;
  recheckDelayMs?: number;
}

export interface CheckoutInput {
  buyerDiscordId: string;
  productId: string;
  linkUrl: string;
  passcode?: string;
}

export type CheckoutResult =
  | {
      ok: true;
      order: PayPayOrderRecord;
      product: PayPayProductRecord;
      reservedSessionUuid: string | null;
      recoveredFromTransientError: boolean;
    }
  | {
      ok: false;
      reason:
        | 'invalid_link'
        | 'invalid_passcode'
        | 'product_not_found'
        | 'product_inactive'
        | 'duplicate_link'
        | 'out_of_stock'
        | 'link_not_pending'
        | 'amount_mismatch'
        | 'receive_failed';
      message: string;
      orderId?: string;
      expectedAmountJpy?: number;
      actualAmountJpy?: number;
    };

export interface SendLinkInput {
  actorDiscordId: string;
  amountJpy: number;
  passcode?: string;
  targetDiscordId?: string | null;
}

export type SendLinkResult =
  | {
      ok: true;
      link: string;
      linkId: string;
      orderId: string;
      chatRoomId: string;
      log: PayPayLogRecord;
    }
  | {
      ok: false;
      reason: 'validation_error' | 'paypay_error';
      message: string;
      log?: PayPayLogRecord;
    };

export interface RefundOrderInput {
  orderId: string;
  actorDiscordId: string;
  amountJpy?: number;
  passcode?: string;
}

export type RefundOrderResult =
  | {
      ok: true;
      order: PayPayOrderRecord;
      refundLink: string;
      amountJpy: number;
      permissionRevoked: boolean;
    }
  | {
      ok: false;
      reason:
        | 'order_not_found'
        | 'already_refunded'
        | 'invalid_status'
        | 'validation_error'
        | 'insufficient_balance'
        | 'paypay_error';
      message: string;
    };

export interface PaySubscriptionInput {
  subId: string;
  discordUserId: string;
  linkUrl: string;
  passcode?: string;
}

export type PaySubscriptionResult =
  | {
      ok: true;
      subscription: PayPaySubscriptionRecord;
      amountJpy: number;
      extendedPeriods: number;
      resumedSessionCount: number;
      recoveredFromTransientError: boolean;
    }
  | {
      ok: false;
      reason:
        | 'invalid_link'
        | 'invalid_passcode'
        | 'subscription_not_found'
        | 'subscription_canceled'
        | 'forbidden'
        | 'duplicate_link'
        | 'link_not_pending'
        | 'invalid_amount'
        | 'receive_failed';
      message: string;
      orderId?: string;
    };

function isCompletedLinkStatus(status: string): boolean {
  return status === 'SUCCESS' || status === 'COMPLETED';
}

function isInsufficientBalanceError(error: unknown): boolean {
  if (!(error instanceof PayPayError)) {
    return false;
  }
  return error.code === 'S1005' || error.code === 'S2205';
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export class PayPayVendingService {
  private readonly client: IPayPayClient;
  private readonly store: IPayPayStore;
  private readonly hooks?: PayPayVendingHooks;
  private readonly now: () => number;
  private readonly reservationTtlMs: number;
  private readonly recheckDelayMs: number;

  constructor(options: PayPayVendingServiceOptions) {
    this.client = options.client;
    this.store = options.store;
    this.hooks = options.hooks;
    this.now = options.now ?? (() => Date.now());
    this.reservationTtlMs = options.reservationTtlMs ?? RESERVATION_TTL_MS;
    this.recheckDelayMs = options.recheckDelayMs ?? 0;
  }

  async checkout(input: CheckoutInput): Promise<CheckoutResult> {
    let linkId: string;
    let canonicalUrl: string;
    try {
      const validated = validatePayPayLink(input.linkUrl);
      linkId = validated.linkId;
      canonicalUrl = validated.canonicalUrl;
    } catch (error) {
      return {
        ok: false,
        reason: 'invalid_link',
        message: formatErrorMessage(error),
      };
    }

    let passcode: string | undefined;
    try {
      passcode = validatePasscode(input.passcode);
    } catch (error) {
      return {
        ok: false,
        reason: 'invalid_passcode',
        message: formatErrorMessage(error),
      };
    }

    const now = this.now();
    const orderId = randomUUID();
    const reservation = await this.store.createCheckoutReservation({
      orderId,
      buyerDiscordId: input.buyerDiscordId,
      productId: input.productId,
      paypayLinkId: linkId,
      reservedUntil: now + this.reservationTtlMs,
      now,
    });

    if (!reservation.ok) {
      return {
        ok: false,
        reason: reservation.reason,
        message: `Checkout reservation rejected: ${reservation.reason}`,
      };
    }

    const { product, reservedSessionUuid } = reservation;

    try {
      const linkInfo = await this.client.linkCheck(canonicalUrl);
      if (linkInfo.status !== 'PENDING') {
        await this.failCheckout(
          orderId,
          reservedSessionUuid,
          input.buyerDiscordId,
          product.priceJpy,
          canonicalUrl,
          `link_not_pending:${linkInfo.status}`,
        );
        return {
          ok: false,
          reason: 'link_not_pending',
          message: `PayPay link is not pending (status=${linkInfo.status})`,
          orderId,
        };
      }

      if (linkInfo.amount !== product.priceJpy) {
        await this.failCheckout(
          orderId,
          reservedSessionUuid,
          input.buyerDiscordId,
          product.priceJpy,
          canonicalUrl,
          `amount_mismatch:expected=${product.priceJpy},actual=${linkInfo.amount}`,
        );
        return {
          ok: false,
          reason: 'amount_mismatch',
          message: `Amount mismatch: expected ${product.priceJpy} JPY, got ${linkInfo.amount} JPY`,
          orderId,
          expectedAmountJpy: product.priceJpy,
          actualAmountJpy: linkInfo.amount,
        };
      }

      const receiveOutcome = await this.receiveWithTransientRecovery(
        canonicalUrl,
        passcode,
        product.priceJpy,
      );

      const completedOrder = await this.store.completeCheckoutOrder({
        orderId,
        buyerDiscordId: input.buyerDiscordId,
        product,
        paypayLink: canonicalUrl,
        amountJpy: product.priceJpy,
        now: this.now(),
      });

      if (product.kind === 'bot_permission' && this.hooks?.onPermissionGranted) {
        await this.hooks.onPermissionGranted({
          orderId,
          buyerDiscordId: input.buyerDiscordId,
          product,
        });
      }

      return {
        ok: true,
        order: completedOrder,
        product,
        reservedSessionUuid,
        recoveredFromTransientError: receiveOutcome.recovered,
      };
    } catch (error) {
      const detail = formatErrorMessage(error);
      await this.failCheckout(
        orderId,
        reservedSessionUuid,
        input.buyerDiscordId,
        product.priceJpy,
        canonicalUrl,
        detail,
      );
      return {
        ok: false,
        reason: 'receive_failed',
        message: detail,
        orderId,
      };
    }
  }

  async sendLink(input: SendLinkInput): Promise<SendLinkResult> {
    let passcode: string | undefined;
    try {
      if (!Number.isInteger(input.amountJpy) || input.amountJpy <= 0) {
        throw new PayPayValidationError('amountJpy must be a positive integer');
      }
      passcode = validatePasscode(input.passcode);
    } catch (error) {
      return {
        ok: false,
        reason: 'validation_error',
        message: formatErrorMessage(error),
      };
    }

    try {
      const created = await this.client.createLink(input.amountJpy, passcode);
      const log = await this.store.recordPayPayLog({
        logId: randomUUID(),
        orderId: null,
        action: 'send',
        amountJpy: input.amountJpy,
        paypayLink: created.link,
        targetDiscordId: input.targetDiscordId ?? null,
        actorDiscordId: input.actorDiscordId,
        status: 'success',
        detail: null,
        createdAt: this.now(),
      });
      return {
        ok: true,
        link: created.link,
        linkId: created.linkId,
        orderId: created.orderId,
        chatRoomId: created.chatRoomId,
        log,
      };
    } catch (error) {
      const detail = formatErrorMessage(error);
      const log = await this.store.recordPayPayLog({
        logId: randomUUID(),
        orderId: null,
        action: 'send',
        amountJpy: input.amountJpy,
        paypayLink: '',
        targetDiscordId: input.targetDiscordId ?? null,
        actorDiscordId: input.actorDiscordId,
        status: 'failed',
        detail,
        createdAt: this.now(),
      });
      return {
        ok: false,
        reason: 'paypay_error',
        message: detail,
        log,
      };
    }
  }

  async refundOrder(input: RefundOrderInput): Promise<RefundOrderResult> {
    let passcode: string | undefined;
    try {
      passcode = validatePasscode(input.passcode);
    } catch (error) {
      return {
        ok: false,
        reason: 'validation_error',
        message: formatErrorMessage(error),
      };
    }

    const lock = await this.store.acquireRefundLock({
      orderId: input.orderId,
      actorDiscordId: input.actorDiscordId,
      now: this.now(),
    });
    if (!lock.ok) {
      return {
        ok: false,
        reason: lock.reason,
        message: `Cannot refund order ${input.orderId}: ${lock.reason}`,
      };
    }

    const refundAmountJpy = input.amountJpy ?? lock.order.amountJpy;
    if (
      !Number.isInteger(refundAmountJpy) ||
      refundAmountJpy <= 0 ||
      refundAmountJpy > lock.order.amountJpy
    ) {
      await this.store.rollbackRefundLock({
        orderId: lock.order.orderId,
        previousStatus: lock.previousStatus,
      });
      return {
        ok: false,
        reason: 'validation_error',
        message: `Refund amount ${refundAmountJpy} exceeds or invalid for order amount ${lock.order.amountJpy}`,
      };
    }

    try {
      const created = await this.client.createLink(refundAmountJpy, passcode);
      const revokePermission = lock.product?.kind === 'bot_permission';
      const updatedOrder = await this.store.finalizeRefund({
        orderId: lock.order.orderId,
        actorDiscordId: input.actorDiscordId,
        buyerDiscordId: lock.order.buyerDiscordId,
        amountJpy: refundAmountJpy,
        paypayLink: created.link,
        revokePermission,
        now: this.now(),
      });

      if (revokePermission && lock.product && this.hooks?.onPermissionRevoked) {
        await this.hooks.onPermissionRevoked({
          orderId: lock.order.orderId,
          buyerDiscordId: lock.order.buyerDiscordId,
          product: lock.product,
        });
      }

      return {
        ok: true,
        order: updatedOrder,
        refundLink: created.link,
        amountJpy: refundAmountJpy,
        permissionRevoked: revokePermission,
      };
    } catch (error) {
      await this.store.rollbackRefundLock({
        orderId: lock.order.orderId,
        previousStatus: lock.previousStatus,
      });
      const detail = formatErrorMessage(error);
      await this.store.recordPayPayLog({
        logId: randomUUID(),
        orderId: lock.order.orderId,
        action: 'refund',
        amountJpy: refundAmountJpy,
        paypayLink: '',
        targetDiscordId: lock.order.buyerDiscordId,
        actorDiscordId: input.actorDiscordId,
        status: 'failed',
        detail,
        createdAt: this.now(),
      });

      return {
        ok: false,
        reason: isInsufficientBalanceError(error) ? 'insufficient_balance' : 'paypay_error',
        message: detail,
      };
    }
  }

  async paySubscription(input: PaySubscriptionInput): Promise<PaySubscriptionResult> {
    let linkId: string;
    let canonicalUrl: string;
    try {
      const validated = validatePayPayLink(input.linkUrl);
      linkId = validated.linkId;
      canonicalUrl = validated.canonicalUrl;
    } catch (error) {
      return {
        ok: false,
        reason: 'invalid_link',
        message: formatErrorMessage(error),
      };
    }

    let passcode: string | undefined;
    try {
      passcode = validatePasscode(input.passcode);
    } catch (error) {
      return {
        ok: false,
        reason: 'invalid_passcode',
        message: formatErrorMessage(error),
      };
    }

    const orderId = randomUUID();
    const startNow = this.now();
    const checkout = await this.store.createSubscriptionCheckout({
      orderId,
      subId: input.subId,
      discordUserId: input.discordUserId,
      paypayLinkId: linkId,
      now: startNow,
    });
    if (!checkout.ok) {
      return {
        ok: false,
        reason: checkout.reason,
        message: `Subscription checkout rejected: ${checkout.reason}`,
      };
    }

    const sub = checkout.subscription;
    let receivedAmountJpy = 0;

    try {
      const linkInfo = await this.client.linkCheck(canonicalUrl);
      if (linkInfo.status !== 'PENDING') {
        await this.failSubscriptionCheckout(
          orderId,
          input.discordUserId,
          0,
          canonicalUrl,
          `link_not_pending:${linkInfo.status}`,
        );
        return {
          ok: false,
          reason: 'link_not_pending',
          message: `PayPay link is not pending (status=${linkInfo.status})`,
          orderId,
        };
      }

      if (!Number.isInteger(linkInfo.amount) || linkInfo.amount <= 0) {
        await this.failSubscriptionCheckout(
          orderId,
          input.discordUserId,
          linkInfo.amount,
          canonicalUrl,
          `invalid_amount:${linkInfo.amount}`,
        );
        return {
          ok: false,
          reason: 'invalid_amount',
          message: `Invalid PayPay link amount: ${linkInfo.amount}`,
          orderId,
        };
      }

      receivedAmountJpy = linkInfo.amount;
      const receiveOutcome = await this.receiveWithTransientRecovery(
        canonicalUrl,
        passcode,
        receivedAmountJpy,
      );

      const completionNow = this.now();
      const newPaidTotalJpy = sub.paidTotalJpy + receivedAmountJpy;
      const totalCredit = sub.creditJpy + receivedAmountJpy;
      const extendedPeriods = Math.floor(totalCredit / sub.monthlyPriceJpy);
      const newCreditJpy = totalCredit % sub.monthlyPriceJpy;
      const extensionMs = extendedPeriods * THIRTY_DAYS_MS;

      let newCurrentPeriodEnd = sub.currentPeriodEnd;
      let newStatus = sub.status;
      let resumeBillingPausedSessions = false;

      if (extendedPeriods > 0) {
        if (sub.status === 'suspended') {
          newCurrentPeriodEnd = completionNow + extensionMs;
          newStatus = 'active';
          resumeBillingPausedSessions = true;
        } else {
          newCurrentPeriodEnd = sub.currentPeriodEnd + extensionMs;
        }
      }

      const result = await this.store.completeSubscriptionPayment({
        orderId,
        subId: sub.subId,
        discordUserId: input.discordUserId,
        amountJpy: receivedAmountJpy,
        paypayLink: canonicalUrl,
        newPaidTotalJpy,
        newCreditJpy,
        newCurrentPeriodEnd,
        newStatus,
        resumeBillingPausedSessions,
        now: completionNow,
      });

      return {
        ok: true,
        subscription: result.subscription,
        amountJpy: receivedAmountJpy,
        extendedPeriods,
        resumedSessionCount: result.resumedSessionCount,
        recoveredFromTransientError: receiveOutcome.recovered,
      };
    } catch (error) {
      const detail = formatErrorMessage(error);
      await this.failSubscriptionCheckout(
        orderId,
        input.discordUserId,
        receivedAmountJpy,
        canonicalUrl,
        detail,
      );
      return {
        ok: false,
        reason: 'receive_failed',
        message: detail,
        orderId,
      };
    }
  }

  private async receiveWithTransientRecovery(
    canonicalUrl: string,
    passcode: string | undefined,
    expectedAmountJpy: number,
  ): Promise<{ recovered: boolean }> {
    try {
      await this.client.linkReceive(canonicalUrl, passcode);
      return { recovered: false };
    } catch (error) {
      const isTransient =
        error instanceof PayPayNetworkError ||
        (error instanceof PayPayError && error.isTransient);
      if (!isTransient) {
        throw error;
      }

      if (this.recheckDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, this.recheckDelayMs));
      }

      const recheck: PayPayLinkInfo = await this.client.linkCheck(canonicalUrl);
      if (
        isCompletedLinkStatus(recheck.status) &&
        recheck.amount === expectedAmountJpy
      ) {
        return { recovered: true };
      }

      if (recheck.status === 'PENDING' && recheck.amount === expectedAmountJpy) {
        await this.client.linkReceive(canonicalUrl, passcode);
        return { recovered: true };
      }

      throw error;
    }
  }

  private async failCheckout(
    orderId: string,
    sessionUuid: string | null,
    buyerDiscordId: string,
    amountJpy: number,
    paypayLink: string,
    detail: string,
  ): Promise<void> {
    await this.store.rollbackCheckoutReservation({
      orderId,
      sessionUuid,
      now: this.now(),
    });
    await this.store.recordPayPayLog({
      logId: randomUUID(),
      orderId,
      action: 'receive',
      amountJpy,
      paypayLink,
      targetDiscordId: buyerDiscordId,
      actorDiscordId: buyerDiscordId,
      status: 'failed',
      detail,
      createdAt: this.now(),
    });
  }

  private async failSubscriptionCheckout(
    orderId: string,
    discordUserId: string,
    amountJpy: number,
    paypayLink: string,
    detail: string,
  ): Promise<void> {
    await this.store.rollbackSubscriptionCheckout({
      orderId,
      now: this.now(),
    });
    await this.store.recordPayPayLog({
      logId: randomUUID(),
      orderId,
      action: 'receive',
      amountJpy,
      paypayLink,
      targetDiscordId: discordUserId,
      actorDiscordId: discordUserId,
      status: 'failed',
      detail,
      createdAt: this.now(),
    });
  }
}
