import type {
  AuditLogsRepository,
  OrderRecord,
  OrdersRepository,
  PayPayLogRecord as DbPayPayLogRecord,
  PayPayLogsRepository,
  PermissionRole,
  PermissionsRepository,
  ProductRecord,
  ProductsRepository,
  SubscriptionRecord,
  SubscriptionsRepository,
} from '../db/index.js';
import type {
  AcquireRefundLockInput,
  AcquireRefundLockResult,
  CompleteCheckoutOrderInput,
  CompleteSubscriptionPaymentInput,
  CompleteSubscriptionPaymentResult,
  CreateCheckoutReservationInput,
  CreateCheckoutReservationResult,
  CreateSubscriptionCheckoutInput,
  CreateSubscriptionCheckoutResult,
  FinalizeRefundInput,
  IPayPayStore,
  PayPayLogRecord,
  PayPayOrderRecord,
  PayPayProductRecord,
  PayPaySubscriptionRecord,
  RecordPayPayLogInput,
  RollbackCheckoutReservationInput,
  RollbackRefundLockInput,
  RollbackSubscriptionCheckoutInput,
} from '../paypay/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;

export interface SqlitePayPayStoreDeps {
  ordersRepo: OrdersRepository;
  productsRepo: ProductsRepository;
  permissionsRepo: PermissionsRepository;
  paypayLogsRepo: PayPayLogsRepository;
  subscriptionsRepo: SubscriptionsRepository;
  auditLogsRepo: AuditLogsRepository;
  runInTransaction?: <T>(fn: () => T) => T;
}

function toPayPayProduct(row: ProductRecord): PayPayProductRecord {
  return {
    productId: row.product_id,
    name: row.name,
    kind: row.kind,
    priceJpy: row.price_jpy,
    grantRole: row.grant_role,
    grantMaxGroups: row.grant_max_groups,
    grantDurationDays: row.grant_duration_days,
    discordRoleId: row.discord_role_id,
    isActive: row.is_active === 1,
  };
}

function toPayPayOrder(row: OrderRecord): PayPayOrderRecord {
  return {
    orderId: row.order_id,
    buyerDiscordId: row.buyer_discord_id,
    productId: row.product_id,
    subscriptionId: row.subscription_id,
    amountJpy: row.amount_jpy,
    paypayLinkId: row.paypay_link_id,
    sessionUuid: row.session_uuid,
    privateChannelId: row.private_channel_id,
    status: row.status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
  };
}

function toPayPayLog(row: DbPayPayLogRecord): PayPayLogRecord {
  return {
    logId: row.log_id,
    orderId: row.order_id,
    action: row.action,
    amountJpy: row.amount_jpy,
    paypayLink: row.paypay_link,
    targetDiscordId: row.target_discord_id,
    actorDiscordId: row.actor_discord_id,
    status: row.status,
    detail: row.detail,
    createdAt: row.created_at,
  };
}

function toPayPaySubscription(row: SubscriptionRecord): PayPaySubscriptionRecord {
  return {
    subId: row.sub_id,
    discordUserId: row.discord_user_id,
    groupId: row.group_id,
    monthlyPriceJpy: row.monthly_price_jpy,
    paidTotalJpy: row.paid_total_jpy,
    creditJpy: row.credit_jpy,
    currentPeriodEnd: row.current_period_end,
    status: row.status,
  };
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!(err instanceof Error)) {
    return false;
  }
  return /UNIQUE constraint failed/i.test(err.message);
}

export class SqlitePayPayStore implements IPayPayStore {
  private readonly ordersRepo: OrdersRepository;
  private readonly productsRepo: ProductsRepository;
  private readonly permissionsRepo: PermissionsRepository;
  private readonly paypayLogsRepo: PayPayLogsRepository;
  private readonly subscriptionsRepo: SubscriptionsRepository;
  private readonly auditLogsRepo: AuditLogsRepository;
  private readonly runInTx: <T>(fn: () => T) => T;

  constructor(deps: SqlitePayPayStoreDeps) {
    this.ordersRepo = deps.ordersRepo;
    this.productsRepo = deps.productsRepo;
    this.permissionsRepo = deps.permissionsRepo;
    this.paypayLogsRepo = deps.paypayLogsRepo;
    this.subscriptionsRepo = deps.subscriptionsRepo;
    this.auditLogsRepo = deps.auditLogsRepo;
    this.runInTx = deps.runInTransaction ?? ((fn) => fn());
  }

