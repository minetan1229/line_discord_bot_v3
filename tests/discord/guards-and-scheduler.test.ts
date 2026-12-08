import { afterEach, describe, expect, it } from 'vitest';
import {
  AsyncSemaphore,
  BackgroundScheduler,
  CooldownGuard,
  InFlightLock,
} from '../../src/discord/index.js';
import { createDiscordTestContext } from './helpers.js';

describe('Guards (CooldownGuard, InFlightLock, AsyncSemaphore) and BackgroundScheduler', () => {
  const openDbs: Array<{ close: () => void; open: boolean }> = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
  });

  it('enforces per-user cooldowns, /ping 3/min rolling limit, and cleans up expired TTL entries', () => {
    let now = 1_000_000;
    const guard = new CooldownGuard({ now: () => now });

    expect(guard.checkCooldown('cmd:u1:shop_list', 2_000).allowed).toBe(true);
    const blocked = guard.checkCooldown('cmd:u1:shop_list', 2_000);
    expect(blocked.allowed).toBe(false);
    expect(blocked.retryAfterMs).toBe(2_000);

    now += 2_001;
    expect(guard.checkCooldown('cmd:u1:shop_list', 2_000).allowed).toBe(true);

    expect(guard.checkRollingLimit('ping:u1', 3, 60_000).allowed).toBe(true);
    now += 1_000;
    expect(guard.checkRollingLimit('ping:u1', 3, 60_000).allowed).toBe(true);
    now += 1_000;
    expect(guard.checkRollingLimit('ping:u1', 3, 60_000).allowed).toBe(true);

    const fourth = guard.checkRollingLimit('ping:u1', 3, 60_000);
    expect(fourth.allowed).toBe(false);
    expect(fourth.retryAfterMs).toBeGreaterThan(0);

    expect(guard.getEntryCount()).toBe(2);

    now += 65_000;
    const removed = guard.cleanup(60_000);
    expect(removed).toBe(2);
    expect(guard.getEntryCount()).toBe(0);
  });

  it('prevents concurrent execution via InFlightLock and releases on error', async () => {
    const lock = new InFlightLock();
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = lock.run('paypay_buy:u1', async () => {
      await firstGate;
      return 'done';
    });

    expect(lock.isLocked('paypay_buy:u1')).toBe(true);
    const p2 = await lock.run('paypay_buy:u1', async () => 'second');
    expect(p2.acquired).toBe(false);

    releaseFirst();
    const res1 = await p1;
    expect(res1).toEqual({ acquired: true, value: 'done' });
    expect(lock.isLocked('paypay_buy:u1')).toBe(false);

    await expect(
      lock.run('paypay_buy:u1', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(lock.isLocked('paypay_buy:u1')).toBe(false);
  });

  it('bounds concurrency via AsyncSemaphore', async () => {
    const sem = new AsyncSemaphore(2);
    let current = 0;
    let maxObserved = 0;

    await Promise.all(
      Array.from({ length: 6 }, () =>
        sem.run(async () => {
          current++;
          maxObserved = Math.max(maxObserved, current);
          await new Promise((resolve) => setTimeout(resolve, 15));
          current--;
        }),
      ),
    );

    expect(maxObserved).toBe(2);
    expect(sem.activeCount).toBe(0);
    expect(sem.queuedCount).toBe(0);
  });

  it('sweeps expired stock reservations, suspends overdue subscriptions with billing pause, and purges 90-day audit logs', async () => {
    const ctx = createDiscordTestContext();
    openDbs.push(ctx.db);

    const now = ctx.nowMs.value;

    ctx.repos.sessionsRepo.createSession({
      uuid: 'stock-expired',
      displayName: 'hex_exp',
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'reserved',
      reservedUntil: now - 10_000,
    });
    ctx.repos.sessionsRepo.createSession({
      uuid: 'stock-valid',
      displayName: 'hex_val',
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'reserved',
      reservedUntil: now + 60_000,
    });

    const grp = ctx.repos.groupsRepo.createGroup({
      groupId: 'grp-sub-1',
      name: 'Sub Group',
      botType: 'bot',
      obMid: 'u_ob_1',
      ownerDiscordId: 'owner-1',
      createdAt: now - 40 * 86_400_000,
    });

    ctx.repos.sessionsRepo.createSession({
      uuid: 'managed-1',
      displayName: 'hex_m1',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      ownerDiscordId: 'owner-1',
      groupId: grp.group_id,
    });

    const sub = ctx.repos.subscriptionsRepo.assignSubscription({
      subId: 'sub-overdue-1',
      discordUserId: 'owner-1',
      groupId: grp.group_id,
      monthlyPriceJpy: 3000,
      days: 30,
      now: now - 31 * 86_400_000,
    });

    ctx.repos.auditLogsRepo.record({
      category: 'startup',
      event: 'old_event',
      summary: '95 days old',
      createdAt: now - 95 * 86_400_000,
    });

    const scheduler = new BackgroundScheduler({
      sessionsRepo: ctx.repos.sessionsRepo,
      subscriptionsRepo: ctx.repos.subscriptionsRepo,
      auditLogsRepo: ctx.repos.auditLogsRepo,
      sessionManager: ctx.sessionManager,
      now: () => now,
    });

    const released = scheduler.sweepExpiredReservations();
    expect(released).toBe(1);
    expect(ctx.repos.sessionsRepo.getSession('stock-expired')?.status).toBe('stock');
    expect(ctx.repos.sessionsRepo.getSession('stock-valid')?.status).toBe('reserved');

    const suspended = await scheduler.checkOverdueSubscriptions();
    expect(suspended.suspendedSubIds).toEqual([sub.sub_id]);
    expect(suspended.pausedSessionCount).toBe(1);
    expect(ctx.repos.subscriptionsRepo.getSubscription(sub.sub_id)?.status).toBe('suspended');

    const m1 = ctx.repos.sessionsRepo.getSession('managed-1');
    expect(m1?.status).toBe('sleep');
    expect(m1?.paused_reason).toBe('billing');

    const purged = scheduler.purgeOldAuditLogs();
    expect(purged).toBe(1);
    const remainingOld = ctx.repos.auditLogsRepo
      .query({ event: 'old_event' });
    expect(remainingOld).toHaveLength(0);

    ctx.repos.auditLogsRepo.record({
      category: 'startup',
      event: 'kept_old_event',
      summary: '120 days old kept',
      createdAt: now - 120 * 86_400_000,
    });
    const keepAllScheduler = new BackgroundScheduler({
      sessionsRepo: ctx.repos.sessionsRepo,
      subscriptionsRepo: ctx.repos.subscriptionsRepo,
      auditLogsRepo: ctx.repos.auditLogsRepo,
      sessionManager: ctx.sessionManager,
      auditMaxAgeDays: 0,
      now: () => now,
    });
    expect(keepAllScheduler.purgeOldAuditLogs()).toBe(0);
    expect(ctx.repos.auditLogsRepo.query({ event: 'kept_old_event' })).toHaveLength(1);
  });
});
