import { randomBytes } from 'node:crypto';
import { AttachmentBuilder } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';
import { encryptSecret } from '../../src/crypto/index.js';
import { RESUME_QR_BUTTON_PREFIX } from '../../src/discord/index.js';
import { createApp } from '../../src/index.js';
import {
  createDiscordTestContext,
  FakeLineClient,
  FakeTextChannel,
  FakeThreadChannel,
  makeButtonInteraction,
} from './helpers.js';

describe('DeliveryController (Private Thread, DM fallback, Archive+Lock, Recovery) and createApp', () => {
  const openDbs: Array<{ close: () => void; open: boolean }> = [];

  afterEach(async () => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
  });

  it('creates PrivateThread, posts in-memory PNG QR, and Archives+Locks thread on transfer completion', async () => {
    const ctx = createDiscordTestContext();
    openDbs.push(ctx.db);

    const deliveryParent = new FakeTextChannel('delivery-ch-1');
    ctx.mockDiscord.channelsById.set('delivery-ch-1', deliveryParent);

    ctx.repos.productsRepo.createProduct({
      productId: 'prod-line-1',
      name: 'LINE Stock',
      kind: 'line_account',
      priceJpy: 1000,
    });
    ctx.repos.sessionsRepo.createSession({
      uuid: 'stock-1',
      mid: 'u_stock_1',
      displayName: 'hex_stock1',
      authTokenEnc: encryptSecret('tok-stock-1', ctx.masterKey),
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'stock',
    });

    const stockClient = new FakeLineClient({ mid: 'u_stock_1', authToken: 'tok-stock-1' });
    ctx.lineClientFactory.setClient('tok-stock-1', stockClient);

    const checkout = await ctx.paypayVending.checkout({
      buyerDiscordId: 'buyer-1',
      productId: 'prod-line-1',
      linkUrl: 'https://pay.paypay.ne.jp/lineBuyLink1',
    });
    expect(checkout.ok).toBe(true);
    if (!checkout.ok) {
      return;
    }

    const delivery = await ctx.bot.getDeliveryController().startOrderDelivery(checkout.order);
    expect(delivery.deliveryMode).toBe('thread');
    expect(deliveryParent.createdThreads).toHaveLength(1);

    const thread = deliveryParent.createdThreads[0];
    expect(thread.membersAdded).toEqual(['buyer-1']);

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(thread.sentMessages.length).toBeGreaterThanOrEqual(2);
    const qrMsg = thread.sentMessages[1];
    expect(qrMsg.files?.[0]).toBeInstanceOf(AttachmentBuilder);

    stockClient.emitDisconnect('session_ended');
    await new Promise((resolve) => setTimeout(resolve, 40));

    expect(thread.archived).toBe(true);
    expect(thread.locked).toBe(true);
    expect(ctx.repos.ordersRepo.getOrder(checkout.order.orderId)?.status).toBe('completed');
    expect(ctx.repos.sessionsRepo.getSession('stock-1')?.status).toBe('sold');
  });

  it('falls back to DM when PrivateThread creation fails (e.g. 1000-thread limit)', async () => {
    const ctx = createDiscordTestContext();
    openDbs.push(ctx.db);

    const deliveryParent = new FakeTextChannel('delivery-ch-1');
    deliveryParent.failThreadCreation = true;
    ctx.mockDiscord.channelsById.set('delivery-ch-1', deliveryParent);

    ctx.repos.productsRepo.createProduct({
      productId: 'prod-line-dm',
      name: 'LINE Stock',
      kind: 'line_account',
      priceJpy: 1000,
    });
    ctx.repos.sessionsRepo.createSession({
      uuid: 'stock-dm',
      mid: 'u_stock_dm',
      displayName: 'hex_stockdm',
      authTokenEnc: encryptSecret('tok-stock-dm', ctx.masterKey),
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'stock',
    });
    const dmClient = new FakeLineClient({ mid: 'u_stock_dm', authToken: 'tok-stock-dm' });
    ctx.lineClientFactory.setClient('tok-stock-dm', dmClient);

    const checkout = await ctx.paypayVending.checkout({
      buyerDiscordId: 'buyer-dm',
      productId: 'prod-line-dm',
      linkUrl: 'https://pay.paypay.ne.jp/dmBuyLink1',
    });
    expect(checkout.ok).toBe(true);
    if (!checkout.ok) {
      return;
    }

    const delivery = await ctx.bot.getDeliveryController().startOrderDelivery(checkout.order);
    expect(delivery.deliveryMode).toBe('dm');
    const dmChannel = ctx.mockDiscord.dmByUserId.get('buyer-dm');
    expect(dmChannel).toBeDefined();

    await new Promise((resolve) => setTimeout(resolve, 30));
    dmClient.emitDisconnect('session_ended');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ctx.repos.ordersRepo.getOrder(checkout.order.orderId)?.status).toBe('completed');
  });

  it('recovers delivering orders on startup with a resume button and enforces buyer ownership on click', async () => {
    const ctx = createDiscordTestContext();
    openDbs.push(ctx.db);

    const thread = new FakeThreadChannel('thread-rec-1');
    ctx.mockDiscord.channelsById.set('thread-rec-1', thread);

    ctx.repos.productsRepo.createProduct({
      productId: 'prod-rec',
      name: 'LINE Stock',
      kind: 'line_account',
      priceJpy: 1000,
    });
    ctx.repos.sessionsRepo.createSession({
      uuid: 'stock-rec',
      mid: 'u_stock_rec',
      displayName: 'hex_rec',
      authTokenEnc: encryptSecret('tok-rec', ctx.masterKey),
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'stock',
    });
    const created = ctx.repos.ordersRepo.createOrderWithStockReservation({
      orderId: 'order-rec-1',
      buyerDiscordId: 'buyer-rec',
      productId: 'prod-rec',
      amountJpy: 1000,
      paypayLinkId: 'recLink1',
    });
    ctx.repos.ordersRepo.markOrderDelivering(created.order.order_id, 'thread-rec-1');

    const recovery = await ctx.bot.getDeliveryController().recoverDeliveringOrders();
    expect(recovery).toEqual({ recoveredCount: 1, failedCount: 0 });
    expect(thread.sentMessages).toHaveLength(1);
    const btnRow = thread.sentMessages[0].components?.[0] as {
      components: Array<{ data: { custom_id: string; label: string } }>;
    };
    expect(btnRow.components[0].data.custom_id).toBe(`${RESUME_QR_BUTTON_PREFIX}order-rec-1`);
    expect(btnRow.components[0].data.label).toBe('引き継ぎQR再開');

    const intruderClick = makeButtonInteraction({
      customId: `${RESUME_QR_BUTTON_PREFIX}order-rec-1`,
      userId: 'intruder-1',
      channel: thread,
    });
    await ctx.bot.handleInteraction(intruderClick.interaction);
    expect(intruderClick.calls).toEqual(['reply']);

    const recClient = new FakeLineClient({ mid: 'u_stock_rec', authToken: 'tok-rec' });
    ctx.lineClientFactory.setClient('tok-rec', recClient);

    const buyerClick = makeButtonInteraction({
      customId: `${RESUME_QR_BUTTON_PREFIX}order-rec-1`,
      userId: 'buyer-rec',
      channel: thread,
    });
    await ctx.bot.handleInteraction(buyerClick.interaction);
    expect(buyerClick.calls[0]).toBe('deferReply');
    expect(String(buyerClick.editReplies[0])).toContain('再開しました');

    await new Promise((resolve) => setTimeout(resolve, 30));
    recClient.emitDisconnect('session_ended');
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(ctx.repos.ordersRepo.getOrder('order-rec-1')?.status).toBe('completed');
  });

  it('bootstraps createApp cleanly with in-memory DB, seeds INITIAL_ADMIN_ID, and shuts down cleanly', async () => {
    const app = createApp({
      loadDotenv: false,
      env: {
        MASTER_ENCRYPTION_KEY: randomBytes(32).toString('hex'),
        DB_PATH: ':memory:',
        INITIAL_ADMIN_ID: 'seed-admin-1',
        DISCORD_TOKEN: '',
        DISCORD_CLIENT_ID: '',
      },
    });

    const rt = app.getRuntime();
    expect(rt.repos.permissionsRepo.isAdmin('seed-admin-1')).toBe(true);

    await app.start({ skipDiscordLogin: true });
    expect(rt.repos.auditLogsRepo.query({ event: 'app_started' })).toHaveLength(1);

    await app.stop();
    expect(rt.db.open).toBe(false);
  });
});
