import { MessageFlags } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildAllCommandPayloads,
  buildCommandSpecs,
  CONFIRM_LOGOUT_LINE_PREFIX,
  CONFIRM_LOGS_DELETE_PREFIX,
  DB_RESET_MODAL_PREFIX,
  PAYPAY_BUY_MODAL_PREFIX,
  SUB_PAY_MODAL_PREFIX,
} from '../../src/discord/index.js';
import {
  createDiscordTestContext,
  FakeTextChannel,
  makeAutocompleteInteraction,
  makeButtonInteraction,
  makeChatInputInteraction,
  makeModalSubmitInteraction,
} from './helpers.js';

const EXPECTED_COMMANDS = [
  'help',
  'ping',
  'sys',
  'logs',
  'logs_delete',
  'backup_db',
  'db_reset',
  'restart',
  'set_admin',
  'set_server',
  'grant_permission',
  'set_5sim_api_key',
  '5sim_status',
  'create_line',
  'login_line',
  'logout_line',
  'pause_line',
  'bot_list_line',
  'create_group_id',
  'change_group',
  'del_group_id',
  'shop_list',
  'paypay_buy',
  'my_orders',
  'paypay_login',
  'paypay_status',
  'shop_manage',
  'paypay_send',
  'paypay_refund',
  'sub_manage',
  'sub_status',
  'sub_pay',
] as const;

