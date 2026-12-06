import {
  ActionRowBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  type ChatInputCommandInteraction,
  MessageFlags,
  type ModalSubmitInteraction,
} from 'discord.js';
import {
  buildPayPayBuyModal,
  buildSubPayModal,
  PAYPAY_BUY_MODAL_PREFIX,
  SHOP_BUY_BUTTON_PREFIX,
  SUB_PAY_MODAL_PREFIX,
} from '../modals.js';
import { formatError, formatIso, type HandlerContext, truncateReply } from './context.js';

export async function handleShopPayPayCommand(
  interaction: ChatInputCommandInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  const deps = ctx.getDeps();
  const userId = interaction.user.id;
  const admin = ctx.isAdmin(userId);

  switch (interaction.commandName) {
    case 'shop_list': {
      const products = deps.repos.productsRepo.listActiveProducts();
      const stockCount = deps.repos.sessionsRepo.countAvailableStock();

      if (products.length === 0) {
        await interaction.editReply('現在販売中の商品はありません。');
        return true;
      }

      const lines = products.map((p) => {
        const stockNote = p.kind === 'line_account' ? ` | 在庫: ${stockCount}件` : '';
        return `• **${p.name}** (\`${p.product_id}\`) — ${p.price_jpy}円 [${p.kind}]${stockNote}`;
      });

      const buttons = products.slice(0, 5).map((p) =>
        new ButtonBuilder()
          .setCustomId(`${SHOP_BUY_BUTTON_PREFIX}${encodeURIComponent(p.product_id)}`)
          .setLabel(`${p.name.slice(0, 40)} (${p.price_jpy}円)`)
          .setStyle(ButtonStyle.Primary),
      );

      const components =
        buttons.length > 0 ? [new ActionRowBuilder<ButtonBuilder>().addComponents(buttons)] : [];

      await interaction.editReply({
        content: truncateReply(`**販売中商品一覧**\n\n${lines.join('\n')}`),
        components,
      });
      return true;
    }

    case 'paypay_buy': {
      const productId = interaction.options.getString('product', true);
      const product = deps.repos.productsRepo.getProduct(productId);
      if (!product || product.is_active !== 1) {
        await interaction.reply({
          content: '指定された商品が見つからないか、現在販売停止中です。',
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }
      await interaction.showModal(
        buildPayPayBuyModal(product.product_id, product.name, product.price_jpy),
      );
      return true;
    }

    case 'my_orders': {
      const orders = deps.repos.ordersRepo.listOrdersByBuyer(userId);
      const perm = deps.repos.permissionsRepo.getPermission(userId);
      const subs = deps.repos.subscriptionsRepo.listByUser(userId);

      const header = [
        `現在の権限: \`${perm?.role ?? 'common'}\` (上限グループ: ${perm?.max_groups ?? 0}, 期限: ${formatIso(perm?.expires_at)})`,
        `定期契約数: ${subs.length}件`,
      ];

      if (orders.length === 0) {
        await interaction.editReply(`${header.join('\n')}\n\n購入履歴はありません。`);
        return true;
      }

      const orderLines = orders.slice(0, 15).map(
        (o) =>
          `• \`${o.order_id}\` | ${o.amount_jpy}円 | **${o.status}** | ${formatIso(o.created_at)}`,
      );

      await interaction.editReply(
        truncateReply(`${header.join('\n')}\n\n**購入履歴 (最新15件)**\n${orderLines.join('\n')}`),
      );
      return true;
    }

    case 'paypay_login': {
      const authUrl = interaction.options.getString('auth_url')?.trim();
      const phone = interaction.options.getString('phone')?.trim();
      const password = interaction.options.getString('password');

      if (!authUrl && (!phone || !password)) {
        await interaction.editReply(
          '`phone` + `password` または2段階認証用 `auth_url` を指定してください。',
        );
        return true;
      }

      const lockResult = await ctx.inFlightLock.run('paypay_login', async () =>
        ctx.externalApiSemaphore.run(async () => {
          if (authUrl) {
            return deps.paypayClient.loginAcceptUrl(authUrl);
          }
          return deps.paypayClient.login(phone!, password!);
        }),
      );

      if (!lockResult.acquired) {
        await interaction.editReply('現在 PayPay ログイン処理が進行中です。');
        return true;
      }

      const result = lockResult.value;
      if (result.status === 'requires_2fa') {
        deps.repos.auditLogsRepo.record({
          category: 'paypay',
          event: 'paypay_login_requires_2fa',
          actorDiscordId: userId,
          summary: 'PayPay login requires 2FA OTL verification',
        });
        await interaction.editReply(
          '2段階認証が必要です。PayPay 通知/メールの URL をコピーし、`/paypay_login auth_url:<URL>` を実行してください。',
        );
        return true;
      }

      const serialized = JSON.stringify(deps.paypayClient.exportSession());
      deps.repos.settingsRepo.setEncrypted('paypay_session_enc', serialized, undefined, ctx.now());
      deps.repos.auditLogsRepo.record({
        category: 'paypay',
        event: 'paypay_logged_in',
        actorDiscordId: userId,
        summary: 'PayPay login succeeded and encrypted session saved',
      });

      await interaction.editReply('PayPay ログインに成功し、セッションを暗号化して DB に保存しました。');
      return true;
    }

    case 'paypay_status': {
      try {
        const balance = await ctx.externalApiSemaphore.run(() => deps.paypayClient.getBalance());
        await interaction.editReply(
          [
            'PayPay ログイン状態: 有効',
            `総残高: ${balance.allBalance}円`,
            `利用可能残高: ${balance.usableBalance}円`,
            `マネー: ${balance.money ?? 'N/A'}円 / マネーライト: ${balance.moneyLite}円 / ポイント: ${balance.points}pt`,
          ].join('\n'),
        );
      } catch (err) {
        await interaction.editReply(`PayPay ステータス確認に失敗しました: ${formatError(err)}`);
      }
      return true;
    }

    case 'shop_manage': {
      const action = interaction.options.getString('action', true) as 'add' | 'toggle' | 'price';
      const productId = interaction.options.getString('product');
      const name = interaction.options.getString('name')?.trim();
      const kind = interaction.options.getString('kind') as 'line_account' | 'bot_permission' | null;
      const priceJpy = interaction.options.getInteger('price_jpy');
      const grantMaxGroups = interaction.options.getInteger('grant_max_groups') ?? 1;
      const grantDays = interaction.options.getInteger('grant_days');
      const discordRole = interaction.options.getRole('discord_role');

      if (action === 'add') {
        if (!name || !kind || priceJpy === null) {
          await interaction.editReply('`add` の場合は `name`, `kind`, `price_jpy` が必須です。');
          return true;
        }
        const created = deps.repos.productsRepo.createProduct({
          name,
          kind,
          priceJpy,
          grantRole: kind === 'bot_permission' ? 'bot_ob' : null,
          grantMaxGroups: kind === 'bot_permission' ? grantMaxGroups : 0,
          grantDurationDays: kind === 'bot_permission' ? grantDays : null,
          discordRoleId: discordRole?.id ?? null,
          isActive: true,
          createdAt: ctx.now(),
        });
        deps.repos.auditLogsRepo.record({
          category: 'purchase',
          event: 'product_added',
          actorDiscordId: userId,
          targetId: created.product_id,
          summary: `Added product ${created.name} (${created.price_jpy} JPY, ${created.kind})`,
        });
        await interaction.editReply(
          `商品を追加しました: **${created.name}** (\`${created.product_id}\`) / ${created.price_jpy}円 / \`${created.kind}\``,
        );
        return true;
      }

      if (!productId) {
        await interaction.editReply('`toggle` / `price` の場合は `product` が必須です。');
        return true;
      }

      if (action === 'toggle') {
        const updated = deps.repos.productsRepo.toggleProduct(productId);
        if (!updated) {
          await interaction.editReply(`商品 \`${productId}\` が見つかりません。`);
          return true;
        }
        deps.repos.auditLogsRepo.record({
          category: 'purchase',
          event: 'product_toggled',
          actorDiscordId: userId,
          targetId: updated.product_id,
          summary: `Toggled product ${updated.product_id} active=${updated.is_active === 1}`,
        });
        await interaction.editReply(
          `商品 \`${updated.name}\` を **${updated.is_active === 1 ? '販売中' : '停止中'}** に切り替えました。`,
        );
        return true;
      }

      if (priceJpy === null) {
        await interaction.editReply('`price` の場合は `price_jpy` が必須です。');
        return true;
      }

      const updatedPrice = deps.repos.productsRepo.updateProductPrice(productId, priceJpy);
      if (!updatedPrice) {
        await interaction.editReply(`商品 \`${productId}\` が見つかりません。`);
        return true;
      }
      deps.repos.auditLogsRepo.record({
        category: 'purchase',
        event: 'product_price_updated',
        actorDiscordId: userId,
        targetId: productId,
        summary: `Updated product ${productId} price to ${priceJpy} JPY`,
      });
      await interaction.editReply(`商品 \`${productId}\` の価格を ${priceJpy}円 に更新しました。`);
      return true;
    }

    case 'paypay_send': {
      const amountJpy = interaction.options.getInteger('amount_jpy', true);
      const passcode = interaction.options.getString('passcode') ?? undefined;
      const targetUser = interaction.options.getUser('target_user');

      const lockResult = await ctx.inFlightLock.run(`paypay_send:${userId}`, async () =>
        ctx.externalApiSemaphore.run(() =>
          deps.paypayVending.sendLink({
            actorDiscordId: userId,
            amountJpy,
            passcode,
            targetDiscordId: targetUser?.id ?? null,
          }),
        ),
      );

      if (!lockResult.acquired) {
        await interaction.editReply('現在 PayPay 送金リンク発行を実行中です。');
        return true;
      }

      const result = lockResult.value;
      if (!result.ok) {
        await interaction.editReply(`PayPay 送金リンク生成に失敗しました: ${result.message}`);
        return true;
      }

      let dmStatus = '';
      if (targetUser) {
        try {
          const dm = await targetUser.createDM();
          await dm.send({
            content: `管理者から PayPay 送金リンク（${amountJpy}円）が届きました:\n${result.link}`,
          });
          dmStatus = `\n<@${targetUser.id}> へ DM で通知しました。`;
        } catch {
          dmStatus = `\n<@${targetUser.id}> への DM 送信に失敗しました（DM拒否設定など）。`;
        }
      }

      await interaction.editReply(
        `PayPay 送金リンク（${amountJpy}円）を生成しました:\n${result.link}${dmStatus}`,
      );
      return true;
    }

    case 'paypay_refund': {
      const rawOrderId = interaction.options.getString('order_id');
      const rawLogId = interaction.options.getString('log_id');
      const amountJpy = interaction.options.getInteger('amount_jpy') ?? undefined;
      const passcode = interaction.options.getString('passcode') ?? undefined;

      let resolvedOrderId = rawOrderId ?? null;
      if (!resolvedOrderId && rawLogId) {
        const log = deps.repos.paypayLogsRepo.getLog(rawLogId);
        resolvedOrderId = log?.order_id ?? null;
      }

      if (!resolvedOrderId) {
        await interaction.editReply('有効な `order_id` または注文に紐づく `log_id` を指定してください。');
        return true;
      }

      const lockResult = await ctx.inFlightLock.run(`paypay_refund:${resolvedOrderId}`, async () =>
        ctx.externalApiSemaphore.run(() =>
          deps.paypayVending.refundOrder({
            orderId: resolvedOrderId!,
            actorDiscordId: userId,
            amountJpy,
            passcode,
          }),
        ),
      );

      if (!lockResult.acquired) {
        await interaction.editReply('現在この注文の返金処理を実行中です。');
        return true;
      }

      const result = lockResult.value;
      if (!result.ok) {
        await interaction.editReply(`返金に失敗しました (${result.reason}): ${result.message}`);
        return true;
      }

      await deps.transferQrService.stopTransfer(result.order.orderId).catch(() => false);
      const delivered = await ctx
        .getDelivery()
        .deliverRefundNotice(result.order, result.refundLink, result.amountJpy);

      if (result.permissionRevoked && result.order.productId) {
        const product = deps.repos.productsRepo.getProduct(result.order.productId);
        if (product?.discord_role_id) {
          await ctx.assignDiscordRole(result.order.buyerDiscordId, product.discord_role_id, 'remove');
        }
      }

      await interaction.editReply(
        [
          `注文 \`${result.order.orderId}\` の返金が完了しました (${result.amountJpy}円)。`,
          `返金リンク: ${result.refundLink}`,
          `購入者通知: ${delivered ? '送信済み' : '送信失敗'}`,
          result.permissionRevoked ? '付与済み `bot_ob` 権限を剥奪しました。' : null,
        ]
          .filter(Boolean)
          .join('\n'),
      );
      return true;
    }

    case 'sub_manage': {
      const action = interaction.options.getString('action', true) as
        | 'assign'
        | 'suspend'
        | 'resume'
        | 'cancel';
      const targetUser = interaction.options.getUser('user');
      const subId = interaction.options.getString('sub_id');
      const groupId = interaction.options.getString('group');
      const monthlyPriceJpy = interaction.options.getInteger('monthly_price_jpy');
      const days = interaction.options.getInteger('days') ?? 30;

      if (action === 'assign') {
        if (!targetUser || monthlyPriceJpy === null) {
          await interaction.editReply('`assign` の場合は `user` と `monthly_price_jpy` が必須です。');
          return true;
        }
        if (groupId && !deps.repos.groupsRepo.getGroup(groupId)) {
          await interaction.editReply(`グループ \`${groupId}\` が見つかりません。`);
          return true;
        }
        const sub = deps.repos.subscriptionsRepo.assignSubscription({
          discordUserId: targetUser.id,
          groupId: groupId ?? null,
          monthlyPriceJpy,
          days,
          now: ctx.now(),
        });
        deps.repos.auditLogsRepo.record({
          category: 'subscription',
          event: 'subscription_assigned',
          actorDiscordId: userId,
          targetId: sub.sub_id,
          summary: `Assigned subscription ${sub.sub_id} to ${targetUser.id} (${monthlyPriceJpy} JPY/month)`,
        });
        await interaction.editReply(
          `定期契約を作成しました: \`${sub.sub_id}\` (<@${sub.discord_user_id}> / 月額 ${sub.monthly_price_jpy}円 / 期限 ${formatIso(sub.current_period_end)})`,
        );
        return true;
      }

      if (!subId) {
        await interaction.editReply(`\`${action}\` の場合は \`sub_id\` が必須です。`);
        return true;
      }

      const targetStatus =
        action === 'suspend' ? 'suspended' : action === 'resume' ? 'active' : 'canceled';
      const now = ctx.now();
      let newPeriodEnd: number | undefined;
      if (targetStatus === 'active') {
        const existing = deps.repos.subscriptionsRepo.getSubscription(subId);
        if (existing && (days !== null || existing.current_period_end < now)) {
          newPeriodEnd = now + (days ?? 30) * 24 * 60 * 60 * 1000;
        }
      }
      const updated = deps.repos.subscriptionsRepo.setStatus(subId, targetStatus, now, newPeriodEnd);
      if (!updated) {
        await interaction.editReply(`定期契約 \`${subId}\` が見つかりません。`);
        return true;
      }

      if (updated.group_id) {
        if (targetStatus === 'active') {
          await deps.sessionManager.resumeGroupBilling(updated.group_id);
        } else {
          await deps.sessionManager.pauseGroupForBilling(updated.group_id);
        }
      }

      deps.repos.auditLogsRepo.record({
        category: 'subscription',
        event: `subscription_${action}`,
        actorDiscordId: userId,
        targetId: updated.sub_id,
        summary: `Updated subscription ${updated.sub_id} status to ${updated.status}`,
      });

      await interaction.editReply(
        `定期契約 \`${updated.sub_id}\` を \`${updated.status}\` に変更しました。`,
      );
      return true;
    }

    case 'sub_status': {
      const subId = interaction.options.getString('sub_id');
      if (subId) {
        const sub = deps.repos.subscriptionsRepo.getSubscription(subId);
        if (!sub) {
          await interaction.editReply(`定期契約 \`${subId}\` が見つかりません。`);
          return true;
        }
        if (!admin && sub.discord_user_id !== userId) {
          await interaction.editReply('他人の定期契約は閲覧できません。');
          return true;
        }
        await interaction.editReply(
          [
            `契約ID: \`${sub.sub_id}\``,
            `状態: **${sub.status}**`,
            `対象グループ: \`${sub.group_id ?? '未指定'}\``,
            `月額: ${sub.monthly_price_jpy}円`,
            `累計支払: ${sub.paid_total_jpy}円 / 積立残高: ${sub.credit_jpy}円`,
            `次回支払期限: ${formatIso(sub.current_period_end)}`,
          ].join('\n'),
        );
        return true;
      }

      const subs = deps.repos.subscriptionsRepo.listByUser(userId);
      if (subs.length === 0) {
        await interaction.editReply('登録されている定期契約はありません。');
        return true;
      }
      const lines = subs.map(
        (sub) =>
          `• \`${sub.sub_id}\` | **${sub.status}** | グループ:\`${sub.group_id ?? '未指定'}\` | 月額:${sub.monthly_price_jpy}円 | 積立:${sub.credit_jpy}円 | 期限:${formatIso(sub.current_period_end)}`,
      );
      await interaction.editReply(truncateReply(lines.join('\n')));
      return true;
    }

    case 'sub_pay': {
      const subId = interaction.options.getString('sub_id', true);
      const sub = deps.repos.subscriptionsRepo.getSubscription(subId);
      if (!sub) {
        await interaction.reply({
          content: `定期契約 \`${subId}\` が見つかりません。`,
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }
      if (sub.discord_user_id !== userId && !admin) {
        await interaction.reply({
          content: 'この定期契約を支払う権限がありません。',
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }
      if (sub.status === 'canceled') {
        await interaction.reply({
          content: '解約済み (`canceled`) の契約には支払いできません。',
          flags: MessageFlags.Ephemeral,
        });
        return true;
      }
      await interaction.showModal(buildSubPayModal(sub.sub_id, sub.monthly_price_jpy));
      return true;
    }

    default:
      return false;
  }
}

export async function handleShopBuyButton(
  interaction: ButtonInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  if (!interaction.customId.startsWith(SHOP_BUY_BUTTON_PREFIX)) {
    return false;
  }

  const productId = decodeURIComponent(
    interaction.customId.slice(SHOP_BUY_BUTTON_PREFIX.length),
  );
  const product = ctx.getDeps().repos.productsRepo.getProduct(productId);
  if (!product || product.is_active !== 1) {
    await interaction.reply({
      content: '選択された商品は現在購入できません。',
      flags: MessageFlags.Ephemeral,
    });
    return true;
  }

  await interaction.showModal(
    buildPayPayBuyModal(product.product_id, product.name, product.price_jpy),
  );
  return true;
}

export async function handlePayPayBuyModalSubmit(
  interaction: ModalSubmitInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  if (!interaction.customId.startsWith(PAYPAY_BUY_MODAL_PREFIX)) {
    return false;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const productId = decodeURIComponent(
    interaction.customId.slice(PAYPAY_BUY_MODAL_PREFIX.length),
  );
  const linkUrl = interaction.fields.getTextInputValue('link_url').trim();
  const rawPasscode = interaction.fields.getTextInputValue('passcode').trim();
  const passcode = rawPasscode.length > 0 ? rawPasscode : undefined;
  const userId = interaction.user.id;
  const deps = ctx.getDeps();

  const lockResult = await ctx.inFlightLock.run(`paypay_buy:${userId}`, async () =>
    ctx.externalApiSemaphore.run(() =>
      deps.paypayVending.checkout({
        buyerDiscordId: userId,
        productId,
        linkUrl,
        passcode,
      }),
    ),
  );

  if (!lockResult.acquired) {
    await interaction.editReply('現在別の購入決済処理が進行中です。完了までお待ちください。');
    return true;
  }

  const result = lockResult.value;
  if (!result.ok) {
    await interaction.editReply(`決済に失敗しました (${result.reason}): ${result.message}`);
    return true;
  }

  if (result.product.kind === 'bot_permission') {
    if (result.product.discordRoleId) {
      await ctx.assignDiscordRole(userId, result.product.discordRoleId, 'add');
    }
    await interaction.editReply(
      [
        `購入が完了しました！ (注文ID: \`${result.order.orderId}\`)`,
        `付与権限: \`${result.product.grantRole ?? 'bot_ob'}\` / 最大グループ枠 +${result.product.grantMaxGroups}`,
        result.product.grantDurationDays !== null
          ? `付与日数: ${result.product.grantDurationDays}日`
          : '有効期限: 無期限',
      ].join('\n'),
    );
    return true;
  }

  try {
    const delivery = await ctx.getDelivery().startOrderDelivery(result.order);
    await interaction.editReply(
      delivery.deliveryMode === 'thread'
        ? `決済が完了しました！ (注文ID: \`${result.order.orderId}\`)\n個別スレッド <#${delivery.channelId}> で15秒引き継ぎQRを表示します。`
        : `決済が完了しました！ (注文ID: \`${result.order.orderId}\`)\nDM チャンネルで15秒引き継ぎQRを表示します。`,
    );
  } catch (err) {
    await interaction.editReply(
      `決済は完了しましたが、納品チャンネルの作成に失敗しました (${formatError(err)})。注文ID: \`${result.order.orderId}\``,
    );
  }
  return true;
}

export async function handleSubPayModalSubmit(
  interaction: ModalSubmitInteraction,
  ctx: HandlerContext,
): Promise<boolean> {
  if (!interaction.customId.startsWith(SUB_PAY_MODAL_PREFIX)) {
    return false;
  }

  await interaction.deferReply({ flags: MessageFlags.Ephemeral });

  const subId = decodeURIComponent(interaction.customId.slice(SUB_PAY_MODAL_PREFIX.length));
  const linkUrl = interaction.fields.getTextInputValue('link_url').trim();
  const rawPasscode = interaction.fields.getTextInputValue('passcode').trim();
  const passcode = rawPasscode.length > 0 ? rawPasscode : undefined;
  const userId = interaction.user.id;
  const deps = ctx.getDeps();

  const sub = deps.repos.subscriptionsRepo.getSubscription(subId);
  if (!sub) {
    await interaction.editReply(`定期契約 \`${subId}\` が見つかりません。`);
    return true;
  }

  const lockResult = await ctx.inFlightLock.run(`sub_pay:${userId}:${subId}`, async () =>
    ctx.externalApiSemaphore.run(() =>
      deps.paypayVending.paySubscription({
        subId,
        discordUserId: sub.discord_user_id,
        linkUrl,
        passcode,
      }),
    ),
  );

  if (!lockResult.acquired) {
    await interaction.editReply('現在この定期契約の支払い処理が進行中です。');
    return true;
  }

  const result = lockResult.value;
  if (!result.ok) {
    await interaction.editReply(`定期契約の支払いに失敗しました (${result.reason}): ${result.message}`);
    return true;
  }

  if (result.resumedSessionCount > 0 && result.subscription.groupId) {
    await deps.sessionManager.resumeGroupBilling(result.subscription.groupId);
  }

  await interaction.editReply(
    [
      `定期契約 \`${result.subscription.subId}\` への入金 (${result.amountJpy}円) が完了しました。`,
      `契約状態: **${result.subscription.status}**`,
      `延長期間: ${result.extendedPeriods}か月分 / 積立残高: ${result.subscription.creditJpy}円`,
      `次回期限: ${formatIso(result.subscription.currentPeriodEnd)}`,
      result.resumedSessionCount > 0
        ? `課金停止中だった ${result.resumedSessionCount} 件の LINE Bot を再開しました。`
        : null,
    ]
      .filter(Boolean)
      .join('\n'),
  );
  return true;
}
