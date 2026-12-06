import { afterEach, describe, expect, it } from 'vitest';
import { encryptSecret } from '../../src/crypto/index.js';
import {
  LineCommandHandler,
  LineOpType,
  MAX_LINE_MESSAGE_LENGTH,
  ResponderCache,
  SessionRunner,
  formatLineResponse,
  resolvePinnedDevice,
  sendFormattedLineResponse,
  splitLineMessage,
} from '../../src/line/index.js';
import { MockLineClient, createTestContext } from './helpers.js';

describe('ResponderCache, LINE commands, auto-bind, and response formatting', () => {
  const openDbs: Array<{ close: () => void; open: boolean }> = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
  });

  it('guarantees single responder per group and fails over when top responder pauses or bans', async () => {
    const ctx = createTestContext();
    openDbs.push(ctx.db);

    ctx.groupsRepo.createGroup({
      groupId: 'grp-1',
      lineGid: 'c_room_1',
      name: 'Alpha',
      botType: 'bot',
      obMid: 'u_ob_1',
      ownerDiscordId: 'disc-1',
    });

    const s1 = ctx.sessionsRepo.createSession({
      uuid: 'sess-top',
      mid: 'u_b1',
      displayName: 'B1',
      authTokenEnc: encryptSecret('tok1', ctx.masterKey),
      purpose: 'managed',
      type: 'bot',
      device: resolvePinnedDevice('managed', 'bot'),
      status: 'active',
      groupId: 'grp-1',
      priority: 10,
      createdAt: 1000,
    });

    const s2 = ctx.sessionsRepo.createSession({
      uuid: 'sess-backup',
      mid: 'u_b2',
      displayName: 'B2',
      authTokenEnc: encryptSecret('tok2', ctx.masterKey),
      purpose: 'managed',
      type: 'bot',
      device: resolvePinnedDevice('managed', 'bot'),
      status: 'active',
      groupId: 'grp-1',
      priority: 20,
      createdAt: 2000,
    });

    const cache = new ResponderCache(ctx.sessionsRepo, { ttlMs: 30_000 });
    const handler = new LineCommandHandler({
      groupsRepo: ctx.groupsRepo,
      sessionsRepo: ctx.sessionsRepo,
      responderCache: cache,
      auditLogsRepo: ctx.auditLogsRepo,
    });

    const c1 = new MockLineClient({ mid: 'u_b1' });
    const c2 = new MockLineClient({ mid: 'u_b2' });
    const r1 = new SessionRunner(s1, c1, {
      db: ctx.db,
      sessionsRepo: ctx.sessionsRepo,
      groupsRepo: ctx.groupsRepo,
      masterKey: ctx.masterKey,
      responderCache: cache,
      commandHandler: handler,
      config: { minSendIntervalMs: 0 },
    });
    const r2 = new SessionRunner(s2, c2, {
      db: ctx.db,
      sessionsRepo: ctx.sessionsRepo,
      groupsRepo: ctx.groupsRepo,
      masterKey: ctx.masterKey,
      responderCache: cache,
      commandHandler: handler,
      config: { minSendIntervalMs: 0 },
    });

    const hiOp = {
      revision: 1,
      type: LineOpType.RECEIVE_MESSAGE,
      message: { id: 'msg1', from: 'u_anyone', to: 'c_room_1', text: '/hi' },
    };

    await r1.handleOperation(hiOp);
    await r2.handleOperation(hiOp);

    expect(c1.sentMessages).toHaveLength(1);
    expect(c2.sentMessages).toHaveLength(0);

    ctx.sessionsRepo.updateSessionStatus('sess-top', 'sleep', 'manual');
    cache.invalidateGroup('grp-1');

    const hiOp2 = {
      revision: 2,
      type: LineOpType.RECEIVE_MESSAGE,
      message: { id: 'msg2', from: 'u_anyone', to: 'c_room_1', text: '/hi' },
    };
    await r1.handleOperation(hiOp2);
    await r2.handleOperation(hiOp2);

    expect(c1.sentMessages).toHaveLength(1);
    expect(c2.sentMessages).toHaveLength(1);
  });

  it('enforces ob_mid authorization on /bot_number and /bind', async () => {
    const ctx = createTestContext();
    openDbs.push(ctx.db);

    ctx.groupsRepo.createGroup({
      groupId: 'grp-bind',
      lineGid: null,
      name: 'BindGroup',
      botType: 'bot',
      obMid: 'u_ob_owner',
      ownerDiscordId: 'disc-1',
    });

    const sess = ctx.sessionsRepo.createSession({
      uuid: 'sess-bind',
      mid: 'u_bot_bind',
      displayName: 'BindBot',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      groupId: 'grp-bind',
      priority: 1,
    });

    const client = new MockLineClient({ mid: 'u_bot_bind' });
    const cache = new ResponderCache(ctx.sessionsRepo);
    const handler = new LineCommandHandler({
      groupsRepo: ctx.groupsRepo,
      sessionsRepo: ctx.sessionsRepo,
      responderCache: cache,
      auditLogsRepo: ctx.auditLogsRepo,
    });

    const nonOwnerBind = await handler.handleCommand({
      client,
      session: sess,
      chatMid: 'c_new_room',
      senderMid: 'u_intruder',
      text: '/bind grp-bind',
    });
    expect(nonOwnerBind).toBe(false);
    expect(ctx.groupsRepo.getGroup('grp-bind')?.line_gid).toBeNull();

    const ownerBind = await handler.handleCommand({
      client,
      session: sess,
      chatMid: 'c_new_room',
      senderMid: 'u_ob_owner',
      text: '/bind grp-bind',
    });
    expect(ownerBind).toBe(true);
    expect(ctx.groupsRepo.getGroup('grp-bind')?.line_gid).toBe('c_new_room');

    const nonOwnerNumber = await handler.handleCommand({
      client,
      session: sess,
      chatMid: 'c_new_room',
      senderMid: 'u_intruder',
      text: '/bot_number',
    });
    expect(nonOwnerNumber).toBe(false);

    const ownerNumber = await handler.handleCommand({
      client,
      session: sess,
      chatMid: 'c_new_room',
      senderMid: 'u_ob_owner',
      text: '/bot_number',
    });
    expect(ownerNumber).toBe(true);
    expect(client.sentMessages[1].text).toContain('Responder #1/1');
  });

  it('auto-accepts NOTIFIED_INVITE_INTO_CHAT, auto-binds group, and handles UNIQUE conflicts gracefully', async () => {
    const ctx = createTestContext();
    openDbs.push(ctx.db);

    ctx.groupsRepo.createGroup({
      groupId: 'grp-already',
      lineGid: 'c_shared_room',
      name: 'ExistingGroup',
      botType: 'bot',
      obMid: 'u_ob_1',
      ownerDiscordId: 'disc-1',
    });
    ctx.groupsRepo.createGroup({
      groupId: 'grp-new',
      lineGid: null,
      name: 'NewGroup',
      botType: 'bot',
      obMid: 'u_ob_2',
      ownerDiscordId: 'disc-2',
    });

    const sessNew = ctx.sessionsRepo.createSession({
      uuid: 'sess-new',
      mid: 'u_bot_new',
      displayName: 'NewBot',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      groupId: 'grp-new',
      priority: 1,
    });

    const client = new MockLineClient({ mid: 'u_bot_new' });
    const cache = new ResponderCache(ctx.sessionsRepo);
    const handler = new LineCommandHandler({
      groupsRepo: ctx.groupsRepo,
      sessionsRepo: ctx.sessionsRepo,
      responderCache: cache,
      auditLogsRepo: ctx.auditLogsRepo,
    });
    const runner = new SessionRunner(sessNew, client, {
      db: ctx.db,
      sessionsRepo: ctx.sessionsRepo,
      groupsRepo: ctx.groupsRepo,
      auditLogsRepo: ctx.auditLogsRepo,
      masterKey: ctx.masterKey,
      responderCache: cache,
      commandHandler: handler,
    });

    await runner.handleOperation({
      revision: 1,
      type: LineOpType.NOTIFIED_INVITE_INTO_CHAT,
      param1: 'c_shared_room',
    });

    expect(client.acceptedChats).toEqual(['c_shared_room']);
    expect(ctx.groupsRepo.getGroup('grp-new')?.line_gid).toBeNull();
    const conflicts = ctx.auditLogsRepo.query({ event: 'group_bind_conflict' });
    expect(conflicts).toHaveLength(1);

    await runner.handleOperation({
      revision: 2,
      type: LineOpType.NOTIFIED_INVITE_INTO_CHAT,
      param1: 'c_fresh_room',
    });

    expect(client.acceptedChats).toEqual(['c_shared_room', 'c_fresh_room']);
    expect(ctx.groupsRepo.getGroup('grp-new')?.line_gid).toBe('c_fresh_room');
  });

  it('appends id:[6-char] suffix and handles >9994-char splitting and text-file fallback', async () => {
    const formatted = formatLineResponse('hello');
    expect(formatted).toMatch(/^hello\nid:\[[A-Za-z0-9]{6}\]$/);

    const longBody = 'A'.repeat(MAX_LINE_MESSAGE_LENGTH + 500);
    const chunks = splitLineMessage(longBody, MAX_LINE_MESSAGE_LENGTH, 'AbCd12');
    expect(chunks.length).toBe(2);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(MAX_LINE_MESSAGE_LENGTH);
      expect(chunk.endsWith('\nid:[AbCd12]')).toBe(true);
    }

    const client = new MockLineClient();
    const splitRes = await sendFormattedLineResponse({
      client,
      to: 'c_room_1',
      body: longBody,
      overflowStrategy: 'split',
    });
    expect(splitRes.mode).toBe('split');
    expect(client.sentMessages).toHaveLength(2);

    const veryLongBody = 'B'.repeat(MAX_LINE_MESSAGE_LENGTH * 4);
    const fileRes = await sendFormattedLineResponse({
      client,
      to: 'c_room_1',
      body: veryLongBody,
      overflowStrategy: 'split_then_file',
      maxSplitChunks: 3,
    });
    expect(fileRes.mode).toBe('file');
    expect(client.sentTextFiles).toHaveLength(1);
    expect(client.sentTextFiles[0].content).toMatch(/id:\[[A-Za-z0-9]{6}\]$/);
  });
});
