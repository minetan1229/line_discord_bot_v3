import { afterEach, describe, expect, it, vi } from 'vitest';
import { decryptSecret, encryptSecret } from '../../src/crypto/index.js';
import {
  LineCommandHandler,
  LineOpType,
  ResponderCache,
  SessionRunner,
  classifyLineError,
  normalizeOpType,
  resolvePinnedDevice,
} from '../../src/line/index.js';
import { MockLineClient, createTestContext } from './helpers.js';

describe('LINE fast-path, SessionRunner, backoff, and authtoken persistence', () => {
  const openDbs: Array<{ close: () => void; open: boolean }> = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
  });

  function setupRunnerEnv(options: {
    type?: 'bot' | 'self';
    lastOpRevision?: number;
    groupId?: string | null;
    lineGid?: string | null;
    obMid?: string;
    initialBackoffMs?: number;
    maxBackoffMs?: number;
    selfMessageTtlMs?: number;
    now?: () => number;
    sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
    debug?: boolean;
    onDebugLog?: (scope: string, message: string, meta?: Record<string, unknown>) => void;
  } = {}) {
    const ctx = createTestContext();
    openDbs.push(ctx.db);

    const groupId = options.groupId === undefined ? 'grp-1' : options.groupId;
    if (groupId) {
      ctx.groupsRepo.createGroup({
        groupId,
        lineGid: options.lineGid === undefined ? 'c_room_1' : options.lineGid,
        name: 'Test Group',
        botType: options.type ?? 'bot',
        obMid: options.obMid ?? 'u_owner_1',
        ownerDiscordId: 'discord-owner-1',
      });
    }

    const sessionType = options.type ?? 'bot';
    const session = ctx.sessionsRepo.createSession({
      uuid: 'sess-1',
      mid: 'u_bot_1',
      displayName: 'BotOne',
      authTokenEnc: encryptSecret('initial-token', ctx.masterKey),
      purpose: 'managed',
      type: sessionType,
      device: resolvePinnedDevice('managed', sessionType),
      status: 'active',
      groupId,
      priority: 10,
      lastOpRevision: options.lastOpRevision ?? 0,
    });

    const client = new MockLineClient({ mid: 'u_bot_1', authToken: 'initial-token' });
    const responderCache = new ResponderCache(ctx.sessionsRepo);
    const commandHandler = new LineCommandHandler({
      groupsRepo: ctx.groupsRepo,
      sessionsRepo: ctx.sessionsRepo,
      responderCache,
      auditLogsRepo: ctx.auditLogsRepo,
    });

    const runner = new SessionRunner(session, client, {
      db: ctx.db,
      sessionsRepo: ctx.sessionsRepo,
      groupsRepo: ctx.groupsRepo,
      auditLogsRepo: ctx.auditLogsRepo,
      masterKey: ctx.masterKey,
      responderCache,
      commandHandler,
      config: {
        minSendIntervalMs: 0,
        initialBackoffMs: options.initialBackoffMs ?? 1000,
        maxBackoffMs: options.maxBackoffMs ?? 60_000,
        selfMessageTtlMs: options.selfMessageTtlMs ?? 300_000,
        debug: options.debug,
        onDebugLog: options.onDebugLog,
        now: options.now,
        sleep: options.sleep,
      },
    });

    return { ctx, session, client, runner, responderCache };
  }

  it('pins devices strictly by purpose and type', () => {
    expect(resolvePinnedDevice('stock', 'bot')).toBe('ANDROID');
    expect(resolvePinnedDevice('stock', 'self')).toBe('ANDROID');
    expect(resolvePinnedDevice('managed', 'bot')).toBe('DESKTOPWIN');
    expect(resolvePinnedDevice('managed', 'self')).toBe('IOSIPAD');
  });

  it('discards non-slash messages in O(1) without DB queries', async () => {
    const { ctx, client, runner } = setupRunnerEnv({ type: 'bot' });
    const getSessionSpy = vi.spyOn(ctx.sessionsRepo, 'getSession');
    const findResponderSpy = vi.spyOn(ctx.sessionsRepo, 'findActiveResponder');

    client.enqueueOps([
      {
        revision: 10,
        type: LineOpType.RECEIVE_MESSAGE,
        message: { id: 'm1', from: 'u_user', to: 'c_room_1', text: 'hello world' },
      },
      {
        revision: 11,
        type: 'RECEIVE_MESSAGE',
        message: { id: 'm2', from: 'u_user', to: 'c_room_1', text: 'not a command /hi' },
      },
    ]);

    await runner.pollOnce();

    expect(client.sentMessages).toHaveLength(0);
    expect(getSessionSpy).not.toHaveBeenCalled();
    expect(findResponderSpy).not.toHaveBeenCalled();
    expect(ctx.sessionsRepo.getSession('sess-1')?.last_op_revision).toBe(11);
  });

  it('filters op types by bot vs self and prevents self-send reply loops via TTL set', async () => {
    let nowMs = 1_000;
    const botEnv = setupRunnerEnv({ type: 'bot', now: () => nowMs });
    botEnv.client.enqueueOps([
      {
        revision: 1,
        type: LineOpType.SEND_MESSAGE,
        message: { id: 'm_send', from: 'u_bot_1', to: 'c_room_1', text: '/hi' },
      },
      {
        revision: 2,
        type: LineOpType.SEND_MESSAGE_RECEIPT,
      },
    ]);
    await botEnv.runner.pollOnce();
    expect(botEnv.client.sentMessages).toHaveLength(0);

    const selfEnv = setupRunnerEnv({ type: 'self', selfMessageTtlMs: 5000, now: () => nowMs });
    selfEnv.client.enqueueOps([
      {
        revision: 5,
        type: LineOpType.SEND_MESSAGE,
        message: { id: 'm_self_cmd', from: 'u_bot_1', to: 'c_room_1', text: '/hi' },
      },
      {
        revision: 6,
        type: LineOpType.RECEIVE_MESSAGE_RECEIPT,
      },
    ]);
    await selfEnv.runner.pollOnce();
    expect(selfEnv.client.sentMessages).toHaveLength(1);
    expect(selfEnv.runner.isRecentlySentMessage('sent_1')).toBe(true);

    selfEnv.client.enqueueOps([
      {
        revision: 7,
        type: LineOpType.SEND_MESSAGE,
        message: { id: 'sent_1', from: 'u_bot_1', to: 'c_room_1', text: '/hi' },
      },
    ]);
    await selfEnv.runner.pollOnce();
    expect(selfEnv.client.sentMessages).toHaveLength(1);

    nowMs += 5001;
    expect(selfEnv.runner.isRecentlySentMessage('sent_1')).toBe(false);
  });

  it('deduplicates operations using persisted last_op_revision', async () => {
    const { ctx, client, runner } = setupRunnerEnv({ type: 'bot', lastOpRevision: 50 });
    client.enqueueOps([
      {
        revision: 49,
        type: LineOpType.RECEIVE_MESSAGE,
        message: { id: 'm_old_1', from: 'u_user', to: 'c_room_1', text: '/hi' },
      },
      {
        revision: 50,
        type: LineOpType.RECEIVE_MESSAGE,
        message: { id: 'm_old_2', from: 'u_user', to: 'c_room_1', text: '/hi' },
      },
      {
        revision: 52,
        type: LineOpType.RECEIVE_MESSAGE,
        message: { id: 'm_new', from: 'u_user', to: 'c_room_1', text: '/hi' },
      },
    ]);

    await runner.pollOnce();

    expect(client.sentMessages).toHaveLength(1);
    expect(ctx.sessionsRepo.getSession('sess-1')?.last_op_revision).toBe(52);
  });

  it('computes bounded exponential backoff 1s -> 2s -> ... max 60s and recovers on success', async () => {
    const sleepCalls: number[] = [];
    let attempt = 0;
    const { ctx, client, runner } = setupRunnerEnv({
      initialBackoffMs: 1000,
      maxBackoffMs: 60_000,
      sleep: async (ms) => {
        sleepCalls.push(ms);
      },
    });

    expect(runner.computeBackoffMs(1)).toBe(1000);
    expect(runner.computeBackoffMs(2)).toBe(2000);
    expect(runner.computeBackoffMs(3)).toBe(4000);
    expect(runner.computeBackoffMs(6)).toBe(32000);
    expect(runner.computeBackoffMs(7)).toBe(60000);
    expect(runner.computeBackoffMs(10)).toBe(60000);

    client.setFetchOpsHandler(async () => {
      attempt++;
      if (attempt <= 4) {
        throw new Error('ECONNRESET transient network error');
      }
      if (attempt === 5) {
        return [
          {
            revision: 1,
            type: LineOpType.RECEIVE_MESSAGE,
            message: { id: 'm_ok', from: 'u_user', to: 'c_room_1', text: '/hi' },
          },
        ];
      }
      await runner.stop();
      return [];
    });

    runner.start();
    await vi.waitFor(() => {
      expect(client.sentMessages).toHaveLength(1);
    });
    await runner.stop();

    expect(sleepCalls).toEqual([1000, 2000, 4000, 8000]);
    expect(ctx.sessionsRepo.getSession('sess-1')?.status).toBe('active');
  });

  it('classifies TalkException ban/expired, isolates failure to that runner, and persists update:authtoken', async () => {
    expect(classifyLineError({ data: { code: 'ABUSE_BLOCK', reason: 'frozen' } })).toBe('ban');
    expect(classifyLineError({ data: { code: 'AUTHENTICATION_FAILED' } })).toBe('expired');
    expect(classifyLineError(new Error('ETIMEDOUT'))).toBe('transient');
    expect(normalizeOpType('NOTIFIED_INVITE_INTO_CHAT')).toBe(LineOpType.NOTIFIED_INVITE_INTO_CHAT);

    const envA = setupRunnerEnv({
      sleep: async () => {},
    });
    const envB = setupRunnerEnv({
      sleep: async () => {},
    });

    envA.client.setFetchOpsHandler(async () => {
      throw { data: { code: 'ABUSE_BLOCK', reason: 'account freeze' } };
    });

    let envBPolls = 0;
    envB.client.setFetchOpsHandler(async () => {
      envBPolls++;
      if (envBPolls === 1) {
        await envB.client.emitAuthTokenUpdate('rotated-token-v2');
      }
      if (envBPolls >= 3) {
        await envB.runner.stop();
      }
      return [];
    });

    envA.runner.start();
    envB.runner.start();

    await vi.waitFor(() => {
      expect(envA.runner.isRunning).toBe(false);
      expect(envBPolls).toBeGreaterThanOrEqual(3);
    });
    await envB.runner.stop();

    expect(envA.ctx.sessionsRepo.getSession('sess-1')?.status).toBe('ban');
    expect(envA.client.disconnectCount).toBeGreaterThanOrEqual(1);

    const updatedB = envB.ctx.sessionsRepo.getSession('sess-1');
    expect(updatedB?.status).toBe('active');
    expect(decryptSecret(updatedB?.auth_token_enc ?? '', envB.ctx.masterKey)).toBe('rotated-token-v2');
  });

  it('emits LINE debug logs and forwards linejs internal log events when debug mode is enabled', async () => {
    const debugLogs: Array<{ scope: string; message: string; meta?: Record<string, unknown> }> = [];
    const env = setupRunnerEnv({
      debug: true,
      onDebugLog: (scope, message, meta) => {
        debugLogs.push({ scope, message, meta });
      },
    });

    let polls = 0;
    env.client.setFetchOpsHandler(async () => {
      polls++;
      if (polls === 1) {
        env.client.emitLog('request', { method: 'sync', revision: 0 });
        return [
          {
            revision: 1,
            type: LineOpType.RECEIVE_MESSAGE,
            message: { id: 'm_dbg', from: 'u_user', to: 'c_room_1', text: '/hi' },
          },
        ];
      }
      await env.runner.stop();
      return [];
    });

    env.runner.start();
    await vi.waitFor(() => {
      expect(env.client.sentMessages).toHaveLength(1);
    });
    await env.runner.stop();

    expect(debugLogs.some((l) => l.message.includes('runner_started'))).toBe(true);
    expect(debugLogs.some((l) => l.message.includes('linejs:request'))).toBe(true);
    expect(debugLogs.some((l) => l.message.includes('command_handled'))).toBe(true);
    expect(debugLogs.some((l) => l.message.includes('runner_stopping'))).toBe(true);
  });
});
