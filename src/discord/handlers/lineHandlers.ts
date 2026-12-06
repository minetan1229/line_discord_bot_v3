import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  MessageFlags,
} from 'discord.js';
import { resolvePinnedDevice } from '../../line/index.js';
import { CANCEL_LOGOUT_LINE_PREFIX, CONFIRM_LOGOUT_LINE_PREFIX } from '../modals.js';
import { formatError, type HandlerContext, truncateReply } from './context.js';

export async function handleLineCommand(
  interaction: ChatInputCommandInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  const deps = ctx.getDeps();
  const userId = interaction.user.id;
  const admin = ctx.isAdmin(userId);

  switch (interaction.commandName) {
    case 'login_line': {
      const type = interaction.options.getString('type', true) as 'bot' | 'self';
      const method = interaction.options.getString('method', true) as 'token' | 'qr' | 'email';
      const groupId = interaction.options.getString('group');
      const token = interaction.options.getString('token');
      const email = interaction.options.getString('email');
      const password = interaction.options.getString('password');
      const pincode = interaction.options.getString('pincode') ?? undefined;

      if (groupId) {
        const group = deps.repos.groupsRepo.getGroup(groupId);
        if (!group) {
          await interaction.editReply(`グループ \`${groupId}\` が見つかりません。`);
          return true;
        }
        if (!admin && !deps.repos.permissionsRepo.canManageGroup(userId, groupId, ctx.now())) {
          await interaction.editReply('指定したグループを操作する権限がありません。');
          return true;
        }
      }

      if (method === 'token' && !token?.trim()) {
        await interaction.editReply('`method: token` の場合は `token` オプションが必須です。');
        return true;
      }
      if (method === 'email' && (!email?.trim() || !password)) {
        await interaction.editReply('`method: email` の場合は `email` と `password` が必須です。');
        return true;
      }

      const lockResult = await ctx.inFlightLock.run(`login_line:${userId}`, async () =>
        ctx.externalApiSemaphore.run(async () => {
          const baseOptions = {
            type,
            purpose: 'managed' as const,
            ownerDiscordId: userId,
            groupId: groupId ?? null,
          };

          if (method === 'token') {
            return deps.sessionManager.loginWithToken({
              ...baseOptions,
              authToken: token!.trim(),
            });
          }

          if (method === 'qr') {
            return deps.sessionManager.loginWithQr({
              ...baseOptions,
              onQrUrl: async (url) => {
                const qrBuffer = await ctx.generateQrBuffer(url);
                const attachment = new AttachmentBuilder(qrBuffer, {
                  name: 'line-login-qr.png',
                });
                await interaction.editReply({
                  content: 'LINE アプリで以下のログイン QR コードをスキャンしてください。',
                  files: [attachment],
                });
              },
              onPincode: async (pin) => {
                await interaction.followUp({
                  content: `LINE 認証 PIN コード: \`${pin}\``,
                  flags: MessageFlags.Ephemeral,
                });
              },
            });
          }

          return deps.sessionManager.loginWithEmail({
            ...baseOptions,
            email: email!.trim(),
            password: password!,
            pincode,
            onPincode: async (pin) => {
              await interaction.followUp({
                content: `LINE 認証 PIN コード: \`${pin}\``,
                flags: MessageFlags.Ephemeral,
              });
            },
          });
        }),
      );

      if (!lockResult.acquired) {
        await interaction.editReply('現在 LINE ログイン処理を実行中です。完了までお待ちください。');
        return true;
      }

      const session = lockResult.value;
      await interaction.editReply({
        content: [
          'LINE アカウントのログインおよび保存が完了しました。',
          `UUID: \`${session.uuid}\``,
          `MID: \`${session.mid ?? 'N/A'}\``,
          `登録名: \`${session.display_name}\``,
          `所属グループ: \`${session.group_id ?? 'bot_pool'}\``,
          `デバイス: \`${session.device}\``,
        ].join('\n'),
        files: [],
      });
      return true;
    }

    case 'logout_line': {
      const uuid = interaction.options.getString('uuid', true);
      const session = deps.repos.sessionsRepo.getSession(uuid);
      if (!session) {
        await interaction.editReply(`セッション \`${uuid}\` が見つかりません。`);
        return true;
      }
      if (!admin && session.owner_discord_id !== userId) {
        await interaction.editReply('このセッションを操作する権限がありません。');
        return true;
      }

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder()
          .setCustomId(`${CONFIRM_LOGOUT_LINE_PREFIX}${uuid}`)
          .setLabel('停止して削除する')
          .setStyle(ButtonStyle.Danger),
        new ButtonBuilder()
          .setCustomId(`${CANCEL_LOGOUT_LINE_PREFIX}${uuid}`)
          .setLabel('キャンセル')
          .setStyle(ButtonStyle.Secondary),
      );

      await interaction.editReply({
        content: [
          `セッション \`${session.display_name}\` (\`${uuid}\`) を停止し、DB から完全削除します。よろしいですか？`,
          `状態: \`${session.status}\` / 所属: \`${session.group_id ?? 'bot_pool'}\``,
        ].join('\n'),
        components: [row],
      });
      return true;
    }

    case 'pause_line': {
      const state = interaction.options.getString('state', true) as 'pause' | 'resume';
      const uuid = interaction.options.getString('uuid');
      const groupId = interaction.options.getString('group');

      if (!uuid && !groupId) {
        await interaction.editReply('`uuid` または `group` のいずれかを指定してください。');
        return true;
      }

      if (uuid) {
        const session = deps.repos.sessionsRepo.getSession(uuid);
        if (!session) {
          await interaction.editReply(`セッション \`${uuid}\` が見つかりません。`);
          return true;
        }
        if (!admin && session.owner_discord_id !== userId) {
          await interaction.editReply('このセッションを操作する権限がありません。');
          return true;
        }
        if (state === 'resume' && session.paused_reason === 'billing' && !admin) {
          await interaction.editReply(
            '定期契約の期限切れにより自動停止 (`billing`) されたセッションは `/sub_pay` での支払い完了後に自動再開されます。',
          );
          return true;
        }

        const ok =
          state === 'pause'
            ? await deps.sessionManager.pauseSession(uuid, 'manual')
            : await deps.sessionManager.resumeSession(uuid);
        await interaction.editReply(
          ok
            ? `セッション \`${uuid}\` を \`${state === 'pause' ? 'sleep' : 'active'}\` に変更しました。`
            : `セッション \`${uuid}\` の状態変更に失敗しました。`,
        );
        return true;
      }

      const group = deps.repos.groupsRepo.getGroup(groupId!);
      if (!group) {
        await interaction.editReply(`グループ \`${groupId}\` が見つかりません。`);
        return true;
      }
      if (!admin && !deps.repos.permissionsRepo.canManageGroup(userId, group.group_id, ctx.now())) {
        await interaction.editReply('このグループを操作する権限がありません。');
        return true;
      }

      const sessions = deps.repos.sessionsRepo.listSessions({
        isAdmin: true,
        groupId: group.group_id,
      });
      let changedCount = 0;
      for (const session of sessions) {
        if (state === 'pause' && session.status === 'active') {
          if (await deps.sessionManager.pauseSession(session.uuid, 'manual')) {
            changedCount++;
          }
        } else if (state === 'resume' && session.status === 'sleep') {
          if (session.paused_reason === 'billing' && !admin) {
            continue;
          }
          if (await deps.sessionManager.resumeSession(session.uuid)) {
            changedCount++;
          }
        }
      }

      await interaction.editReply(
        `グループ \`${group.name}\` (\`${group.group_id}\`) 内の ${changedCount} 件を \`${state}\` しました。`,
      );
      return true;
    }

    case 'bot_list_line': {
      const groupId = interaction.options.getString('group');
      if (groupId) {
        const group = deps.repos.groupsRepo.getGroup(groupId);
        if (!group) {
          await interaction.editReply(`グループ \`${groupId}\` が見つかりません。`);
          return true;
        }
        if (!admin && group.owner_discord_id !== userId) {
          await interaction.editReply('このグループのセッションを閲覧する権限がありません。');
          return true;
        }
      }

      const sessions = deps.repos.sessionsRepo.listSessions(
        admin
          ? { isAdmin: true, groupId: groupId ?? undefined }
          : { isAdmin: false, ownerDiscordId: userId, groupId: groupId ?? undefined },
      );

      if (sessions.length === 0) {
        await interaction.editReply('表示可能なセッションはありません。');
        return true;
      }

      const lines = sessions.map(
        (s) =>
          `• \`${s.uuid}\` | MID:\`${s.mid ?? 'N/A'}\` | ${s.display_name} | ${s.purpose}/${s.type} | **${s.status}** | grp:\`${s.group_id ?? 'bot_pool'}\` | prio:${s.priority}`,
      );
      await interaction.editReply(truncateReply(lines.join('\n')));
      return true;
    }

    case 'create_group_id': {
      const name = interaction.options.getString('name', true).trim();
      const botType = interaction.options.getString('bot_type', true) as 'bot' | 'self';
      const obMid = interaction.options.getString('ob_mid', true).trim();

      if (!name || !obMid) {
        await interaction.editReply('グループ名と `ob_mid` は必須です。');
        return true;
      }

      if (!admin) {
        const perm = deps.repos.permissionsRepo.getPermission(userId);
        const now = ctx.now();
        const hasValidPerm =
          perm !== null &&
          perm.role === 'bot_ob' &&
          (perm.expires_at === null || perm.expires_at > now);

        if (!hasValidPerm) {
          await interaction.editReply('有効な `bot_ob` 権限がありません。');
          return true;
        }

        const ownedCount = deps.repos.groupsRepo.countOwnedGroups(userId);
        if (ownedCount >= perm.max_groups) {
          await interaction.editReply(
            `管理可能なグループ上限 (${perm.max_groups}件) に達しています（現在 ${ownedCount}件）。`,
          );
          return true;
        }
      }

      const created = deps.repos.groupsRepo.createGroup({
        name,
        botType,
        obMid,
        ownerDiscordId: userId,
        createdAt: ctx.now(),
      });

      deps.repos.auditLogsRepo.record({
        category: 'session',
        event: 'group_created',
        actorDiscordId: userId,
        targetId: created.group_id,
        summary: `Created group ${created.name} (${created.group_id})`,
        meta: { botType, obMid },
      });

      await interaction.editReply(
        [
          'LINE Bot 運用グループを作成しました。',
          `グループID: \`${created.group_id}\``,
          `グループ名: ${created.name}`,
          `種別: \`${created.bot_type}\``,
          `OB MID: \`${created.ob_mid}\``,
          `LINE 紐付け状態: 未参加 (\`/bind ${created.group_id}\` または招待で自動バインド)`,
        ].join('\n'),
      );
      return true;
    }

    case 'change_group': {
      const uuid = interaction.options.getString('uuid', true);
      const targetGroupId = interaction.options.getString('group');
      const priority = interaction.options.getInteger('priority') ?? undefined;

      const session = deps.repos.sessionsRepo.getSession(uuid);
      if (!session) {
        await interaction.editReply(`セッション \`${uuid}\` が見つかりません。`);
        return true;
      }
      if (!admin && session.owner_discord_id !== userId) {
        await interaction.editReply('このセッションを操作する権限がありません。');
        return true;
      }

      const previousGroupId = session.group_id;

      if (targetGroupId) {
        const targetGroup = deps.repos.groupsRepo.getGroup(targetGroupId);
        if (!targetGroup) {
          await interaction.editReply(`移動先グループ \`${targetGroupId}\` が見つかりません。`);
          return true;
        }
        if (!admin && !deps.repos.permissionsRepo.canManageGroup(userId, targetGroupId, ctx.now())) {
          await interaction.editReply('移動先グループを操作する権限がありません。');
          return true;
        }

        const isFromStock = session.purpose === 'stock';
        const nextDevice = resolvePinnedDevice('managed', session.type);
        const moved = deps.repos.sessionsRepo.moveSessionGroup(uuid, targetGroupId, priority, {
          purpose: 'managed',
          device: nextDevice,
          status: isFromStock ? 'active' : undefined,
          ownerDiscordId: isFromStock ? targetGroup.owner_discord_id : session.owner_discord_id,
        });

        deps.sessionManager.invalidateResponderCache(previousGroupId);
        deps.sessionManager.invalidateResponderCache(targetGroupId);

        if (moved) {
          await deps.sessionManager.stopSession(uuid);
          const refreshed = deps.repos.sessionsRepo.getSession(uuid);
          if (refreshed?.status === 'active') {
            await deps.sessionManager.startSession(uuid).catch((err) => {
              deps.repos.auditLogsRepo.record({
                category: 'session',
                event: 'change_group_start_failed',
                actorDiscordId: userId,
                targetId: uuid,
                summary: `Failed to start session ${uuid} after moving to group ${targetGroupId}: ${formatError(err)}`,
              });
            });
          }
        }

        deps.repos.auditLogsRepo.record({
          category: 'session',
          event: 'session_group_changed',
          actorDiscordId: userId,
          targetId: uuid,
          summary: `Moved session ${uuid} to group ${targetGroupId}`,
          meta: { previousGroupId, targetGroupId, priority: priority ?? null },
        });

        await interaction.editReply(
          `セッション \`${uuid}\` をグループ \`${targetGroup.name}\` (\`${targetGroupId}\`) へ移動しました。`,
        );
        return true;
      }

      await deps.sessionManager.stopSession(uuid);
      deps.repos.sessionsRepo.moveSessionGroup(uuid, null, priority);
      deps.sessionManager.invalidateResponderCache(previousGroupId);

      deps.repos.auditLogsRepo.record({
        category: 'session',
        event: 'session_moved_to_pool',
        actorDiscordId: userId,
        targetId: uuid,
        summary: `Moved session ${uuid} to bot_pool`,
        meta: { previousGroupId, priority: priority ?? null },
      });

      await interaction.editReply(`セッション \`${uuid}\` を \`bot_pool\` に退避しました。`);
      return true;
    }

    case 'del_group_id': {
      const groupId = interaction.options.getString('group', true);
      const group = deps.repos.groupsRepo.getGroup(groupId);
      if (!group) {
        await interaction.editReply(`グループ \`${groupId}\` が見つかりません。`);
        return true;
      }
      if (!admin && group.owner_discord_id !== userId) {
        await interaction.editReply('このグループを削除する権限がありません。');
        return true;
      }

      const memberSessions = deps.repos.sessionsRepo.listSessions({
        isAdmin: true,
        groupId,
      });
      for (const session of memberSessions) {
        await deps.sessionManager.stopSession(session.uuid);
      }

      const deleted = deps.repos.groupsRepo.deleteGroup(groupId);
      if (deleted) {
        for (const session of memberSessions) {
          if (session.purpose === 'managed' && session.status === 'active') {
            deps.repos.sessionsRepo.updateSessionStatus(session.uuid, 'sleep', 'manual');
          }
        }
      }
      deps.sessionManager.invalidateResponderCache(groupId);

      if (deleted) {
        deps.repos.auditLogsRepo.record({
          category: 'session',
          event: 'group_deleted',
          actorDiscordId: userId,
          targetId: groupId,
          summary: `Deleted group ${group.name} (${groupId}); returned ${memberSessions.length} sessions to bot_pool`,
        });
      }

      await interaction.editReply(
        deleted
          ? `グループ \`${group.name}\` (\`${groupId}\`) を削除し、所属していた ${memberSessions.length} 件のセッションを \`bot_pool\` に戻しました。`
          : 'グループの削除に失敗しました。',
      );
      return true;
    }

    default:
      return false;
  }
}

