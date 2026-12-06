import { describe, expect, it, vi } from 'vitest';
import {
  PayPayError,
  PayPayNetworkError,
  PayPayVendingService,
  type AcquireRefundLockInput,
  type AcquireRefundLockResult,
  type CompleteCheckoutOrderInput,
  type CompleteSubscriptionPaymentInput,
  type CompleteSubscriptionPaymentResult,
  type CreateCheckoutReservationInput,
  type CreateCheckoutReservationResult,
  type CreateSubscriptionCheckoutInput,
  type CreateSubscriptionCheckoutResult,
  type FinalizeRefundInput,
  type IPayPayClient,
  type IPayPayStore,
  type PayPayBalanceInfo,
  type PayPayCreateLinkResult,
  type PayPayLinkInfo,
  type PayPayLogRecord,
  type PayPayLoginResult,
  type PayPayOrderRecord,
  type PayPayOrderStatus,
  type PayPayProductRecord,
  type PayPayReceiveResult,
  type PayPaySessionState,
  type PayPaySubscriptionRecord,
  type RecordPayPayLogInput,
  type RollbackCheckoutReservationInput,
  type RollbackRefundLockInput,
  type RollbackSubscriptionCheckoutInput,
} from '../../src/paypay/index.js';

interface MemorySessionRecord {
  uuid: string;
  purpose: 'stock' | 'managed';
  status: 'stock' | 'reserved' | 'sold' | 'active' | 'sleep';
  pausedReason: 'manual' | 'billing' | null;
  reservedUntil: number | null;
  ownerDiscordId: string | null;
  groupId: string | null;
}

interface MemoryPermissionRecord {
  discordUserId: string;
  role: string;
  maxGroups: number;
  expiresAt: number | null;
  grantedBy: string | null;
}

class InMemoryPayPayStore implements IPayPayStore {
  readonly products = new Map<string, PayPayProductRecord>();
  readonly sessions = new Map<string, MemorySessionRecord>();
  readonly orders = new Map<string, PayPayOrderRecord>();
  readonly logs: PayPayLogRecord[] = [];
  readonly permissions = new Map<string, MemoryPermissionRecord>();
  readonly subscriptions = new Map<string, PayPaySubscriptionRecord>();
  private readonly refundLocks = new Set<string>();

  async createCheckoutReservation(
    input: CreateCheckoutReservationInput,
  ): Promise<CreateCheckoutReservationResult> {
    const product = this.products.get(input.productId);
    if (!product) {
      return { ok: false, reason: 'product_not_found' };
    }
    if (!product.isActive) {
      return { ok: false, reason: 'product_inactive' };
    }

    for (const existing of this.orders.values()) {
      if (existing.paypayLinkId === input.paypayLinkId) {
        return { ok: false, reason: 'duplicate_link' };
      }
    }

    let reservedSessionUuid: string | null = null;
    if (product.kind === 'line_account') {
      const candidate = Array.from(this.sessions.values()).find(
        (s) =>
          s.groupId === null &&
          s.purpose === 'stock' &&
          s.status === 'stock' &&
          s.ownerDiscordId === null,
      );
      if (!candidate) {
        return { ok: false, reason: 'out_of_stock' };
      }
      candidate.status = 'reserved';
      candidate.reservedUntil = input.reservedUntil;
      reservedSessionUuid = candidate.uuid;
    }

    const order: PayPayOrderRecord = {
      orderId: input.orderId,
      buyerDiscordId: input.buyerDiscordId,
      productId: product.productId,
      subscriptionId: null,
      amountJpy: product.priceJpy,
      paypayLinkId: input.paypayLinkId,
      sessionUuid: reservedSessionUuid,
      privateChannelId: null,
      status: 'verifying',
      createdAt: input.now,
      completedAt: null,
    };
    this.orders.set(order.orderId, order);

    return { ok: true, order, product, reservedSessionUuid };
  }

  async rollbackCheckoutReservation(
    input: RollbackCheckoutReservationInput,
  ): Promise<void> {
    const order = this.orders.get(input.orderId);
    if (order) {
      order.status = 'failed';
    }
    if (input.sessionUuid) {
      const session = this.sessions.get(input.sessionUuid);
      if (session && session.status === 'reserved') {
        session.status = 'stock';
        session.reservedUntil = null;
      }
    }
  }