  async createCheckoutReservation(
    input: CreateCheckoutReservationInput,
  ): Promise<CreateCheckoutReservationResult> {
    return this.runInTx((): CreateCheckoutReservationResult => {
      const product = this.productsRepo.getProduct(input.productId);
      if (!product) {
        return { ok: false, reason: 'product_not_found' };
      }
      if (product.is_active !== 1) {
        return { ok: false, reason: 'product_inactive' };
      }

      const existingOrder = this.ordersRepo.getOrderByPayPayLinkId(input.paypayLinkId);
      if (existingOrder) {
        return { ok: false, reason: 'duplicate_link' };
      }

      try {
        const created = this.ordersRepo.createOrderWithStockReservation({
          orderId: input.orderId,
          buyerDiscordId: input.buyerDiscordId,
          productId: product.product_id,
          amountJpy: product.price_jpy,
          paypayLinkId: input.paypayLinkId,
          kind: product.kind,
          reserveTtlMs: Math.max(1_000, input.reservedUntil - input.now),
          now: input.now,
        });

        return {
          ok: true,
          order: toPayPayOrder(created.order),
          product: toPayPayProduct(product),
          reservedSessionUuid: created.session?.uuid ?? null,
        };
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          return { ok: false, reason: 'duplicate_link' };
        }
        if (err instanceof Error && /No available stock sessions/i.test(err.message)) {
          return { ok: false, reason: 'out_of_stock' };
        }
        throw err;
      }
    });
  }

  async rollbackCheckoutReservation(input: RollbackCheckoutReservationInput): Promise<void> {
    this.runInTx(() => {
      this.ordersRepo.rollbackFailedOrder(input.orderId);
    });
  }

  async completeCheckoutOrder(input: CompleteCheckoutOrderInput): Promise<PayPayOrderRecord> {
    return this.runInTx(() => {
      let updatedOrder: OrderRecord | null;

      if (input.product.kind === 'bot_permission') {
        const existingPerm = this.permissionsRepo.getPermission(input.buyerDiscordId);
        const targetRole: PermissionRole =
          existingPerm?.role === 'admin'
            ? 'admin'
            : ((input.product.grantRole as PermissionRole | null) ?? 'bot_ob');
        const nextMaxGroups =
          existingPerm && existingPerm.role === 'bot_ob'
            ? existingPerm.max_groups + input.product.grantMaxGroups
            : input.product.grantMaxGroups;
        const durationMs =
          input.product.grantDurationDays !== null
            ? input.product.grantDurationDays * DAY_MS
            : null;
        const baseExpires =
          existingPerm?.expires_at !== null &&
          existingPerm?.expires_at !== undefined &&
          existingPerm.expires_at > input.now
            ? existingPerm.expires_at
            : input.now;
        const nextExpiresAt =
          targetRole === 'admin' || durationMs === null ? null : baseExpires + durationMs;

        this.permissionsRepo.grantPermission({
          discordUserId: input.buyerDiscordId,
          role: targetRole,
          maxGroups: nextMaxGroups,
          expiresAt: nextExpiresAt,
          grantedBy: `paypay:${input.orderId}`,
          now: input.now,
        });

        updatedOrder = this.ordersRepo.completeOrder(input.orderId, input.now);
      } else {
        updatedOrder = this.ordersRepo.markOrderDelivering(input.orderId);
      }

      if (!updatedOrder) {
        throw new Error(`Order not found during completion: ${input.orderId}`);
      }

      this.paypayLogsRepo.recordLog({
        orderId: input.orderId,
        action: 'receive',
        amountJpy: input.amountJpy,
        paypayLink: input.paypayLink,
        targetDiscordId: input.buyerDiscordId,
        actorDiscordId: input.buyerDiscordId,
        status: 'success',
        detail: `product=${input.product.productId}`,
        createdAt: input.now,
      });

      this.auditLogsRepo.record({
        category: 'purchase',
        event: 'order_paid',
        actorDiscordId: input.buyerDiscordId,
        targetId: input.orderId,
        summary: `Order ${input.orderId} paid (${input.amountJpy} JPY, ${input.product.kind})`,
        meta: {
          productId: input.product.productId,
          kind: input.product.kind,
          amountJpy: input.amountJpy,
        },
        createdAt: input.now,
      });

      return toPayPayOrder(updatedOrder);
    });
  }

  async recordPayPayLog(input: RecordPayPayLogInput): Promise<PayPayLogRecord> {
    const row = this.paypayLogsRepo.recordLog({
      logId: input.logId,
      orderId: input.orderId,
      action: input.action,
      amountJpy: input.amountJpy,
      paypayLink: input.paypayLink,
      targetDiscordId: input.targetDiscordId,
      actorDiscordId: input.actorDiscordId,
      status: input.status,
      detail: input.detail,
      createdAt: input.createdAt,
    });
    return toPayPayLog(row);
  }

  async acquireRefundLock(input: AcquireRefundLockInput): Promise<AcquireRefundLockResult> {
    return this.runInTx((): AcquireRefundLockResult => {
      const lock = this.ordersRepo.lockOrderForRefund(input.orderId);
      if (!lock.order) {
        return { ok: false, reason: 'order_not_found' };
      }
      if (!lock.locked) {
        return {
          ok: false,
          reason: lock.previousStatus === 'refunded' ? 'already_refunded' : 'invalid_status',
        };
      }

      const previousStatus = lock.previousStatus;
      if (
        previousStatus === null ||
        previousStatus === 'verifying' ||
        previousStatus === 'failed'
      ) {
        if (previousStatus !== null) {
          this.ordersRepo.rollbackRefundLock(input.orderId, previousStatus);
        }
        return { ok: false, reason: 'invalid_status' };
      }

      const product = lock.order.product_id
        ? this.productsRepo.getProduct(lock.order.product_id)
        : null;

      return {
        ok: true,
        order: toPayPayOrder(lock.order),
        product: product ? toPayPayProduct(product) : null,
        previousStatus,
      };
    });
  }

  async rollbackRefundLock(input: RollbackRefundLockInput): Promise<void> {
    this.runInTx(() => {
      this.ordersRepo.rollbackRefundLock(input.orderId, input.previousStatus);
    });
  }

  async finalizeRefund(input: FinalizeRefundInput): Promise<PayPayOrderRecord> {
    return this.runInTx(() => {
      const updated = this.ordersRepo.markOrderRefunded(input.orderId, input.now);
      if (!updated) {
        throw new Error(`Order not found during refund finalization: ${input.orderId}`);
      }

      if (input.revokePermission) {
        const perm = this.permissionsRepo.getPermission(input.buyerDiscordId);
        if (perm && perm.role !== 'admin') {
          this.permissionsRepo.revokePermission(input.buyerDiscordId);
        }
      }

      this.paypayLogsRepo.recordLog({
        orderId: input.orderId,
        action: 'refund',
        amountJpy: input.amountJpy,
        paypayLink: input.paypayLink,
        targetDiscordId: input.buyerDiscordId,
        actorDiscordId: input.actorDiscordId,
        status: 'success',
        detail: input.revokePermission ? 'permission_revoked' : null,
        createdAt: input.now,
      });

      this.auditLogsRepo.record({
        category: 'paypay',
        event: 'order_refunded',
        actorDiscordId: input.actorDiscordId,
        targetId: input.orderId,
        summary: `Refunded order ${input.orderId} (${input.amountJpy} JPY)`,
        meta: {
          buyerDiscordId: input.buyerDiscordId,
          amountJpy: input.amountJpy,
          revokePermission: input.revokePermission,
        },
        createdAt: input.now,
      });

      return toPayPayOrder(updated);
    });
  }

  async createSubscriptionCheckout(
    input: CreateSubscriptionCheckoutInput,
  ): Promise<CreateSubscriptionCheckoutResult> {
    return this.runInTx((): CreateSubscriptionCheckoutResult => {
      const sub = this.subscriptionsRepo.getSubscription(input.subId);
      if (!sub) {
        return { ok: false, reason: 'subscription_not_found' };
      }
      if (sub.status === 'canceled') {
        return { ok: false, reason: 'subscription_canceled' };
      }
      if (sub.discord_user_id !== input.discordUserId) {
        return { ok: false, reason: 'forbidden' };
      }

      const existing = this.ordersRepo.getOrderByPayPayLinkId(input.paypayLinkId);
      if (existing) {
        return { ok: false, reason: 'duplicate_link' };
      }

      try {
        const created = this.ordersRepo.createOrderWithStockReservation({
          orderId: input.orderId,
          buyerDiscordId: input.discordUserId,
          productId: null,
          subscriptionId: sub.sub_id,
          amountJpy: sub.monthly_price_jpy,
          paypayLinkId: input.paypayLinkId,
          now: input.now,
        });

        return {
          ok: true,
          order: toPayPayOrder(created.order),
          subscription: toPayPaySubscription(sub),
        };
      } catch (err) {
        if (isUniqueConstraintError(err)) {
          return { ok: false, reason: 'duplicate_link' };
        }
        throw err;
      }
    });
  }

  async rollbackSubscriptionCheckout(input: RollbackSubscriptionCheckoutInput): Promise<void> {
    this.runInTx(() => {
      this.ordersRepo.rollbackFailedOrder(input.orderId);
    });
  }

  async completeSubscriptionPayment(
    input: CompleteSubscriptionPaymentInput,
  ): Promise<CompleteSubscriptionPaymentResult> {
    return this.runInTx(() => {
      const creditResult = this.subscriptionsRepo.creditPayment(
        input.subId,
        input.amountJpy,
        input.now,
      );

      this.ordersRepo.completeOrder(input.orderId, input.now);

      this.paypayLogsRepo.recordLog({
        orderId: input.orderId,
        action: 'receive',
        amountJpy: input.amountJpy,
        paypayLink: input.paypayLink,
        targetDiscordId: input.discordUserId,
        actorDiscordId: input.discordUserId,
        status: 'success',
        detail: `subscription=${input.subId},blocks=${creditResult.blocksAdded}`,
        createdAt: input.now,
      });

      this.auditLogsRepo.record({
        category: 'subscription',
        event: 'subscription_paid',
        actorDiscordId: input.discordUserId,
        targetId: input.subId,
        summary: `Subscription ${input.subId} credited ${input.amountJpy} JPY (blocks=${creditResult.blocksAdded})`,
        meta: {
          orderId: input.orderId,
          amountJpy: input.amountJpy,
          blocksAdded: creditResult.blocksAdded,
          resumedSessionCount: creditResult.resumedSessionCount,
        },
        createdAt: input.now,
      });

      return {
        subscription: toPayPaySubscription(creditResult.subscription),
        resumedSessionCount: creditResult.resumedSessionCount,
      };
    });
  }
}
