import { afterEach, describe, expect, it } from 'vitest';
import { encryptSecret } from '../../src/crypto/index.js';
import { TransferQrService } from '../../src/line/index.js';
import { MockLineClient, MockLineClientFactory, createTestContext } from './helpers.js';

describe('TransferQrService 15s QR loop, completion, and stock auto-fallback', () => {
  const openDbs: Array<{ close: () => void; open: boolean }> = [];
  const services: TransferQrService[] = [];

  afterEach(async () => {
    while (services.length > 0) {
      const svc = services.pop();
      if (svc) {
        await svc.stopAll();
      }
    }
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
  });

  function seedStockAndOrder(
    ctx: ReturnType<typeof createTestContext>,
    stockConfigs: Array<{ uuid: string; token: string; mid: string; createdAt: number }>
  ): string {
    ctx.productsRepo.createProduct({
      productId: 'prod-line',
      name: 'LINE Account',
      kind: 'line_account',
      priceJpy: 1000,
    });

    for (const item of stockConfigs) {
      ctx.sessionsRepo.createSession({
        uuid: item.uuid,
        mid: item.mid,
        displayName: `hex_${item.uuid}`,
        authTokenEnc: encryptSecret(item.token, ctx.masterKey),
        purpose: 'stock',
        type: 'bot',
        device: 'ANDROID',
        status: 'stock',
        createdAt: item.createdAt,
      });
    }

    const created = ctx.ordersRepo.createOrderWithStockReservation({
      orderId: 'order-1',
      buyerDiscordId: 'buyer-1',
      productId: 'prod-line',
      amountJpy: 1000,
      paypayLinkId: 'pp-link-1',
    });
    ctx.ordersRepo.markOrderPaid(created.order.order_id);
    ctx.ordersRepo.markOrderDelivering(created.order.order_id, 'thread-1');
    return created.order.order_id;
  }

  it('generates in-memory PNG buffers on refresh and marks sold + completed on server disconnect', async () => {
    const ctx = createTestContext();
    openDbs.push(ctx.db);

    const orderId = seedStockAndOrder(ctx, [
      { uuid: 'stock-1', token: 'tok-stock-1', mid: 'u_stock_1', createdAt: 1000 },
    ]);

    const stockClient = new MockLineClient({ mid: 'u_stock_1', authToken: 'tok-stock-1' });
    const factory = new MockLineClientFactory();
    factory.setClientForToken('tok-stock-1', stockClient);

    const updates: Array<{ refreshCount: number; isPng: boolean; url: string }> = [];
    const completedEvents: string[] = [];
    const refundEvents: string[] = [];

    const service = new TransferQrService({
      db: ctx.db,
      masterKey: ctx.masterKey,
      clientFactory: factory,
      defaultRefreshIntervalMs: 100,
      sleep: async (_ms, signal) => {
        if (updates.length === 2) {
          stockClient.emitDisconnect('session_pulled');
        }
        if (signal.aborted) {
          return;
        }
        await new Promise((resolve) => setTimeout(resolve, 5));
      },
    });
    services.push(service);

    await service.startTransfer({
      orderId,
      onQrUpdate: (payload) => {
        const pngHeader = payload.qrBuffer.subarray(0, 4).toString('hex');
        updates.push({
          refreshCount: payload.refreshCount,
          isPng: pngHeader === '89504e47',
          url: payload.qrUrl,
        });
      },
      onCompleted: (result) => {
        completedEvents.push(`${result.orderId}:${result.sessionUuid}`);
      },
      onRefundPending: (result) => {
        refundEvents.push(result.orderId);
      },
    });

    expect(factory.tokenCalls[0].device).toBe('ANDROID');
    expect(updates.length).toBe(2);
    expect(updates[0].isPng).toBe(true);
    expect(updates[1].refreshCount).toBe(2);
    expect(completedEvents).toEqual(['order-1:stock-1']);
    expect(refundEvents).toHaveLength(0);
    expect(ctx.sessionsRepo.getSession('stock-1')?.status).toBe('sold');
    expect(ctx.ordersRepo.getOrder('order-1')?.status).toBe('completed');
    expect(stockClient.disconnectCount).toBeGreaterThanOrEqual(1);
  });

  it('auto-falls back to replacement stock when initial stock is banned, or emits refund_pending when exhausted', async () => {
    const ctx = createTestContext();
    openDbs.push(ctx.db);

    const orderId = seedStockAndOrder(ctx, [
      { uuid: 'stock-bad', token: 'tok-bad', mid: 'u_bad', createdAt: 1000 },
      { uuid: 'stock-good', token: 'tok-good', mid: 'u_good', createdAt: 2000 },
    ]);

    const goodClient = new MockLineClient({ mid: 'u_good', authToken: 'tok-good' });
    let qrCalls = 0;
    goodClient.setEasyTransferHandler(async () => {
      qrCalls++;
      if (qrCalls >= 2) {
        throw { data: { code: 'NOT_AUTHORIZED_DEVICE', reason: 'migrated' } };
      }
      return { url: 'line://nv/migration/qr?sessionId=good_1' };
    });

    const factory = new MockLineClientFactory();
    factory.setClientForToken(
      'tok-bad',
      Object.assign(new Error('Account frozen'), { data: { code: 'ABUSE_BLOCK' } })
    );
    factory.setClientForToken('tok-good', goodClient);

    const completed: string[] = [];
    const service = new TransferQrService({
      db: ctx.db,
      masterKey: ctx.masterKey,
      clientFactory: factory,
      defaultRefreshIntervalMs: 100,
      sleep: async () => {},
    });
    services.push(service);

    await service.startTransfer({
      orderId,
      onQrUpdate: () => {},
      onCompleted: (result) => {
        completed.push(result.sessionUuid);
      },
      onRefundPending: () => {},
    });

    expect(ctx.sessionsRepo.getSession('stock-bad')?.status).toBe('ban');
    expect(ctx.sessionsRepo.getSession('stock-good')?.status).toBe('sold');
    expect(ctx.ordersRepo.getOrder(orderId)?.status).toBe('completed');
    expect(completed).toEqual(['stock-good']);

    const ctxExhausted = createTestContext();
    openDbs.push(ctxExhausted.db);
    const exhaustedOrderId = seedStockAndOrder(ctxExhausted, [
      { uuid: 'only-bad', token: 'tok-only-bad', mid: 'u_only_bad', createdAt: 1000 },
    ]);
    const exhaustedFactory = new MockLineClientFactory();
    exhaustedFactory.setClientForToken(
      'tok-only-bad',
      Object.assign(new Error('Auth revoked'), { data: { code: 'AUTHENTICATION_FAILED' } })
    );

    const refundOrders: string[] = [];
    const exhaustedService = new TransferQrService({
      db: ctxExhausted.db,
      masterKey: ctxExhausted.masterKey,
      clientFactory: exhaustedFactory,
    });
    services.push(exhaustedService);

    await exhaustedService.startTransfer({
      orderId: exhaustedOrderId,
      onQrUpdate: () => {},
      onCompleted: () => {},
      onRefundPending: (result) => {
        refundOrders.push(`${result.orderId}:${result.order.status}`);
      },
    });

    expect(ctxExhausted.sessionsRepo.getSession('only-bad')?.status).toBe('expired');
    expect(ctxExhausted.ordersRepo.getOrder(exhaustedOrderId)?.status).toBe('refund_pending');
    expect(refundOrders).toEqual([`${exhaustedOrderId}:refund_pending`]);
  });

  it('throttles concurrent QR refresh loops using semaphore', async () => {
    const ctx = createTestContext();
    openDbs.push(ctx.db);

    ctx.productsRepo.createProduct({
      productId: 'prod-line',
      name: 'LINE Account',
      kind: 'line_account',
      priceJpy: 1000,
    });

    const clients: MockLineClient[] = [];
    const factory = new MockLineClientFactory();
    const orderIds: string[] = [];

    for (let i = 1; i <= 3; i++) {
      const token = `tok-c-${i}`;
      ctx.sessionsRepo.createSession({
        uuid: `stock-c-${i}`,
        mid: `u_c_${i}`,
        displayName: `hex_c_${i}`,
        authTokenEnc: encryptSecret(token, ctx.masterKey),
        purpose: 'stock',
        type: 'bot',
        device: 'ANDROID',
        status: 'stock',
        createdAt: i * 1000,
      });
      const order = ctx.ordersRepo.createOrderWithStockReservation({
        orderId: `ord-c-${i}`,
        buyerDiscordId: `buyer-${i}`,
        productId: 'prod-line',
        amountJpy: 1000,
        paypayLinkId: `link-c-${i}`,
      });
      orderIds.push(order.order.order_id);
      const client = new MockLineClient({ mid: `u_c_${i}`, authToken: token });
      clients.push(client);
      factory.setClientForToken(token, client);
    }

    let peakConcurrent = 0;
    const service = new TransferQrService({
      db: ctx.db,
      masterKey: ctx.masterKey,
      clientFactory: factory,
      maxConcurrentTransfers: 2,
      defaultRefreshIntervalMs: 100,
      generateQrBuffer: async () => Buffer.from('89504e470d0a1a0a', 'hex'),
      sleep: async () => {
        await new Promise((resolve) => setTimeout(resolve, 15));
      },
    });
    services.push(service);

    const runs = orderIds.map((orderId, idx) =>
      service.startTransfer({
        orderId,
        onQrUpdate: () => {
          peakConcurrent = Math.max(peakConcurrent, service.getOccupiedSlotCount());
          clients[idx].emitDisconnect('done');
        },
        onCompleted: () => {},
        onRefundPending: () => {},
      })
    );

    await Promise.all(runs);
    expect(peakConcurrent).toBeLessThanOrEqual(2);
    expect(service.getOccupiedSlotCount()).toBe(0);
  });
});
