import { afterEach, describe, expect, it } from 'vitest';
import { encryptSecret } from '../../src/crypto/index.js';
import {
  LineCommandHandler,
  LineOpType,
  ResponderCache,
  SendThrottler,
  SessionManager,
  SessionRunner,
  TokenBucketLimiter,
} from '../../src/line/index.js';
import { MockLineClient, MockLineClientFactory, createTestContext } from './helpers.js';

describe('TokenBucketLimiter, SendThrottler, and SessionManager lifecycle', () => {
  const openDbs: Array<{ close: () => void; open: boolean }> = [];
  const managers: SessionManager[] = [];

  afterEach(async () => {
    while (managers.length > 0) {
      const manager = managers.pop();
      if (manager) {
        await manager.stopAll();
      }
    }
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
  });

  it('drops flood bursts silently and cleans up expired token buckets by TTL', async () => {
    let nowMs = 10_000;
    const limiter = new TokenBucketLimiter({
      capacity: 2,
      refillPerSec: 1,
      entryTtlMs: 5000,
      now: () => nowMs,
    });

    expect(limiter.consume('g:c1')).toBe(true);
    expect(limiter.consume('g:c1')).toBe(true);
    expect(limiter.consume('g:c1')).toBe(false);
    expect(limiter.size).toBe(1);

    nowMs += 1000;
    expect(limiter.consume('g:c1')).toBe(true);

    nowMs += 5000;
    expect(limiter.cleanup()).toBe(1);
    expect(limiter.size).toBe(0);

    const ctx = createTestContext();
    openDbs.push(ctx.db);
    ctx.groupsRepo.createGroup({
      groupId: 'g-flood',
      lineGid: 'c_flood',
      name: 'Flood',
      botType: 'bot',
      obMid: 'u_ob',
      ownerDiscordId: 'disc-1',
    });
    const sess = ctx.sessionsRepo.createSession({
      uuid: 's-flood',
      mid: 'u_bot',
      displayName: 'FloodBot',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      groupId: 'g-flood',
    });
    const client = new MockLineClient({ mid: 'u_bot' });
    const cache = new ResponderCache(ctx.sessionsRepo);
    const runner = new SessionRunner(sess, client, {
      db: ctx.db,
      sessionsRepo: ctx.sessionsRepo,
      groupsRepo: ctx.groupsRepo,
      masterKey: ctx.masterKey,
      responderCache: cache,
      commandHandler: new LineCommandHandler({
        groupsRepo: ctx.groupsRepo,
        sessionsRepo: ctx.sessionsRepo,
        responderCache: cache,
      }),
      floodLimiter: new TokenBucketLimiter({ capacity: 2, refillPerSec: 0.1, now: () => nowMs }),
      config: { minSendIntervalMs: 0, now: () => nowMs },
    });

    for (let i = 1; i <= 5; i++) {
      await runner.handleOperation({
        revision: i,
        type: LineOpType.RECEIVE_MESSAGE,
        message: { id: `m_${i}`, from: 'u_spammer', to: 'c_flood', text: '/hi' },
      });
    }
    expect(client.sentMessages).toHaveLength(2);
    expect(runner.getMetrics().floodDropped).toBe(3);
  });

  it('throttles outbound sends via SendThrottler', async () => {
    const timestamps: number[] = [];
    const throttler = new SendThrottler(40);
    await Promise.all([
      throttler.schedule(async () => {
        timestamps.push(Date.now());
      }),
      throttler.schedule(async () => {
        timestamps.push(Date.now());
      }),
      throttler.schedule(async () => {
        timestamps.push(Date.now());
      }),
    ]);
    expect(timestamps).toHaveLength(3);
    expect(timestamps[2] - timestamps[0]).toBeGreaterThanOrEqual(55);
  });

  it('manages active sessions, keeps stock offline, and handles billing vs manual pause', async () => {
    const ctx = createTestContext();
    openDbs.push(ctx.db);

    ctx.groupsRepo.createGroup({
      groupId: 'grp-m1',
      lineGid: 'c_m1',
      name: 'ManagedGroup',
      botType: 'bot',
      obMid: 'u_ob',
      ownerDiscordId: 'disc-1',
    });

    ctx.sessionsRepo.createSession({
      uuid: 'managed-active',
      mid: 'u_ma',
      displayName: 'ManagedA',
      authTokenEnc: encryptSecret('tok-ma', ctx.masterKey),
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      groupId: 'grp-m1',
      priority: 10,
    });

    ctx.sessionsRepo.createSession({
      uuid: 'managed-manual-sleep',
      mid: 'u_ms',
      displayName: 'ManualSleep',
      authTokenEnc: encryptSecret('tok-ms', ctx.masterKey),
      purpose: 'managed',
      type: 'self',
      device: 'IOSIPAD',
      status: 'sleep',
      pausedReason: 'manual',
      groupId: 'grp-m1',
      priority: 20,
    });

    ctx.sessionsRepo.createSession({
      uuid: 'stock-offline',
      mid: 'u_stock',
      displayName: 'Stock1',
      authTokenEnc: encryptSecret('tok-stock', ctx.masterKey),
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'stock',
      groupId: null,
    });

    const factory = new MockLineClientFactory();
    const maClient = new MockLineClient({ mid: 'u_ma', authToken: 'tok-ma' });
    maClient.setFetchOpsHandler(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
      return [];
    });
    factory.setClientForToken('tok-ma', maClient);

    const manager = new SessionManager({
      db: ctx.db,
      masterKey: ctx.masterKey,
      clientFactory: factory,
      runnerConfig: { minSendIntervalMs: 0, initialBackoffMs: 50, maxBackoffMs: 200 },
    });
    managers.push(manager);

    const started = await manager.startAllActive();
    expect(started.started).toEqual(['managed-active']);
    expect(manager.getRunningCount()).toBe(1);
    expect(factory.tokenCalls.map((c) => c.device)).toEqual(['DESKTOPWIN']);
    expect(await manager.startSession('stock-offline')).toBe(false);

    const pausedBilling = await manager.pauseGroupForBilling('grp-m1');
    expect(pausedBilling).toBe(1);
    expect(manager.getRunningCount()).toBe(0);
    expect(ctx.sessionsRepo.getSession('managed-active')?.paused_reason).toBe('billing');
    expect(ctx.sessionsRepo.getSession('managed-manual-sleep')?.paused_reason).toBe('manual');

    const resumedBilling = await manager.resumeGroupBilling('grp-m1');
    expect(resumedBilling).toBe(1);
    expect(manager.getRunningCount()).toBe(1);
    expect(ctx.sessionsRepo.getSession('managed-active')?.status).toBe('active');
    expect(ctx.sessionsRepo.getSession('managed-manual-sleep')?.status).toBe('sleep');

    await manager.pauseSession('managed-active', 'manual');
    expect(manager.getRunningCount()).toBe(0);
    expect(ctx.sessionsRepo.getSession('managed-active')?.status).toBe('sleep');

    await manager.resumeSession('managed-active');
    expect(manager.getRunningCount()).toBe(1);
    expect(ctx.sessionsRepo.getSession('managed-active')?.status).toBe('active');

    const qrSeen: string[] = [];
    const loggedInStock = await manager.loginWithQr({
      type: 'bot',
      purpose: 'stock',
      onQrUrl: (url) => {
        qrSeen.push(url);
      },
    });
    expect(qrSeen).toEqual(['line://au/q/mock-qr']);
    expect(loggedInStock.device).toBe('ANDROID');
    expect(loggedInStock.status).toBe('stock');
    expect(manager.getRunningCount()).toBe(1);

    const loggedInSelf = await manager.loginWithEmail({
      email: 'bot@example.com',
      password: 'SecretPassword123',
      type: 'self',
      purpose: 'managed',
      groupId: 'grp-m1',
      ownerDiscordId: 'disc-1',
    });
    expect(loggedInSelf.device).toBe('IOSIPAD');
    expect(loggedInSelf.password_enc).toBeTruthy();
    expect(manager.getRunningCount()).toBe(2);

    const metrics = manager.getMetrics();
    expect(metrics.runningCount).toBe(2);
    expect(metrics.sessions).toHaveLength(2);

    expect(await manager.logoutSession(loggedInSelf.uuid)).toBe(true);
    expect(ctx.sessionsRepo.getSession(loggedInSelf.uuid)).toBeNull();
    expect(manager.getRunningCount()).toBe(1);
  });
});