  async completeCheckoutOrder(
    input: CompleteCheckoutOrderInput,
  ): Promise<PayPayOrderRecord> {
    const order = this.orders.get(input.orderId);
    if (!order) {
      throw new Error(`Missing order ${input.orderId}`);
    }

    if (input.product.kind === 'line_account') {
      order.status = 'delivering';
    } else {
      order.status = 'completed';
      order.completedAt = input.now;
      const expiresAt =
        input.product.grantDurationDays !== null
          ? input.now + input.product.grantDurationDays * 24 * 60 * 60 * 1000
          : null;
      this.permissions.set(input.buyerDiscordId, {
        discordUserId: input.buyerDiscordId,
        role: input.product.grantRole ?? 'bot_ob',
        maxGroups: input.product.grantMaxGroups,
        expiresAt,
        grantedBy: `paypay:${input.orderId}`,
      });
    }

    this.logs.push({
      logId: `log-${this.logs.length + 1}`,
      orderId: input.orderId,
      action: 'receive',
      amountJpy: input.amountJpy,
      paypayLink: input.paypayLink,
      targetDiscordId: input.buyerDiscordId,
      actorDiscordId: input.buyerDiscordId,
      status: 'success',
      detail: null,
      createdAt: input.now,
    });

    return { ...order };
  }

  async recordPayPayLog(input: RecordPayPayLogInput): Promise<PayPayLogRecord> {
    const record: PayPayLogRecord = { ...input };
    this.logs.push(record);
    return record;
  }

  async acquireRefundLock(
    input: AcquireRefundLockInput,
  ): Promise<AcquireRefundLockResult> {
    const order = this.orders.get(input.orderId);
    if (!order) {
      return { ok: false, reason: 'order_not_found' };
    }
    if (order.status === 'refunded' || this.refundLocks.has(order.orderId)) {
      return { ok: false, reason: 'already_refunded' };
    }
    const refundable: PayPayOrderStatus[] = ['paid', 'delivering', 'completed', 'refund_pending'];
    if (!refundable.includes(order.status)) {
      return { ok: false, reason: 'invalid_status' };
    }
    const previousStatus = order.status;
    this.refundLocks.add(order.orderId);
    order.status = 'refunded';
    const product = order.productId
      ? (this.products.get(order.productId) ?? null)
      : null;
    return {
      ok: true,
      order: { ...order, status: previousStatus },
      product,
      previousStatus,
    };
  }

  async rollbackRefundLock(input: RollbackRefundLockInput): Promise<void> {
    this.refundLocks.delete(input.orderId);
    const order = this.orders.get(input.orderId);
    if (order) {
      order.status = input.previousStatus;
    }
  }

  async finalizeRefund(input: FinalizeRefundInput): Promise<PayPayOrderRecord> {
    const order = this.orders.get(input.orderId);
    if (!order) {
      throw new Error(`Missing order ${input.orderId}`);
    }
    this.refundLocks.delete(order.orderId);
    order.status = 'refunded';

    if (input.revokePermission) {
      const perm = this.permissions.get(input.buyerDiscordId);
      if (perm) {
        perm.role = 'common';
        perm.maxGroups = 0;
        perm.expiresAt = null;
      }
    }

    this.logs.push({
      logId: `log-${this.logs.length + 1}`,
      orderId: input.orderId,
      action: 'refund',
      amountJpy: input.amountJpy,
      paypayLink: input.paypayLink,
      targetDiscordId: input.buyerDiscordId,
      actorDiscordId: input.actorDiscordId,
      status: 'success',
      detail: null,
      createdAt: input.now,
    });

    return { ...order };
  }

