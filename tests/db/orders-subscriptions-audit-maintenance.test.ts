import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  AuditLogsRepository,
  backupDatabase,
  fullResetDatabase,
  GroupsRepository,
  openDatabase,
  OrdersRepository,
  PayPayLogsRepository,
  PermissionsRepository,
  ProductsRepository,
  resetDataOnly,
  SessionsRepository,
  SettingsRepository,
  SubscriptionsRepository,
  type SqliteDatabase,
} from '../../src/db/index.js';

const DAY_MS = 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * DAY_MS;

describe('orders, paypay_logs, subscriptions, audit_logs, and maintenance', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldb-v3-maint-'));
    tempDirs.push(dir);
    return dir;
  }

  function createMemoryDb(): SqliteDatabase {
    const db = openDatabase(':memory:');
    openDbs.push(db);
    return db;
  }

  it('handles stock reservation, paypay_link_id uniqueness, rollback, broken swap, and double-refund lock', () => {
    const db = createMemoryDb();
    const products = new ProductsRepository(db);
    const sessions = new SessionsRepository(db);
    const orders = new OrdersRepository(db);

    const lineProd = products.createProduct({
      productId: 'prod-line',
      name: 'LINE Account',
      kind: 'line_account',
      priceJpy: 1500,
    });
    const permProd = products.createProduct({
      productId: 'prod-perm',
      name: 'Bot Permission',
      kind: 'bot_permission',
      priceJpy: 2000,
      grantRole: 'bot_ob',
      grantMaxGroups: 3,
      grantDurationDays: 30,
    });

    expect(products.listActiveProducts()).toHaveLength(2);
    products.updateProductPrice(permProd.product_id, 2500);
    expect(products.getProduct(permProd.product_id)?.price_jpy).toBe(2500);
    products.toggleProduct(permProd.product_id);
    expect(products.listActiveProducts()).toHaveLength(1);
    products.toggleProduct(permProd.product_id, true);
    expect(products.listAllProducts()).toHaveLength(2);

    sessions.createSession({
      uuid: 'stk-1',
      displayName: 'hex_stk_1',
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'stock',
      createdAt: 100,
    });
    sessions.createSession({
      uuid: 'stk-2',
      displayName: 'hex_stk_2',
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'stock',
      createdAt: 200,
    });

    const created1 = orders.createOrderWithStockReservation({
      orderId: 'ord-1',
      buyerDiscordId: 'buyer-1',
      productId: lineProd.product_id,
      amountJpy: 1500,
      paypayLinkId: 'pp-link-1',
      now: 1000,
    });
    expect(created1.order.status).toBe('verifying');
    expect(created1.session?.uuid).toBe('stk-1');
    expect(created1.session?.reserved_until).toBe(1000 + 5 * 60 * 1000);
    expect(sessions.countAvailableStock()).toBe(1);

    expect(() =>
      orders.createOrderWithStockReservation({
        orderId: 'ord-dup',
        buyerDiscordId: 'buyer-2',
        productId: lineProd.product_id,
        amountJpy: 1500,
        paypayLinkId: 'pp-link-1',
        now: 1100,
      })
    ).toThrow();
    expect(sessions.countAvailableStock()).toBe(1);

    const rolledBack = orders.rollbackFailedOrder('ord-1');
    expect(rolledBack?.status).toBe('failed');
    expect(sessions.getSession('stk-1')?.status).toBe('stock');
    expect(sessions.getSession('stk-1')?.reserved_until).toBeNull();
    expect(sessions.countAvailableStock()).toBe(2);

    const created2 = orders.createOrderWithStockReservation({
      orderId: 'ord-2',
      buyerDiscordId: 'buyer-1',
      productId: lineProd.product_id,
      amountJpy: 1500,
      paypayLinkId: 'pp-link-2',
      now: 2000,
    });
    expect(created2.session?.uuid).toBe('stk-1');

    orders.markOrderPaid('ord-2');
    orders.markOrderDelivering('ord-2', 'thread-123');
    expect(orders.listDeliveringOrders().map((o) => o.order_id)).toEqual(['ord-2']);

    const swap1 = orders.swapBrokenStockForOrder('ord-2', 'ban', undefined, 3000);
    expect(sessions.getSession('stk-1')?.status).toBe('ban');
    expect(swap1.newSession?.uuid).toBe('stk-2');
    expect(swap1.order.session_uuid).toBe('stk-2');
    expect(swap1.order.status).toBe('delivering');

    const swap2 = orders.swapBrokenStockForOrder('ord-2', 'expired', undefined, 4000);
    expect(sessions.getSession('stk-2')?.status).toBe('expired');
    expect(swap2.newSession).toBeNull();
    expect(swap2.order.session_uuid).toBeNull();
    expect(swap2.order.status).toBe('refund_pending');

    const lock1 = orders.lockOrderForRefund('ord-2');
    expect(lock1.locked).toBe(true);
    expect(lock1.previousStatus).toBe('refund_pending');

    const lock2 = orders.lockOrderForRefund('ord-2');
    expect(lock2.locked).toBe(false);

    const restored = orders.rollbackRefundLock('ord-2', 'refund_pending');
    expect(restored?.status).toBe('refund_pending');

    const lock3 = orders.lockOrderForRefund('ord-2');
    expect(lock3.locked).toBe(true);
    const finalized = orders.markOrderRefunded('ord-2', 5000);
    expect(finalized?.status).toBe('refunded');
    expect(finalized?.completed_at).toBe(5000);

    sessions.createSession({
      uuid: 'stk-3',
      displayName: 'hex_stk_3',
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'stock',
      createdAt: 300,
    });
    const created3 = orders.createOrderWithStockReservation({
      orderId: 'ord-3',
      buyerDiscordId: 'buyer-3',
      productId: lineProd.product_id,
      amountJpy: 1500,
      paypayLinkId: 'pp-link-3',
      now: 6000,
    });
    expect(created3.session?.uuid).toBe('stk-3');
    const completed3 = orders.completeOrder('ord-3', 7000);
    expect(completed3?.status).toBe('completed');
    expect(completed3?.completed_at).toBe(7000);
    expect(sessions.getSession('stk-3')?.status).toBe('sold');
    expect(orders.listOrdersByBuyer('buyer-1')).toHaveLength(2);
  });

  it('implements subscription credit accumulation, overdue suspension, and billing-only resume', () => {
    const db = createMemoryDb();
    const groups = new GroupsRepository(db);
    const sessions = new SessionsRepository(db);
    const subs = new SubscriptionsRepository(db);

    const grp = groups.createGroup({
      groupId: 'grp-sub',
      name: 'Sub Group',
      botType: 'bot',
      obMid: 'ob-sub',
      ownerDiscordId: 'sub-user',
      createdAt: 1000,
    });
    sessions.createSession({
      uuid: 'sub-active-bot',
      displayName: 'hex_sub_1',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      ownerDiscordId: 'sub-user',
      groupId: grp.group_id,
      createdAt: 1000,
    });
    sessions.createSession({
      uuid: 'sub-manual-sleep',
      displayName: 'hex_sub_2',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'sleep',
      pausedReason: 'manual',
      ownerDiscordId: 'sub-user',
      groupId: grp.group_id,
      createdAt: 1001,
    });

    const start = 1_000_000;
    const sub = subs.assignSubscription({
      subId: 'sub-1',
      discordUserId: 'sub-user',
      groupId: grp.group_id,
      monthlyPriceJpy: 1000,
      days: 30,
      now: start,
    });
    expect(sub.current_period_end).toBe(start + THIRTY_DAYS_MS);

    const partial = subs.creditPayment('sub-1', 600, start + 1000);
    expect(partial.blocksAdded).toBe(0);
    expect(partial.subscription.paid_total_jpy).toBe(600);
    expect(partial.subscription.credit_jpy).toBe(600);
    expect(partial.subscription.current_period_end).toBe(start + THIRTY_DAYS_MS);

    const extend = subs.creditPayment('sub-1', 1900, start + 2000);
    expect(extend.blocksAdded).toBe(2);
    expect(extend.subscription.paid_total_jpy).toBe(2500);
    expect(extend.subscription.credit_jpy).toBe(500);
    expect(extend.subscription.current_period_end).toBe(start + 3 * THIRTY_DAYS_MS);

    const overdueNow = start + 3 * THIRTY_DAYS_MS + 1;
    const suspendResult = subs.suspendOverdueSubscriptions(overdueNow);
    expect(suspendResult.suspendedSubIds).toEqual(['sub-1']);
    expect(suspendResult.pausedSessionCount).toBe(1);
    expect(subs.getSubscription('sub-1')?.status).toBe('suspended');
    expect(sessions.getSession('sub-active-bot')?.status).toBe('sleep');
    expect(sessions.getSession('sub-active-bot')?.paused_reason).toBe('billing');
    expect(sessions.getSession('sub-manual-sleep')?.paused_reason).toBe('manual');

    const stillShort = subs.creditPayment('sub-1', 400, overdueNow + 1000);
    expect(stillShort.blocksAdded).toBe(0);
    expect(stillShort.subscription.status).toBe('suspended');
    expect(stillShort.subscription.credit_jpy).toBe(900);

    const reactivateAt = overdueNow + 5000;
    const reactivated = subs.creditPayment('sub-1', 200, reactivateAt);
    expect(reactivated.blocksAdded).toBe(1);
    expect(reactivated.resumedSessionCount).toBe(1);
    expect(reactivated.subscription.status).toBe('active');
    expect(reactivated.subscription.credit_jpy).toBe(100);
    expect(reactivated.subscription.current_period_end).toBe(reactivateAt + THIRTY_DAYS_MS);
    expect(sessions.getSession('sub-active-bot')?.status).toBe('active');
    expect(sessions.getSession('sub-active-bot')?.paused_reason).toBeNull();
    expect(sessions.getSession('sub-manual-sleep')?.status).toBe('sleep');
  });

  it('purges 90-day audit_logs, deletes paypay_logs, runs VACUUM INTO backup, resetDataOnly, and fullResetDatabase', async () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, 'main.sqlite');
    const backup1 = path.join(dir, 'backups', 'hot-backup.sqlite');
    const backup2 = path.join(dir, 'backups', 'pre-reset.sqlite');

    const db = openDatabase(dbPath);
    openDbs.push(db);

    const settings = new SettingsRepository(db);
    const perms = new PermissionsRepository(db);
    const groups = new GroupsRepository(db);
    const auditLogs = new AuditLogsRepository(db);
    const paypayLogs = new PayPayLogsRepository(db);

    settings.set('guild_id', 'g-preserve', 1000);
    perms.claimInitialAdmin('admin-keep', 1000);
    perms.grantPermission({
      discordUserId: 'bot-ob-clear',
      role: 'bot_ob',
      maxGroups: 2,
      now: 1000,
    });
    groups.createGroup({
      groupId: 'g-1',
      name: 'Temp Group',
      botType: 'bot',
      obMid: 'ob-1',
      ownerDiscordId: 'bot-ob-clear',
      createdAt: 1000,
    });

    const now = 200 * DAY_MS;
    auditLogs.record({
      auditId: 'a-old',
      category: 'session',
      event: 'old_event',
      summary: '91 days old',
      createdAt: now - 91 * DAY_MS,
    });
    auditLogs.record({
      auditId: 'a-new-1',
      category: 'startup',
      event: 'boot',
      summary: 'recent boot',
      createdAt: now - 2 * DAY_MS,
    });
    auditLogs.record({
      auditId: 'a-new-2',
      category: 'paypay',
      event: 'receive',
      summary: 'recent payment',
      createdAt: now - DAY_MS,
    });

    expect(auditLogs.purgeOlderThan({ maxAgeDays: 90, now })).toBe(1);
    expect(auditLogs.query()).toHaveLength(2);

    paypayLogs.recordLog({
      logId: 'pl-1',
      action: 'send',
      amountJpy: 500,
      paypayLink: 'https://pay.paypay.ne.jp/abc123',
      actorDiscordId: 'admin-keep',
      status: 'success',
      createdAt: now - 10 * DAY_MS,
    });
    paypayLogs.recordLog({
      logId: 'pl-2',
      action: 'refund',
      amountJpy: 500,
      paypayLink: 'https://pay.paypay.ne.jp/def456',
      actorDiscordId: 'admin-keep',
      status: 'success',
      createdAt: now - DAY_MS,
    });
    expect(paypayLogs.listLogs()).toHaveLength(2);
    expect(paypayLogs.deleteLogs({ beforeDays: 5, now })).toBe(1);
    expect(paypayLogs.listLogs()).toHaveLength(1);

    const backedUp = backupDatabase(db, backup1);
    expect(fs.existsSync(backedUp)).toBe(true);
    const backupDb = openDatabase(backedUp);
    openDbs.push(backupDb);
    expect(new SettingsRepository(backupDb).get('guild_id')).toBe('g-preserve');
    expect(new GroupsRepository(backupDb).getGroup('g-1')?.name).toBe('Temp Group');
    backupDb.close();

    resetDataOnly(db);
    expect(settings.get('guild_id')).toBe('g-preserve');
    expect(perms.isAdmin('admin-keep')).toBe(true);
    expect(perms.getPermission('bot-ob-clear')).toBeNull();
    expect(groups.listGroups({ isAdmin: true })).toHaveLength(0);
    expect(auditLogs.query()).toHaveLength(0);
    expect(paypayLogs.listLogs()).toHaveLength(0);

    let runnersStopped = false;
    const resetResult = await fullResetDatabase({
      db,
      dbPath,
      backupPath: backup2,
      stopRunners: async () => {
        runnersStopped = true;
      },
    });
    openDbs.push(resetResult.db);

    expect(runnersStopped).toBe(true);
    expect(fs.existsSync(resetResult.backupPath)).toBe(true);
    expect(new SettingsRepository(resetResult.db).get('guild_id')).toBeNull();
    expect(new PermissionsRepository(resetResult.db).hasAdmin()).toBe(false);
  });
});