export async function handleLogoutLineButton(
  interaction: ButtonInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  const customId = interaction.customId;
  if (
    !customId.startsWith(CONFIRM_LOGOUT_LINE_PREFIX) &&
    !customId.startsWith(CANCEL_LOGOUT_LINE_PREFIX)
  ) {
    return false;
  }

  const isConfirm = customId.startsWith(CONFIRM_LOGOUT_LINE_PREFIX);
  const uuid = customId.slice(
    isConfirm ? CONFIRM_LOGOUT_LINE_PREFIX.length : CANCEL_LOGOUT_LINE_PREFIX.length,
  );
  const deps = ctx.getDeps();
  const session = deps.repos.sessionsRepo.getSession(uuid);

  if (!session) {
    await interaction.update({
      content: `セッション \`${uuid}\` は既に削除されています。`,
      components: [],
    });
    return true;
  }

  const admin = ctx.isAdmin(interaction.user.id);
  if (!admin && session.owner_discord_id !== interaction.user.id) {
    await interaction.reply({
      content: 'このセッションを操作する権限がありません。',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  if (!isConfirm) {
    await interaction.update({
      content: `セッション \`${uuid}\` のログアウトをキャンセルしました。`,
      components: [],
    });
    return true;
  }

  const deleted = await deps.sessionManager.logoutSession(uuid);
  await interaction.update({
    content: deleted
      ? `セッション \`${session.display_name}\` (\`${uuid}\`) を停止し、DB から削除しました。`
      : `セッション \`${uuid}\` の削除に失敗しました。`,
    components: [],
  });
  return true;
}