  async createSubscriptionCheckout(
    input: CreateSubscriptionCheckoutInput,
  ): Promise<CreateSubscriptionCheckoutResult> {
    const sub = this.subscriptions.get(input.subId);
    if (!sub) {
      return { ok: false, reason: 'subscription_not_found' };
    }
    if (sub.discordUserId !== input.discordUserId) {
      return { ok: false, reason: 'forbidden' };
    }
    if (sub.status === 'canceled') {
      return { ok: false, reason: 'subscription_canceled' };
    }
    for (const existing of this.orders.values()) {
      if (existing.paypayLinkId === input.paypayLinkId) {
        return { ok: false, reason: 'duplicate_link' };
      }
    }

    const order: PayPayOrderRecord = {
      orderId: input.orderId,
      buyerDiscordId: input.discordUserId,
      productId: null,
      subscriptionId: sub.subId,
      amountJpy: 0,
      paypayLinkId: input.paypayLinkId,
      sessionUuid: null,
      privateChannelId: null,
      status: 'verifying',
      createdAt: input.now,
      completedAt: null,
    };
    this.orders.set(order.orderId, order);
    return { ok: true, order, subscription: { ...sub } };
  }

  async rollbackSubscriptionCheckout(
    input: RollbackSubscriptionCheckoutInput,
  ): Promise<void> {
    const order = this.orders.get(input.orderId);
    if (order) {
      order.status = 'failed';
    }
  }

  async completeSubscriptionPayment(
    input: CompleteSubscriptionPaymentInput,
  ): Promise<CompleteSubscriptionPaymentResult> {
    const order = this.orders.get(input.orderId);
    if (!order) {
      throw new Error(`Missing order ${input.orderId}`);
    }
    order.status = 'completed';
    order.amountJpy = input.amountJpy;
    order.completedAt = input.now;

    const sub = this.subscriptions.get(input.subId);
    if (!sub) {
      throw new Error(`Missing subscription ${input.subId}`);
    }
    sub.paidTotalJpy = input.newPaidTotalJpy;
    sub.creditJpy = input.newCreditJpy;
    sub.currentPeriodEnd = input.newCurrentPeriodEnd;
    sub.status = input.newStatus;

    let resumedSessionCount = 0;
    if (input.resumeBillingPausedSessions && sub.groupId) {
      for (const s of this.sessions.values()) {
        if (
          s.groupId === sub.groupId &&
          s.status === 'sleep' &&
          s.pausedReason === 'billing'
        ) {
          s.status = 'active';
          s.pausedReason = null;
          resumedSessionCount++;
        }
      }
    }

    this.logs.push({
      logId: `log-${this.logs.length + 1}`,
      orderId: input.orderId,
      action: 'receive',
      amountJpy: input.amountJpy,
      paypayLink: input.paypayLink,
      targetDiscordId: input.discordUserId,
      actorDiscordId: input.discordUserId,
      status: 'success',
      detail: null,
      createdAt: input.now,
    });

    return {
      subscription: { ...sub },
      resumedSessionCount,
    };
  }
}

function createMockClient(overrides?: Partial<IPayPayClient>): IPayPayClient {
  return {
    login: vi.fn(async (): Promise<PayPayLoginResult> => ({
      status: 'logged_in',
      accessToken: 't',
      refreshToken: 'r',
      deviceUuid: 'd',
      clientUuid: 'c',
    })),
    loginAcceptUrl: vi.fn(async (): Promise<PayPayLoginResult> => ({
      status: 'logged_in',
      accessToken: 't',
      refreshToken: 'r',
      deviceUuid: 'd',
      clientUuid: 'c',
    })),
    getBalance: vi.fn(async (): Promise<PayPayBalanceInfo> => ({
      money: 5000,
      moneyLite: 5000,
      allBalance: 10000,
      usableBalance: 10000,
      points: 0,
      bankBalance: 0,
      raw: {},
    })),
    linkCheck: vi.fn(async (): Promise<PayPayLinkInfo> => ({
      linkId: 'Abc123',
      orderId: 'p2p-1',
      chatRoomId: 'room-1',
      messageId: 'msg-1',
      amount: 1000,
      status: 'PENDING',
      messageStatus: 'PENDING',
      moneyLite: 1000,
      money: 0,
      hasPasscode: false,
      senderName: 'Buyer',
      senderExternalUserId: 'ext',
      senderIcon: '',
      raw: {},
    })),
    linkReceive: vi.fn(async (): Promise<PayPayReceiveResult> => ({
      linkId: 'Abc123',
      orderId: 'p2p-1',
      amount: 1000,
      raw: {},
    })),
    createLink: vi.fn(async (amountJpy: number): Promise<PayPayCreateLinkResult> => ({
      link: `https://pay.paypay.ne.jp/OutLink_${amountJpy}`,
      linkId: `OutLink_${amountJpy}`,
      chatRoomId: 'room-out',
      orderId: 'out-order-1',
      amountJpy,
      raw: {},
    })),
    exportSession: vi.fn((): PayPaySessionState => ({
      version: 1,
      accessToken: 't',
      refreshToken: 'r',
      deviceUuid: 'd',
      clientUuid: 'c',
      registeredDevice: true,
      codeVerifier: null,
      cookies: [],
      updatedAt: 0,
    })),
    importSession: vi.fn(),
    ...overrides,
  };
}

