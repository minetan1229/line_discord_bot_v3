import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  MessageFlags,
  type ModalSubmitInteraction,
} from 'discord.js';
import type { AuditCategory } from '../../db/index.js';
import { buildCommandSpecs } from '../commands.js';
import {
  buildDbResetModal,
  CANCEL_LOGS_DELETE_PREFIX,
  CONFIRM_LOGS_DELETE_PREFIX,
  DB_RESET_MODAL_PREFIX,
} from '../modals.js';
import { formatError, formatIso, type HandlerContext, truncateReply } from './context.js';

const PENDING_DELETE_TTL_MS = 5 * 60 * 1000;

export async function handleAdminCommand(
  interaction: ChatInputCommandInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  const deps = ctx.getDeps();
  const userId = interaction.user.id;

  switch (interaction.commandName) {
    case 'help': {
      const role = ctx.resolveUserRole(userId);
      const specs = buildCommandSpecs().filter((spec) => {
        if (spec.minRole === 'setup') {
          return !deps.repos.permissionsRepo.hasAdmin();
        }
        if (spec.minRole === 'common') {
          return true;
        }
        if (spec.minRole === 'bot_ob') {
          return role === 'bot_ob' || role === 'admin';
        }
        return role === 'admin';
      });
      const lines = specs.map((spec) => `• \`/${spec.name}\` [${spec.minRole}] — ${spec.description}`);
      await interaction.editReply(
        truncateReply(`あなたの権限: \`${role}\`\n\n${lines.join('\n')}`),
      );
      return true;
    }

    case 'ping': {
      const dbLatencyMs = deps.maintenance.pingDb();
      const wsPing = deps.client?.ws?.ping ?? -1;
      const runningCount = deps.sessionManager.getRunningCount();
      await interaction.editReply(
        [
          `Discord Gateway: ${wsPing >= 0 ? `${Math.round(wsPing)}ms` : 'N/A'}`,
          `SQLite Latency: ${dbLatencyMs.toFixed(2)}ms`,
          `稼働中 SessionRunner: ${runningCount}件`,
        ].join('\n'),
      );
      return true;
    }

    case 'sys': {
      const mem = process.memoryUsage();
      const rssMb = (mem.rss / (1024 * 1024)).toFixed(1);
      const heapMb = (mem.heapUsed / (1024 * 1024)).toFixed(1);
      const load = os.loadavg().map((v) => v.toFixed(2)).join(', ');
      const metrics = deps.sessionManager.getMetrics();
      const paypaySession = deps.paypayClient.exportSession();
      const paypayLoggedIn = Boolean(paypaySession.accessToken);
      const stockCount = deps.repos.sessionsRepo.countAvailableStock();

      await interaction.editReply(
        [
          `Uptime: ${Math.floor(process.uptime())}s`,
          `Load Avg: ${load}`,
          `Memory: RSS ${rssMb}MB / Heap ${heapMb}MB`,
          `稼働中 SessionRunner: ${metrics.runningCount}件 (Ops=${metrics.totalOpsProcessed}, Cmd=${metrics.totalCommandsHandled}, FloodDrop=${metrics.totalFloodDropped}, Err=${metrics.totalErrors})`,
          `販売待機在庫 (stock): ${stockCount}件`,
          `PayPayログイン状態: ${paypayLoggedIn ? 'ログイン済み' : '未ログイン'}`,
          `稼働中 引き継ぎQR: ${deps.transferQrService.getActiveTransferCount()}件`,
        ].join('\n'),
      );
      return true;
    }

    case 'logs': {
      const category = interaction.options.getString('category') as AuditCategory | null;
      const limit = interaction.options.getInteger('limit') ?? 20;
      const rows = deps.repos.auditLogsRepo.query({
        category: category ?? undefined,
        limit,
      });

      if (rows.length === 0) {
        await interaction.editReply('該当する監査ログはありません。');
        return true;
      }

      const lines = rows.map(
        (row) =>
          `[${formatIso(row.created_at)}] (${row.category}/${row.event}) ${row.summary}`,
      );
      await interaction.editReply(truncateReply(lines.join('\n')));
      return true;
    }

    case 'logs_delete': {
      const target = interaction.options.getString('target', true) as
        | 'audit_logs'
        | 'paypay_logs'
        | 'both';
      const beforeDays = interaction.options.getInteger('before_days') ?? undefined;
      const category = (interaction.options.getString('category') as AuditCategory | null) ?? undefined;

      const currentTime = ctx.now();
      for (const [k, pending] of ctx.pendingLogsDeletes.entries()) {
        if (pending.expiresAt <= currentTime) {
          ctx.pendingLogsDeletes.delete(k);
        }
      }

      const token = randomBytes(6).toString('hex');
      ctx.pendingLogsDeletes.set(token, {
        actorDiscordId: userId,
        target,
        beforeDays,
        category,
        expiresAt: currentTime + PENDING_DELETE_TTL_MS,
      });

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${CONFIRM_LOGS_DELETE_PREFIX}${token}`)
          .setLabel('削除を実行する')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`${CANCEL_LOGS_DELETE_PREFIX}${token}`)
          .setLabel('キャンセル')
          .setStyle(ButtonStyle.Secondary),
      );

      await interaction.editReply({
        content: [
          '以下の条件でログを削除します。よろしいですか？',
          `対象: \`${target}\``,
          `経過日数: ${beforeDays !== undefined ? `${beforeDays}日以前` : '全期間'}`,
          `カテゴリ: ${category ?? '指定なし'}`,
        ].join('\n'),
        components: [row],
      });
      return true;
    }

    case 'backup_db': {
      const backupPath = deps.maintenance.backupDb();
      deps.repos.auditLogsRepo.record({
        category: 'startup',
        event: 'db_backup_created',
        actorDiscordId: userId,
        summary: `Created SQLite hot backup at ${path.basename(backupPath)}`,
      });

      const files: AttachmentBuilder[] = [];
      try {
        if (fs.existsSync(backupPath)) {
          const stat = fs.statSync(backupPath);
          if (stat.size > 0 && stat.size <= 8 * 1024 * 1024) {
            files.push(new AttachmentBuilder(backupPath, { name: path.basename(backupPath) }));
          }
        }
      } catch (err) {
        deps.repos.auditLogsRepo.record({
          category: 'startup',
          event: 'db_backup_attach_failed',
          actorDiscordId: userId,
          summary: `Failed to attach backup file: ${formatError(err)}`,
        });
      }

      await interaction.editReply({
        content: `SQLite ホットバックアップを作成しました。\n保存先: \`${backupPath}\``,
        files,
      });
      return true;
    }

    case 'db_reset': {
      const mode = interaction.options.getString('mode', true) as 'data_only' | 'full_reset';
      await interaction.showModal(buildDbResetModal(mode));
      return true;
    }

    case 'restart': {
      deps.repos.auditLogsRepo.record({
        category: 'startup',
        event: 'process_restart_requested',
        actorDiscordId: userId,
        summary: `Restart requested by admin ${userId}`,
      });
      await interaction.editReply('全LINEセッションとDBを安全停止し、プロセスを再起動します。');
      await deps.maintenance.restartProcess();
      return true;
    }

    case 'set_admin': {
      const claimed = deps.repos.permissionsRepo.claimInitialAdmin(userId, ctx.now());
      if (!claimed) {
        await interaction.editReply('管理者は既に登録されているため、`/set_admin` はロックされています。');
        return true;
      }
      deps.repos.auditLogsRepo.record({
        category: 'auth',
        event: 'initial_admin_claimed',
        actorDiscordId: userId,
        targetId: userId,
        summary: `Initial admin claimed by ${userId}`,
      });
      await interaction.editReply('初回管理者として登録しました。以降は権限管理コマンドが利用できます。');
      return true;
    }

    case 'set_server': {
      const guildId = interaction.guildId;
      if (!guildId) {
        await interaction.editReply('このコマンドはサーバー内でのみ実行できます。');
        return true;
      }
      const auditChannel = interaction.options.getChannel('audit_channel', true);
      const shopChannel = interaction.options.getChannel('shop_channel');
      const deliveryChannel = interaction.options.getChannel('delivery_channel');
      const now = ctx.now();

      deps.repos.settingsRepo.set('guild_id', guildId, now);
      deps.repos.settingsRepo.set('audit_channel_id', auditChannel.id, now);
      if (shopChannel) {
        deps.repos.settingsRepo.set('shop_channel_id', shopChannel.id, now);
      }
      if (deliveryChannel) {
        deps.repos.settingsRepo.set('delivery_channel_id', deliveryChannel.id, now);
      }

      deps.repos.auditLogsRepo.record({
        category: 'auth',
        event: 'server_settings_updated',
        actorDiscordId: userId,
        targetId: guildId,
        summary: `Updated server settings for guild ${guildId}`,
        meta: {
          auditChannelId: auditChannel.id,
          shopChannelId: shopChannel?.id ?? null,
          deliveryChannelId: deliveryChannel?.id ?? null,
        },
      });

      await interaction.editReply(
        [
          'サーバー設定を保存しました。',
          `Guild: \`${guildId}\``,
          `監査チャンネル: <#${auditChannel.id}>`,
          shopChannel ? `自販機チャンネル: <#${shopChannel.id}>` : null,
          deliveryChannel ? `納品親チャンネル: <#${deliveryChannel.id}>` : null,
        ]
          .filter(Boolean)
          .join('\n'),
      );
      return true;
    }

    case 'grant_permission': {
      const targetUser = interaction.options.getUser('user', true);
      const role = interaction.options.getString('role', true) as 'bot_ob' | 'common' | 'admin';
      const maxGroups = interaction.options.getInteger('max_groups', true);
      const days = interaction.options.getInteger('days');
      const now = ctx.now();
      const expiresAt = days !== null ? now + days * 24 * 60 * 60 * 1000 : null;

      const updated = deps.repos.permissionsRepo.grantPermission({
        discordUserId: targetUser.id,
        role,
        maxGroups,
        expiresAt,
        grantedBy: userId,
        now,
      });

      deps.repos.auditLogsRepo.record({
        category: 'auth',
        event: 'permission_granted',
        actorDiscordId: userId,
        targetId: targetUser.id,
        summary: `Granted role=${role}, maxGroups=${maxGroups} to ${targetUser.id}`,
        meta: { role, maxGroups, expiresAt },
      });

      await interaction.editReply(
        [
          `<@${targetUser.id}> の権限を更新しました。`,
          `ロール: \`${updated.role}\``,
          `最大グループ数: ${updated.max_groups}`,
          `有効期限: ${formatIso(updated.expires_at)}`,
        ].join('\n'),
      );
      return true;
    }

    case 'set_5sim_api_key': {
      const apiKey = interaction.options.getString('api_key', true).trim();
      if (!apiKey) {
        await interaction.editReply('APIキーが空です。');
        return true;
      }

      deps.repos.settingsRepo.setEncrypted('fivesim_api_key_enc', apiKey, undefined, ctx.now());
      deps.repos.auditLogsRepo.record({
        category: 'auth',
        event: 'fivesim_api_key_updated',
        actorDiscordId: userId,
        summary: 'Updated encrypted 5sim API key in settings',
      });

      await interaction.editReply('5sim APIキーを AES-256-GCM で暗号化して DB に保存しました。');
      return true;
    }

    case '5sim_status': {
      const operator = interaction.options.getString('operator') ?? 'any';
      try {
        const status = await ctx.externalApiSemaphore.run(() =>
          deps.registrationService.getStatus(operator, 'line'),
        );
        await interaction.editReply(
          [
            `5sim アカウント残高: ${status.balance.balance} (凍結: ${status.balance.frozenBalance})`,
            `国: \`${status.hongKong.country}\` / 商品: \`${status.hongKong.product}\` / オペレーター: \`${status.hongKong.operator}\``,
            `香港在庫合計: ${status.hongKong.totalCount}件`,
            `価格帯: ${status.hongKong.minCost ?? 'N/A'} 〜 ${status.hongKong.maxCost ?? 'N/A'}`,
          ].join('\n'),
        );
      } catch (err) {
        await interaction.editReply(`5sim ステータス取得に失敗しました: ${formatError(err)}`);
      }
      return true;
    }

    case 'create_line': {
      const purpose = interaction.options.getString('purpose', true) as 'stock' | 'managed';
      const type = interaction.options.getString('type', true) as 'bot' | 'self';
      const operator = interaction.options.getString('operator') ?? 'any';
      const groupId = interaction.options.getString('group');

      if (purpose === 'managed' && groupId) {
        const group = deps.repos.groupsRepo.getGroup(groupId);
        if (!group) {
          await interaction.editReply(`指定されたグループ \`${groupId}\` が見つかりません。`);
          return true;
        }
      }

      const lockResult = await ctx.inFlightLock.run(`create_line:${userId}`, async () => {
        const result = await ctx.externalApiSemaphore.run(() =>
          deps.registrationService.registerLineAccount({
            purpose,
            type,
            operator,
            groupId: purpose === 'stock' ? null : groupId,
            ownerDiscordId: purpose === 'stock' ? null : userId,
            actorDiscordId: userId,
          }),
        );

        let started = false;
        if (purpose === 'managed') {
          started = await deps.sessionManager.startSession(result.session.uuid).catch(() => false);
        }

        return { result, started };
      });

      if (!lockResult.acquired) {
        await interaction.editReply('現在 LINE アカウント登録処理を実行中です。完了までお待ちください。');
        return true;
      }

      const { result, started } = lockResult.value;
      await interaction.editReply(
        [
          '香港 (hongkong) LINE アカウントの登録が完了しました。',
          `UUID: \`${result.session.uuid}\``,
          `MID: \`${result.session.mid ?? 'N/A'}\``,
          `登録名: \`${result.session.display_name}\``,
          `用途/種別: \`${result.session.purpose}\` / \`${result.session.type}\` (${result.session.device})`,
          `状態: \`${result.session.status}\`${purpose === 'managed' ? ` (Runner開始=${started})` : ' (bot_poolオフライン保管)'}`,
          `5sim注文ID: \`${result.order.id}\` (試行回数: ${result.attempts})`,
        ].join('\n'),
      );
      return true;
    }

    default:
      return false;
  }
}