describe('Slash commands, RBAC, IDOR isolation, autocomplete, modals, and confirmations', () => {
  const openDbs: Array<{ close: () => void; open: boolean }> = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
  });

  it('builds all 32 slash commands with autocomplete enabled on uuid, group, product, order_id, log_id, sub_id', () => {
    const specs = buildCommandSpecs();
    const payloads = buildAllCommandPayloads();
    expect(specs).toHaveLength(32);
    expect(payloads).toHaveLength(32);

    const names = payloads.map((p) => p.name);
    for (const expected of EXPECTED_COMMANDS) {
      expect(names).toContain(expected);
    }

    const byName = new Map(payloads.map((p) => [p.name, p]));
    const assertAutocomplete = (cmdName: string, optName: string) => {
      const cmd = byName.get(cmdName);
      expect(cmd).toBeDefined();
      const opt = (cmd?.options ?? []).find((o) => o.name === optName) as
        | { autocomplete?: boolean }
        | undefined;
      expect(opt?.autocomplete).toBe(true);
    };

    assertAutocomplete('logout_line', 'uuid');
    assertAutocomplete('pause_line', 'uuid');
    assertAutocomplete('pause_line', 'group');
    assertAutocomplete('change_group', 'uuid');
    assertAutocomplete('change_group', 'group');
    assertAutocomplete('del_group_id', 'group');
    assertAutocomplete('bot_list_line', 'group');
    assertAutocomplete('login_line', 'group');
    assertAutocomplete('create_line', 'group');
    assertAutocomplete('paypay_buy', 'product');
    assertAutocomplete('shop_manage', 'product');
    assertAutocomplete('paypay_refund', 'order_id');
    assertAutocomplete('paypay_refund', 'log_id');
    assertAutocomplete('sub_manage', 'sub_id');
    assertAutocomplete('sub_manage', 'group');
    assertAutocomplete('sub_status', 'sub_id');
    assertAutocomplete('sub_pay', 'sub_id');
  });

  it('enforces /set_admin one-time atomic lock and role-based access control', async () => {
    const ctx = createDiscordTestContext();
    openDbs.push(ctx.db);

    const first = makeChatInputInteraction({ commandName: 'set_admin', userId: 'admin-1' });
    await ctx.bot.handleInteraction(first.interaction);
    expect(first.calls[0]).toBe('deferReply');
    expect(first.deferCalls[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(ctx.repos.permissionsRepo.isAdmin('admin-1')).toBe(true);

    const second = makeChatInputInteraction({ commandName: 'set_admin', userId: 'user-2' });
    await ctx.bot.handleInteraction(second.interaction);
    expect(second.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect(ctx.repos.permissionsRepo.isAdmin('user-2')).toBe(false);

    const commonDenied = makeChatInputInteraction({ commandName: 'sys', userId: 'user-2' });
    await ctx.bot.handleInteraction(commonDenied.interaction);
    expect(commonDenied.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });
    expect((commonDenied.replies[0] as { content: string }).content).toContain('admin');

    const botObDenied = makeChatInputInteraction({ commandName: 'create_group_id', userId: 'user-2' });
    await ctx.bot.handleInteraction(botObDenied.interaction);
    expect(botObDenied.replies[0]).toMatchObject({ flags: MessageFlags.Ephemeral });

    const commonAllowed = makeChatInputInteraction({ commandName: 'help', userId: 'user-2' });
    await ctx.bot.handleInteraction(commonAllowed.interaction);
    expect(commonAllowed.calls[0]).toBe('deferReply');
    expect(commonAllowed.editReplies[0] as string).toContain('/shop_list');
    expect(commonAllowed.editReplies[0] as string).not.toContain('/sys');
  });

  it('prevents IDOR across bot_ob owners in handlers and caps autocomplete at 25 items', async () => {
    const ctx = createDiscordTestContext();
    openDbs.push(ctx.db);

    ctx.repos.permissionsRepo.claimInitialAdmin('admin-1');
    ctx.repos.permissionsRepo.grantPermission({
      discordUserId: 'ob-a',
      role: 'bot_ob',
      maxGroups: 5,
    });
    ctx.repos.permissionsRepo.grantPermission({
      discordUserId: 'ob-b',
      role: 'bot_ob',
      maxGroups: 5,
    });

    const grpA = ctx.repos.groupsRepo.createGroup({
      groupId: 'grp-a',
      name: 'Group A',
      botType: 'bot',
      obMid: 'mid_a',
      ownerDiscordId: 'ob-a',
    });
    const grpB = ctx.repos.groupsRepo.createGroup({
      groupId: 'grp-b',
      name: 'Group B',
      botType: 'bot',
      obMid: 'mid_b',
      ownerDiscordId: 'ob-b',
    });

    for (let i = 0; i < 30; i++) {
      ctx.repos.sessionsRepo.createSession({
        uuid: `sess-a-${i}`,
        displayName: `hex_a_${i}`,
        purpose: 'managed',
        type: 'bot',
        device: 'DESKTOPWIN',
        status: 'active',
        ownerDiscordId: 'ob-a',
        groupId: grpA.group_id,
        createdAt: 1000 + i,
      });
    }
    ctx.repos.sessionsRepo.createSession({
      uuid: 'sess-b-1',
      displayName: 'hex_b_1',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      ownerDiscordId: 'ob-b',
      groupId: grpB.group_id,
    });

    const autoA = makeAutocompleteInteraction({
      commandName: 'pause_line',
      userId: 'ob-a',
      focusedName: 'uuid',
      focusedValue: '',
    });
    await ctx.bot.handleInteraction(autoA.interaction);
    expect(autoA.respondedChoices[0]).toHaveLength(25);
    expect(autoA.respondedChoices[0].some((c) => c.value === 'sess-b-1')).toBe(false);

    const autoGroupA = makeAutocompleteInteraction({
      commandName: 'del_group_id',
      userId: 'ob-a',
      focusedName: 'group',
      focusedValue: '',
    });
    await ctx.bot.handleInteraction(autoGroupA.interaction);
    expect(autoGroupA.respondedChoices[0].map((c) => c.value)).toEqual(['grp-a']);

    const idorLogout = makeChatInputInteraction({
      commandName: 'logout_line',
      userId: 'ob-a',
      options: { uuid: 'sess-b-1' },
    });
    await ctx.bot.handleInteraction(idorLogout.interaction);
    expect(String(idorLogout.editReplies[0])).toContain('権限がありません');

    const idorDeleteGroup = makeChatInputInteraction({
      commandName: 'del_group_id',
      userId: 'ob-a',
      options: { group: 'grp-b' },
    });
    await ctx.bot.handleInteraction(idorDeleteGroup.interaction);
    expect(String(idorDeleteGroup.editReplies[0])).toContain('権限がありません');
    expect(ctx.repos.groupsRepo.getGroup('grp-b')).not.toBeNull();
  });

  it('calls showModal before any deferReply on /paypay_buy, /sub_pay, and /db_reset and processes modal submits ephemerally', async () => {
    const ctx = createDiscordTestContext();
    openDbs.push(ctx.db);

    ctx.repos.permissionsRepo.claimInitialAdmin('admin-1');
    const prod = ctx.repos.productsRepo.createProduct({
      productId: 'prod-perm-1',
      name: 'OB Permission',
      kind: 'bot_permission',
      priceJpy: 1000,
      grantRole: 'bot_ob',
      grantMaxGroups: 3,
      grantDurationDays: 30,
    });

    const buyCmd = makeChatInputInteraction({
      commandName: 'paypay_buy',
      userId: 'buyer-1',
      options: { product: prod.product_id },
    });
    await ctx.bot.handleInteraction(buyCmd.interaction);
    expect(buyCmd.calls).toEqual(['showModal']);
    expect(buyCmd.deferCalls).toHaveLength(0);
    expect(buyCmd.modals[0].data.custom_id).toBe(`${PAYPAY_BUY_MODAL_PREFIX}${prod.product_id}`);

    const buySubmit = makeModalSubmitInteraction({
      customId: `${PAYPAY_BUY_MODAL_PREFIX}${prod.product_id}`,
      userId: 'buyer-1',
      fields: { link_url: 'https://pay.paypay.ne.jp/validBuyLink1', passcode: '' },
    });
    await ctx.bot.handleInteraction(buySubmit.interaction);
    expect(buySubmit.calls[0]).toBe('deferReply');
    expect(buySubmit.deferCalls[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(String(buySubmit.editReplies[0])).toContain('購入が完了しました');
    expect(ctx.repos.permissionsRepo.getPermission('buyer-1')?.role).toBe('bot_ob');

    const sub = ctx.repos.subscriptionsRepo.assignSubscription({
      subId: 'sub-1',
      discordUserId: 'buyer-1',
      monthlyPriceJpy: 1000,
      days: 30,
      now: ctx.nowMs.value,
    });
    const subCmd = makeChatInputInteraction({
      commandName: 'sub_pay',
      userId: 'buyer-1',
      options: { sub_id: sub.sub_id },
    });
    await ctx.bot.handleInteraction(subCmd.interaction);
    expect(subCmd.calls).toEqual(['showModal']);
    expect(subCmd.modals[0].data.custom_id).toBe(`${SUB_PAY_MODAL_PREFIX}${sub.sub_id}`);

    const subSubmit = makeModalSubmitInteraction({
      customId: `${SUB_PAY_MODAL_PREFIX}${sub.sub_id}`,
      userId: 'buyer-1',
      fields: { link_url: 'https://pay.paypay.ne.jp/validSubLink1', passcode: '' },
    });
    await ctx.bot.handleInteraction(subSubmit.interaction);
    expect(subSubmit.calls[0]).toBe('deferReply');
    expect(subSubmit.deferCalls[0]).toEqual({ flags: MessageFlags.Ephemeral });
    expect(String(subSubmit.editReplies[0])).toContain('入金 (1000円) が完了しました');

    const resetCmd = makeChatInputInteraction({
      commandName: 'db_reset',
      userId: 'admin-1',
      options: { mode: 'data_only' },
    });
    await ctx.bot.handleInteraction(resetCmd.interaction);
    expect(resetCmd.calls).toEqual(['showModal']);
    expect(resetCmd.modals[0].data.custom_id).toBe(`${DB_RESET_MODAL_PREFIX}data_only`);

    const wrongReset = makeModalSubmitInteraction({
      customId: `${DB_RESET_MODAL_PREFIX}data_only`,
      userId: 'admin-1',
      fields: { confirm_text: 'wrong' },
    });
    await ctx.bot.handleInteraction(wrongReset.interaction);
    expect(ctx.resetCalls.dataOnly).toBe(0);

    const okReset = makeModalSubmitInteraction({
      customId: `${DB_RESET_MODAL_PREFIX}data_only`,
      userId: 'admin-1',
      fields: { confirm_text: 'data_only' },
    });
    await ctx.bot.handleInteraction(okReset.interaction);
    expect(ctx.resetCalls.dataOnly).toBe(1);
  });

  it('handles /logs_delete confirm button with audit channel notification and /logout_line confirm button', async () => {
    const ctx = createDiscordTestContext();
    openDbs.push(ctx.db);

    ctx.repos.permissionsRepo.claimInitialAdmin('admin-1');
    const auditChannel = new FakeTextChannel('audit-ch-1');
    ctx.mockDiscord.channelsById.set('audit-ch-1', auditChannel);

    ctx.repos.auditLogsRepo.record({
      category: 'session',
      event: 'sample_event',
      summary: 'sample summary',
    });

    const delCmd = makeChatInputInteraction({
      commandName: 'logs_delete',
      userId: 'admin-1',
      options: { target: 'audit_logs' },
    });
    await ctx.bot.handleInteraction(delCmd.interaction);

    const replyObj = delCmd.editReplies[0] as {
      components: Array<{ components: Array<{ data: { custom_id: string } }> }>;
    };
    const confirmId = replyObj.components[0].components[0].data.custom_id;
    expect(confirmId.startsWith(CONFIRM_LOGS_DELETE_PREFIX)).toBe(true);

    const confirmBtn = makeButtonInteraction({
      customId: confirmId,
      userId: 'admin-1',
    });
    await ctx.bot.handleInteraction(confirmBtn.interaction);
    expect(confirmBtn.calls).toEqual(['update']);
    expect(auditChannel.sentMessages).toHaveLength(1);
    expect(auditChannel.sentMessages[0].content).toContain('ログ削除を実行しました');

    ctx.repos.sessionsRepo.createSession({
      uuid: 'sess-del-1',
      displayName: 'hex_del',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'sleep',
      ownerDiscordId: 'admin-1',
    });

    const logoutCmd = makeChatInputInteraction({
      commandName: 'logout_line',
      userId: 'admin-1',
      options: { uuid: 'sess-del-1' },
    });
    await ctx.bot.handleInteraction(logoutCmd.interaction);
    const logoutBtnId = (
      logoutCmd.editReplies[0] as {
        components: Array<{ components: Array<{ data: { custom_id: string } }> }>;
      }
    ).components[0].components[0].data.custom_id;
    expect(logoutBtnId).toBe(`${CONFIRM_LOGOUT_LINE_PREFIX}sess-del-1`);

    const logoutConfirm = makeButtonInteraction({
      customId: logoutBtnId,
      userId: 'admin-1',
    });
    await ctx.bot.handleInteraction(logoutConfirm.interaction);
    expect(ctx.repos.sessionsRepo.getSession('sess-del-1')).toBeNull();
  });
});