describe('PayPayVendingService orchestration', () => {
  it('completes line_account checkout and blocks double-spend reuse of paypay_link_id', async () => {
    const store = new InMemoryPayPayStore();
    store.products.set('prod-line', {
      productId: 'prod-line',
      name: 'LINE Account',
      kind: 'line_account',
      priceJpy: 1000,
      grantRole: null,
      grantMaxGroups: 0,
      grantDurationDays: null,
      discordRoleId: null,
      isActive: true,
    });
    store.sessions.set('sess-stock-1', {
      uuid: 'sess-stock-1',
      purpose: 'stock',
      status: 'stock',
      pausedReason: null,
      reservedUntil: null,
      ownerDiscordId: null,
      groupId: null,
    });

    const client = createMockClient();
    const service = new PayPayVendingService({
      client,
      store,
      now: () => 1_700_000_000_000,
    });

    const first = await service.checkout({
      buyerDiscordId: 'user-1',
      productId: 'prod-line',
      linkUrl: 'https://pay.paypay.ne.jp/ValidLink1',
    });
    expect(first.ok).toBe(true);
    if (first.ok) {
      expect(first.order.status).toBe('delivering');
      expect(first.reservedSessionUuid).toBe('sess-stock-1');
    }
    expect(store.sessions.get('sess-stock-1')?.status).toBe('reserved');
    expect(store.logs).toHaveLength(1);
    expect(store.logs[0]?.action).toBe('receive');
    expect(store.logs[0]?.status).toBe('success');

    const second = await service.checkout({
      buyerDiscordId: 'user-2',
      productId: 'prod-line',
      linkUrl: 'https://pay.paypay.ne.jp/ValidLink1',
    });
    expect(second.ok).toBe(false);
    if (!second.ok) {
      expect(second.reason).toBe('duplicate_link');
    }
    expect(client.linkCheck).toHaveBeenCalledTimes(1);
    expect(client.linkReceive).toHaveBeenCalledTimes(1);
  });

  it('rejects non-whitelisted PayPay links before touching store or client', async () => {
    const store = new InMemoryPayPayStore();
    const client = createMockClient();
    const service = new PayPayVendingService({ client, store });

    const res = await service.checkout({
      buyerDiscordId: 'user-1',
      productId: 'prod-line',
      linkUrl: 'https://evil.example.com/ValidLink1',
    });
    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('invalid_link');
    }
    expect(client.linkCheck).not.toHaveBeenCalled();
    expect(store.orders.size).toBe(0);
  });

  it('rolls back reserved stock to stock on amount mismatch', async () => {
    const store = new InMemoryPayPayStore();
    store.products.set('prod-line', {
      productId: 'prod-line',
      name: 'LINE Account',
      kind: 'line_account',
      priceJpy: 1500,
      grantRole: null,
      grantMaxGroups: 0,
      grantDurationDays: null,
      discordRoleId: null,
      isActive: true,
    });
    store.sessions.set('sess-stock-1', {
      uuid: 'sess-stock-1',
      purpose: 'stock',
      status: 'stock',
      pausedReason: null,
      reservedUntil: null,
      ownerDiscordId: null,
      groupId: null,
    });

    const client = createMockClient({
      linkCheck: vi.fn(async () => ({
        linkId: 'Underpaid1',
        orderId: 'p2p-under',
        chatRoomId: 'room-1',
        messageId: 'msg-1',
        amount: 500,
        status: 'PENDING',
        messageStatus: 'PENDING',
        moneyLite: 500,
        money: 0,
        hasPasscode: false,
        senderName: 'Buyer',
        senderExternalUserId: 'ext',
        senderIcon: '',
        raw: {},
      })),
    });

    const service = new PayPayVendingService({ client, store });
    const res = await service.checkout({
      buyerDiscordId: 'user-1',
      productId: 'prod-line',
      linkUrl: 'https://pay.paypay.ne.jp/Underpaid1',
    });

    expect(res.ok).toBe(false);
    if (!res.ok) {
      expect(res.reason).toBe('amount_mismatch');
      expect(res.expectedAmountJpy).toBe(1500);
      expect(res.actualAmountJpy).toBe(500);
    }
    expect(client.linkReceive).not.toHaveBeenCalled();
    expect(store.sessions.get('sess-stock-1')?.status).toBe('stock');
    expect(store.sessions.get('sess-stock-1')?.reservedUntil).toBeNull();
    expect(Array.from(store.orders.values())[0]?.status).toBe('failed');
    expect(store.logs[0]?.status).toBe('failed');
  });

  it('recovers checkout when linkReceive hits a transient network error but re-check confirms COMPLETED', async () => {
    const store = new InMemoryPayPayStore();
    store.products.set('prod-line', {
      productId: 'prod-line',
      name: 'LINE Account',
      kind: 'line_account',
      priceJpy: 1000,
      grantRole: null,
      grantMaxGroups: 0,
      grantDurationDays: null,
      discordRoleId: null,
      isActive: true,
    });
    store.sessions.set('sess-stock-1', {
      uuid: 'sess-stock-1',
      purpose: 'stock',
      status: 'stock',
      pausedReason: null,
      reservedUntil: null,
      ownerDiscordId: null,
      groupId: null,
    });

    const linkCheckMock = vi
      .fn()
      .mockResolvedValueOnce({
        linkId: 'Transient1',
        orderId: 'p2p-t1',
        chatRoomId: 'room-1',
        messageId: 'msg-1',
        amount: 1000,
        status: 'PENDING',
        messageStatus: 'PENDING',
        moneyLite: 1000,
        money: 0,
        hasPasscode: false,
        senderName: 'Buyer',
        senderExternalUserId: 'ext',
        senderIcon: '',
        raw: {},
      })
      .mockResolvedValueOnce({
        linkId: 'Transient1',
        orderId: 'p2p-t1',
        chatRoomId: 'room-1',
        messageId: 'msg-1',
        amount: 1000,
        status: 'COMPLETED',
        messageStatus: 'COMPLETED',
        moneyLite: 1000,
        money: 0,
        hasPasscode: false,
        senderName: 'Buyer',
        senderExternalUserId: 'ext',
        senderIcon: '',
        raw: {},
      });

    const client = createMockClient({
      linkCheck: linkCheckMock,
      linkReceive: vi.fn(async () => {
        throw new PayPayNetworkError('Socket timeout during acceptP2PSendMoneyLink');
      }),
    });

    const service = new PayPayVendingService({ client, store });
    const res = await service.checkout({
      buyerDiscordId: 'user-1',
      productId: 'prod-line',
      linkUrl: 'https://pay.paypay.ne.jp/Transient1',
    });

    expect(res.ok).toBe(true);
    if (res.ok) {
      expect(res.recoveredFromTransientError).toBe(true);
      expect(res.order.status).toBe('delivering');
    }
    expect(linkCheckMock).toHaveBeenCalledTimes(2);
    expect(store.sessions.get('sess-stock-1')?.status).toBe('reserved');
  });

  it('audits /paypay_send successes and failures in paypay_logs', async () => {
    const store = new InMemoryPayPayStore();
    const createLinkMock = vi
      .fn()
      .mockResolvedValueOnce({
        link: 'https://pay.paypay.ne.jp/SendLink_500',
        linkId: 'SendLink_500',
        chatRoomId: 'room-s1',
        orderId: 'ord-s1',
        amountJpy: 500,
        raw: {},
      })
      .mockRejectedValueOnce(new PayPayError('balance is insufficient', { code: 'S1005' }));

    const client = createMockClient({ createLink: createLinkMock });
    const service = new PayPayVendingService({ client, store });

    const okRes = await service.sendLink({
      actorDiscordId: 'admin-1',
      amountJpy: 500,
      targetDiscordId: 'user-99',
    });
    expect(okRes.ok).toBe(true);
    expect(store.logs[0]).toMatchObject({
      action: 'send',
      amountJpy: 500,
      paypayLink: 'https://pay.paypay.ne.jp/SendLink_500',
      actorDiscordId: 'admin-1',
      targetDiscordId: 'user-99',
      status: 'success',
    });

    const failRes = await service.sendLink({
      actorDiscordId: 'admin-1',
      amountJpy: 99999,
    });
    expect(failRes.ok).toBe(false);
    expect(store.logs[1]).toMatchObject({
      action: 'send',
      amountJpy: 99999,
      status: 'failed',
      detail: 'balance is insufficient',
    });
  });

  it('prevents double refunds, rolls back lock on insufficient balance, and revokes bot_permission on refund', async () => {
    const store = new InMemoryPayPayStore();
    store.products.set('prod-perm', {
      productId: 'prod-perm',
      name: 'Bot OB Role',
      kind: 'bot_permission',
      priceJpy: 2000,
      grantRole: 'bot_ob',
      grantMaxGroups: 2,
      grantDurationDays: 30,
      discordRoleId: 'role-bot-ob',
      isActive: true,
    });

    const onPermissionGranted = vi.fn();
    const onPermissionRevoked = vi.fn();
    const createLinkMock = vi
      .fn()
      .mockRejectedValueOnce(new PayPayError('balance is insufficient', { code: 'S1005' }))
      .mockResolvedValueOnce({
        link: 'https://pay.paypay.ne.jp/RefundLink_2000',
        linkId: 'RefundLink_2000',
        chatRoomId: 'room-ref',
        orderId: 'ord-ref',
        amountJpy: 2000,
        raw: {},
      });

    const client = createMockClient({
      linkCheck: vi.fn(async () => ({
        linkId: 'BuyPerm1',
        orderId: 'p2p-perm',
        chatRoomId: 'room-1',
        messageId: 'msg-1',
        amount: 2000,
        status: 'PENDING',
        messageStatus: 'PENDING',
        moneyLite: 2000,
        money: 0,
        hasPasscode: false,
        senderName: 'Buyer',
        senderExternalUserId: 'ext',
        senderIcon: '',
        raw: {},
      })),
      createLink: createLinkMock,
    });

    const service = new PayPayVendingService({
      client,
      store,
      hooks: { onPermissionGranted, onPermissionRevoked },
      now: () => 1_700_000_000_000,
    });

    const checkoutRes = await service.checkout({
      buyerDiscordId: 'buyer-1',
      productId: 'prod-perm',
      linkUrl: 'https://pay.paypay.ne.jp/BuyPerm1',
    });
    expect(checkoutRes.ok).toBe(true);
    if (!checkoutRes.ok) {
      return;
    }
    const orderId = checkoutRes.order.orderId;
    expect(store.permissions.get('buyer-1')?.role).toBe('bot_ob');
    expect(onPermissionGranted).toHaveBeenCalledTimes(1);

    const failedRefund = await service.refundOrder({
      orderId,
      actorDiscordId: 'admin-1',
    });
    expect(failedRefund.ok).toBe(false);
    if (!failedRefund.ok) {
      expect(failedRefund.reason).toBe('insufficient_balance');
    }
    expect(store.orders.get(orderId)?.status).toBe('completed');
    expect(store.permissions.get('buyer-1')?.role).toBe('bot_ob');

    const okRefund = await service.refundOrder({
      orderId,
      actorDiscordId: 'admin-1',
    });
    expect(okRefund.ok).toBe(true);
    if (okRefund.ok) {
      expect(okRefund.refundLink).toBe('https://pay.paypay.ne.jp/RefundLink_2000');
      expect(okRefund.permissionRevoked).toBe(true);
    }
    expect(store.orders.get(orderId)?.status).toBe('refunded');
    expect(store.permissions.get('buyer-1')?.role).toBe('common');
    expect(store.permissions.get('buyer-1')?.maxGroups).toBe(0);
    expect(onPermissionRevoked).toHaveBeenCalledTimes(1);

    const refundLogs = store.logs.filter((l) => l.action === 'refund');
    expect(refundLogs).toHaveLength(2);
    expect(refundLogs[0]?.status).toBe('failed');
    expect(refundLogs[1]?.status).toBe('success');
    expect(refundLogs[1]?.paypayLink).toBe('https://pay.paypay.ne.jp/RefundLink_2000');

    const doubleRefund = await service.refundOrder({
      orderId,
      actorDiscordId: 'admin-1',
    });
    expect(doubleRefund.ok).toBe(false);
    if (!doubleRefund.ok) {
      expect(doubleRefund.reason).toBe('already_refunded');
    }
    expect(createLinkMock).toHaveBeenCalledTimes(2);
  });

  it('accumulates subscription credit and reactivates suspended subscription + billing-paused sessions', async () => {
    const store = new InMemoryPayPayStore();
    const thirtyDaysMs = 30 * 24 * 60 * 60 * 1000;
    const baseNow = 1_700_000_000_000;

    store.subscriptions.set('sub-1', {
      subId: 'sub-1',
      discordUserId: 'user-sub',
      groupId: 'grp-1',
      monthlyPriceJpy: 1000,
      paidTotalJpy: 1000,
      creditJpy: 200,
      currentPeriodEnd: baseNow - 10_000,
      status: 'suspended',
    });

    store.sessions.set('s-billing', {
      uuid: 's-billing',
      purpose: 'managed',
      status: 'sleep',
      pausedReason: 'billing',
      reservedUntil: null,
      ownerDiscordId: 'user-sub',
      groupId: 'grp-1',
    });
    store.sessions.set('s-manual', {
      uuid: 's-manual',
      purpose: 'managed',
      status: 'sleep',
      pausedReason: 'manual',
      reservedUntil: null,
      ownerDiscordId: 'user-sub',
      groupId: 'grp-1',
    });

    const linkCheckMock = vi
      .fn()
      .mockResolvedValueOnce({
        linkId: 'SubPayPartial',
        orderId: 'p2p-s1',
        chatRoomId: 'r1',
        messageId: 'm1',
        amount: 500,
        status: 'PENDING',
        messageStatus: 'PENDING',
        moneyLite: 500,
        money: 0,
        hasPasscode: false,
        senderName: 'User',
        senderExternalUserId: 'e1',
        senderIcon: '',
        raw: {},
      })
      .mockResolvedValueOnce({
        linkId: 'SubPayComplete',
        orderId: 'p2p-s2',
        chatRoomId: 'r1',
        messageId: 'm2',
        amount: 1400,
        status: 'PENDING',
        messageStatus: 'PENDING',
        moneyLite: 1400,
        money: 0,
        hasPasscode: false,
        senderName: 'User',
        senderExternalUserId: 'e1',
        senderIcon: '',
        raw: {},
      });

    const client = createMockClient({ linkCheck: linkCheckMock });
    const service = new PayPayVendingService({
      client,
      store,
      now: () => baseNow,
    });

    const partial = await service.paySubscription({
      subId: 'sub-1',
      discordUserId: 'user-sub',
      linkUrl: 'https://pay.paypay.ne.jp/SubPayPartial',
    });
    expect(partial.ok).toBe(true);
    if (partial.ok) {
      expect(partial.extendedPeriods).toBe(0);
      expect(partial.subscription.creditJpy).toBe(700);
      expect(partial.subscription.status).toBe('suspended');
      expect(partial.resumedSessionCount).toBe(0);
    }

    const full = await service.paySubscription({
      subId: 'sub-1',
      discordUserId: 'user-sub',
      linkUrl: 'https://pay.paypay.ne.jp/SubPayComplete',
    });
    expect(full.ok).toBe(true);
    if (full.ok) {
      expect(full.extendedPeriods).toBe(2);
      expect(full.subscription.creditJpy).toBe(100);
      expect(full.subscription.paidTotalJpy).toBe(2900);
      expect(full.subscription.status).toBe('active');
      expect(full.subscription.currentPeriodEnd).toBe(baseNow + 2 * thirtyDaysMs);
      expect(full.resumedSessionCount).toBe(1);
    }
    expect(store.sessions.get('s-billing')?.status).toBe('active');
    expect(store.sessions.get('s-billing')?.pausedReason).toBeNull();
    expect(store.sessions.get('s-manual')?.status).toBe('sleep');
    expect(store.sessions.get('s-manual')?.pausedReason).toBe('manual');
  });
});