export async function handleLogsDeleteButton(
  interaction: ButtonInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  const customId = interaction.customId;
  if (
    !customId.startsWith(CONFIRM_LOGS_DELETE_PREFIX) &&
    !customId.startsWith(CANCEL_LOGS_DELETE_PREFIX)
  ) {
    return false;
  }

  const isConfirm = customId.startsWith(CONFIRM_LOGS_DELETE_PREFIX);
  const token = customId.slice(
    isConfirm ? CONFIRM_LOGS_DELETE_PREFIX.length : CANCEL_LOGS_DELETE_PREFIX.length,
  );
  const pending = ctx.pendingLogsDeletes.get(token);

  if (!pending || pending.expiresAt <= ctx.now()) {
    ctx.pendingLogsDeletes.delete(token);
    await interaction.update({
      content: '確認セッションの有効期限が切れています。再度 `/logs_delete` を実行してください。',
      components: [],
    });
    return true;
  }

  if (interaction.user.id !== pending.actorDiscordId && !ctx.isAdmin(interaction.user.id)) {
    await interaction.reply({
      content: 'この削除操作を確認する権限がありません。',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  ctx.pendingLogsDeletes.delete(token);

  if (!isConfirm) {
    await interaction.update({
      content: 'ログ削除をキャンセルしました。',
      components: [],
    });
    return true;
  }

  if (!ctx.isAdmin(interaction.user.id)) {
    await interaction.update({
      content: '管理者権限が必要です。',
      components: [],
    });
    return true;
  }

  const deps = ctx.getDeps();
  const now = ctx.now();
  let deletedAudit = 0;
  let deletedPaypay = 0;

  if (pending.target === 'audit_logs' || pending.target === 'both') {
    deletedAudit = deps.repos.auditLogsRepo.deleteLogs({
      beforeDays: pending.beforeDays,
      category: pending.category,
      now,
    });
  }
  if (pending.target === 'paypay_logs' || pending.target === 'both') {
    deletedPaypay = deps.repos.paypayLogsRepo.deleteLogs({
      beforeDays: pending.beforeDays,
      now,
    });
  }

  const summary = `Deleted logs (target=${pending.target}, audit=${deletedAudit}, paypay=${deletedPaypay}, beforeDays=${pending.beforeDays ?? 'all'}, category=${pending.category ?? 'all'})`;
  deps.repos.auditLogsRepo.record({
    category: 'auth',
    event: 'logs_deleted',
    actorDiscordId: interaction.user.id,
    summary,
    meta: {
      target: pending.target,
      deletedAudit,
      deletedPaypay,
      beforeDays: pending.beforeDays ?? null,
      category: pending.category ?? null,
    },
    createdAt: now,
  });

  await ctx.getDelivery().sendAuditNotice(
    `[監査通知] <@${interaction.user.id}> がログ削除を実行しました: ${summary}`,
  );

  await interaction.update({
    content: `ログ削除を完了しました。\n• audit_logs: ${deletedAudit}件削除\n• paypay_logs: ${deletedPaypay}件削除`,
    components: [],
  });
  return true;
}

export async function handleDbResetModalSubmit(
  interaction: ModalSubmitInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  if (!interaction.customId.startsWith(DB_RESET_MODAL_PREFIX)) {
    return false;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  if (!ctx.isAdmin(interaction.user.id)) {
    await interaction.editReply('この操作には管理者 (`admin`) 権限が必要です。');
    return true;
  }

  const mode = interaction.customId.slice(DB_RESET_MODAL_PREFIX.length) as
    | 'data_only'
    | 'full_reset';
  const confirmText = interaction.fields.getTextInputValue('confirm_text').trim();

  if (confirmText !== mode) {
    await interaction.editReply(
      `確認文字列が一致しないため中止しました（入力: \`${confirmText}\` / 期待: \`${mode}\`）。`,
    );
    return true;
  }

  const lockResult = await ctx.inFlightLock.run('db_reset', async () => {
    const deps = ctx.getDeps();
    if (mode === 'data_only') {
      deps.transferQrService.stopAll();
      await deps.sessionManager.stopAll();
      deps.maintenance.resetDataOnly();
      deps.sessionManager.invalidateResponderCache();
      deps.repos.auditLogsRepo.record({
        category: 'startup',
        event: 'db_reset_data_only',
        actorDiscordId: interaction.user.id,
        summary: `Executed data_only DB reset by ${interaction.user.id}`,
      });
      return { backupPath: null };
    }

    const backupPath = await deps.maintenance.fullResetDb();
    const freshDeps = ctx.getDeps();
    freshDeps.repos.auditLogsRepo.record({
      category: 'startup',
      event: 'db_reset_full',
      actorDiscordId: interaction.user.id,
      summary: `Executed full_reset DB reset by ${interaction.user.id}`,
      meta: { backupPath },
    });
    return { backupPath };
  });

  if (!lockResult.acquired) {
    await interaction.editReply('現在別の DB 初期化処理が進行中です。');
    return true;
  }

  const { backupPath } = lockResult.value;
  await interaction.editReply(
    mode === 'data_only'
      ? '業務データ (`data_only`) の初期化が完了しました（設定・Admin権限は維持されています）。'
      : `DB 完全初期化 (\`full_reset\`) が完了しました。\n事前バックアップ: \`${backupPath}\``,
  );
  return true;
}
