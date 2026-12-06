import {
  ActionRowBuilder,
  AttachmentBuilder,
  ButtonBuilder,
  type ButtonInteraction,
  ButtonStyle,
  ChannelType,
  type Client,
  MessageFlags,
  ThreadAutoArchiveDuration,
} from 'discord.js';
import type {
  AuditLogsRepository,
  OrderRecord,
  OrdersRepository,
  PermissionsRepository,
  SettingsRepository,
} from '../db/index.js';
import type { TransferQrPayload, TransferQrService } from '../line/index.js';
import type { PayPayOrderRecord } from '../paypay/index.js';
import { AsyncSemaphore, InFlightLock } from './guards.js';

export const RESUME_QR_BUTTON_PREFIX = 'resume_transfer_qr:';

export interface DeliverySendableChannel {
  id: string;
  send(options: {
    content?: string;
    files?: AttachmentBuilder[];
    components?: ActionRowBuilder<ButtonBuilder>[];
  }): Promise<DeliveryEditableMessage>;
  isThread?: () => boolean;
  archived?: boolean | null;
  locked?: boolean | null;
  setArchived?: (archived: boolean) => Promise<unknown>;
  setLocked?: (locked: boolean) => Promise<unknown>;
}

export interface DeliveryEditableMessage {
  id: string;
  edit(options: {
    content?: string;
    files?: AttachmentBuilder[];
    components?: ActionRowBuilder<ButtonBuilder>[];
  }): Promise<unknown>;
}

interface ThreadCapableChannel {
  threads: {
    create(options: {
      name: string;
      type: ChannelType.PrivateThread;
      invitable: boolean;
      autoArchiveDuration: ThreadAutoArchiveDuration;
    }): Promise<
      DeliverySendableChannel & {
        members: { add(userId: string): Promise<unknown> };
      }
    >;
  };
}

export interface DeliveryControllerDeps {
  client: Client;
  settingsRepo: SettingsRepository;
  ordersRepo: OrdersRepository;
  permissionsRepo: PermissionsRepository;
  auditLogsRepo: AuditLogsRepository;
  transferQrService: TransferQrService;
  defaultDeliveryChannelId?: string | null;
  defaultAuditChannelId?: string | null;
  qrEditSemaphore?: AsyncSemaphore;
  inFlightLock?: InFlightLock;
}

function isThreadCapable(channel: unknown): channel is ThreadCapableChannel {
  if (!channel || typeof channel !== 'object') {
    return false;
  }
  const candidate = channel as Partial<ThreadCapableChannel>;
  return Boolean(candidate.threads && typeof candidate.threads.create === 'function');
}

function isSendableChannel(channel: unknown): channel is DeliverySendableChannel {
  if (!channel || typeof channel !== 'object') {
    return false;
  }
  return typeof (channel as Partial<DeliverySendableChannel>).send === 'function';
}

export class DeliveryController {
  private readonly client: Client;
  private readonly settingsRepo: SettingsRepository;
  private readonly ordersRepo: OrdersRepository;
  private readonly permissionsRepo: PermissionsRepository;
  private readonly auditLogsRepo: AuditLogsRepository;
  private readonly transferQrService: TransferQrService;
  private readonly defaultDeliveryChannelId: string | null;
  private readonly defaultAuditChannelId: string | null;
  private readonly qrEditSemaphore: AsyncSemaphore;
  private readonly inFlightLock: InFlightLock;
  private shuttingDown = false;

  constructor(deps: DeliveryControllerDeps) {
    this.client = deps.client;
    this.settingsRepo = deps.settingsRepo;
    this.ordersRepo = deps.ordersRepo;
    this.permissionsRepo = deps.permissionsRepo;
    this.auditLogsRepo = deps.auditLogsRepo;
    this.transferQrService = deps.transferQrService;
    this.defaultDeliveryChannelId = deps.defaultDeliveryChannelId ?? null;
    this.defaultAuditChannelId = deps.defaultAuditChannelId ?? null;
    this.qrEditSemaphore = deps.qrEditSemaphore ?? new AsyncSemaphore(3);
    this.inFlightLock = deps.inFlightLock ?? new InFlightLock();
  }

  setShuttingDown(value: boolean): void {
    this.shuttingDown = value;
  }

  getQrSemaphoreActiveCount(): number {
    return this.qrEditSemaphore.activeCount;
  }

  async sendAuditNotice(message: string): Promise<boolean> {
    const auditChannelId = this.settingsRepo.get('audit_channel_id') ?? this.defaultAuditChannelId;
    if (!auditChannelId) {
      return false;
    }
    try {
      const channel = await this.client.channels.fetch(auditChannelId);
      if (isSendableChannel(channel)) {
        await channel.send({ content: message });
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }

  private async archiveAndLockIfThread(channel: DeliverySendableChannel): Promise<void> {
    const isThread = typeof channel.isThread === 'function' ? channel.isThread() : typeof channel.setArchived === 'function';
    if (!isThread) {
      return;
    }
    if (typeof channel.setLocked === 'function') {
      await channel.setLocked(true).catch((err) => {
        this.auditLogsRepo.record({
          category: 'purchase',
          event: 'thread_lock_failed',
          targetId: channel.id,
          summary: `Failed to lock delivery thread ${channel.id}`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      });
    }
    if (typeof channel.setArchived === 'function') {
      await channel.setArchived(true).catch((err) => {
        this.auditLogsRepo.record({
          category: 'purchase',
          event: 'thread_archive_failed',
          targetId: channel.id,
          summary: `Failed to archive delivery thread ${channel.id}`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      });
    }
  }

  private async openDeliveryChannel(
    orderId: string,
    buyerDiscordId: string,
  ): Promise<{ channel: DeliverySendableChannel; deliveryMode: 'thread' | 'dm' }> {
    const deliveryChannelId =
      this.settingsRepo.get('delivery_channel_id') ?? this.defaultDeliveryChannelId;

    if (deliveryChannelId) {
      try {
        const parent = await this.client.channels.fetch(deliveryChannelId);
        if (isThreadCapable(parent)) {
          const thread = await parent.threads.create({
            name: `order-${orderId.slice(0, 8)}`,
            type: ChannelType.PrivateThread,
            invitable: false,
            autoArchiveDuration: ThreadAutoArchiveDuration.OneHour,
          });
          await thread.members.add(buyerDiscordId);
          return { channel: thread, deliveryMode: 'thread' };
        }
      } catch (err) {
        this.auditLogsRepo.record({
          category: 'purchase',
          event: 'delivery_thread_fallback_dm',
          actorDiscordId: buyerDiscordId,
          targetId: orderId,
          summary: `Private thread creation failed for order ${orderId}; falling back to DM`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    const user = await this.client.users.fetch(buyerDiscordId);
    const dmChannel = await user.createDM();
    if (!isSendableChannel(dmChannel)) {
      throw new Error(`Failed to open DM channel for user ${buyerDiscordId}`);
    }
    return { channel: dmChannel, deliveryMode: 'dm' };
  }

  async startOrderDelivery(
    order: PayPayOrderRecord,
  ): Promise<{ channelId: string; deliveryMode: 'thread' | 'dm' }> {
    const { channel, deliveryMode } = await this.openDeliveryChannel(
      order.orderId,
      order.buyerDiscordId,
    );

    this.ordersRepo.markOrderDelivering(order.orderId, channel.id);

    await channel.send({
      content: [
        `注文ID: \`${order.orderId}\``,
        `在庫UUID: \`${order.sessionUuid ?? '割り当て中'}\``,
        'まもなく15秒更新のかんたん引き継ぎQRコードを表示します。端末でスキャンして引き継ぎを完了してください。',
      ].join('\n'),
    });

    this.launchTransferLoop(order.orderId, channel);

    return {
      channelId: channel.id,
      deliveryMode,
    };
  }

  private launchTransferLoop(orderId: string, channel: DeliverySendableChannel): Promise<void> {
    let qrMessage: DeliveryEditableMessage | null = null;

    const promise = this.transferQrService
      .startTransfer({
        orderId,
        onQrUpdate: async (payload: TransferQrPayload) => {
          await this.qrEditSemaphore.run(async () => {
            const attachment = new AttachmentBuilder(payload.qrBuffer, {
              name: 'transfer-qr.png',
            });
            const text = [
              `注文ID: \`${payload.orderId}\``,
              `UUID: \`${payload.sessionUuid}\` / MID: \`${payload.mid ?? 'N/A'}\``,
              `更新回数: ${payload.refreshCount} (約13秒ごとに自動更新)`,
            ].join('\n');

            if (!qrMessage) {
              qrMessage = await channel.send({
                content: text,
                files: [attachment],
              });
              return;
            }

            try {
              await qrMessage.edit({
                content: text,
                files: [attachment],
              });
            } catch {
              qrMessage = await channel.send({
                content: text,
                files: [attachment],
              });
            }
          });
        },
        onCompleted: async () => {
          await channel
            .send({
              content: `注文 \`${orderId}\` のアカウント引き継ぎが完了しました。ご利用ありがとうございました。`,
            })
            .catch((err) => {
              this.auditLogsRepo.record({
                category: 'purchase',
                event: 'delivery_complete_notify_failed',
                targetId: orderId,
                summary: `Failed to send completion message for order ${orderId}`,
                meta: { error: err instanceof Error ? err.message : String(err) },
              });
            });
          await this.archiveAndLockIfThread(channel);
        },
        onRefundPending: async (result) => {
          await channel
            .send({
              content: `注文 \`${result.orderId}\` は在庫不良および代替在庫不足のため返金待機状態 (\`refund_pending\`) になりました。管理者の返金対応をお待ちください。`,
            })
            .catch((err) => {
              this.auditLogsRepo.record({
                category: 'purchase',
                event: 'refund_pending_notify_failed',
                targetId: result.orderId,
                summary: `Failed to send refund_pending notice for order ${result.orderId}`,
                meta: { error: err instanceof Error ? err.message : String(err) },
              });
            });
          await this.sendAuditNotice(
            `[緊急] 在庫枯渇により注文 \`${result.orderId}\` (購入者: <@${result.order.buyer_discord_id}>, 金額: ${result.order.amount_jpy}円) が \`refund_pending\` になりました。\`/paypay_refund\` で返金してください。`,
          );
        },
        onError: (err) => {
          this.auditLogsRepo.record({
            category: 'purchase',
            event: 'transfer_qr_error',
            targetId: orderId,
            summary: `Transfer QR transient error for order ${orderId}`,
            meta: { error: err instanceof Error ? err.message : String(err) },
          });
        },
      })
      .then(async () => {
        if (this.shuttingDown) {
          return;
        }
        const latest = this.ordersRepo.getOrder(orderId);
        if (latest && latest.status === 'delivering') {
          await channel
            .send({
              content: `注文 \`${orderId}\` の引き継ぎQR待機がタイムアウトしました。サポートが必要な場合は管理者へお問い合わせください。`,
            })
            .catch((err) => {
              this.auditLogsRepo.record({
                category: 'purchase',
                event: 'delivery_timeout_notify_failed',
                targetId: orderId,
                summary: `Failed to send timeout notice for order ${orderId}`,
                meta: { error: err instanceof Error ? err.message : String(err) },
              });
            });
          await this.archiveAndLockIfThread(channel);
        }
      })
      .catch((err) => {
        this.auditLogsRepo.record({
          category: 'purchase',
          event: 'delivery_loop_failed',
          targetId: orderId,
          summary: `Delivery loop failed for order ${orderId}`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      });

    return promise;
  }

  async recoverDeliveringOrders(): Promise<{ recoveredCount: number; failedCount: number }> {
    const deliveringOrders = this.ordersRepo.listDeliveringOrders();
    let recoveredCount = 0;
    let failedCount = 0;

    for (const order of deliveringOrders) {
      if (!order.private_channel_id) {
        failedCount++;
        continue;
      }

      try {
        const channel = await this.client.channels.fetch(order.private_channel_id);
        if (!isSendableChannel(channel)) {
          failedCount++;
          continue;
        }

        if (typeof channel.setArchived === 'function' && channel.archived) {
          await channel.setArchived(false).catch((err) => {
            this.auditLogsRepo.record({
              category: 'startup',
              event: 'recovery_unarchive_failed',
              targetId: order.order_id,
              summary: `Failed to unarchive thread for order ${order.order_id}`,
              meta: { error: err instanceof Error ? err.message : String(err) },
            });
          });
        }
        if (typeof channel.setLocked === 'function' && channel.locked) {
          await channel.setLocked(false).catch((err) => {
            this.auditLogsRepo.record({
              category: 'startup',
              event: 'recovery_unlock_failed',
              targetId: order.order_id,
              summary: `Failed to unlock thread for order ${order.order_id}`,
              meta: { error: err instanceof Error ? err.message : String(err) },
            });
          });
        }

        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder()
            .setCustomId(`${RESUME_QR_BUTTON_PREFIX}${order.order_id}`)
            .setLabel('引き継ぎQR再開')
            .setStyle(ButtonStyle.Primary),
        );

        await channel.send({
          content: `Bot再起動のため、注文 \`${order.order_id}\` の引き継ぎQR更新が一時停止しました。下のボタンを押して引き継ぎQRを再開してください。`,
          components: [row],
        });

        recoveredCount++;
      } catch (err) {
        failedCount++;
        this.auditLogsRepo.record({
          category: 'startup',
          event: 'delivery_recovery_failed',
          targetId: order.order_id,
          summary: `Failed to post recovery button for order ${order.order_id}`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    if (deliveringOrders.length > 0) {
      this.auditLogsRepo.record({
        category: 'startup',
        event: 'delivery_recovery_checked',
        summary: `Checked ${deliveringOrders.length} delivering orders (${recoveredCount} prompted, ${failedCount} failed)`,
        meta: { total: deliveringOrders.length, recoveredCount, failedCount },
      });
    }

    return { recoveredCount, failedCount };
  }

  async handleResumeButton(interaction: ButtonInteraction): Promise<void> {
    const orderId = interaction.customId.slice(RESUME_QR_BUTTON_PREFIX.length).trim();
    const order: OrderRecord | null = orderId ? this.ordersRepo.getOrder(orderId) : null;

    if (!order) {
      await interaction.reply({
        content: '対象の注文が見つかりません。',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    const isOwner = order.buyer_discord_id === interaction.user.id;
    const isAdmin = this.permissionsRepo.isAdmin(interaction.user.id);
    if (!isOwner && !isAdmin) {
      await interaction.reply({
        content: 'この注文の引き継ぎQRを再開する権限がありません。',
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    if (order.status !== 'delivering') {
      await interaction.reply({
        content: `この注文は現在 \`${order.status}\` のため再開できません。`,
        flags: MessageFlags.Ephemeral,
      });
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const lockResult = await this.inFlightLock.run(`resume_qr:${order.order_id}`, async () => {
      let targetChannel: DeliverySendableChannel | null = null;
      if (order.private_channel_id) {
        const fetched = await this.client.channels.fetch(order.private_channel_id).catch(() => null);
        if (isSendableChannel(fetched)) {
          targetChannel = fetched;
        }
      }
      if (!targetChannel && isSendableChannel(interaction.channel)) {
        targetChannel = interaction.channel;
      }
      if (!targetChannel) {
        await interaction.editReply('納品チャンネルを取得できませんでした。');
        return;
      }

      this.launchTransferLoop(order.order_id, targetChannel);
      await interaction.editReply(`注文 \`${order.order_id}\` の引き継ぎQRを再開しました。`);
    });

    if (!lockResult.acquired) {
      await interaction.editReply('現在この注文の引き継ぎQR再開処理を実行中です。');
    }
  }

  async deliverRefundNotice(
    order: PayPayOrderRecord,
    refundLink: string,
    amountJpy: number,
  ): Promise<boolean> {
    let delivered = false;
    const message = `注文 \`${order.orderId}\` の返金リンク（${amountJpy}円）です。\n${refundLink}`;

    if (order.privateChannelId) {
      try {
        const channel = await this.client.channels.fetch(order.privateChannelId);
        if (isSendableChannel(channel)) {
          await channel.send({ content: message });
          await this.archiveAndLockIfThread(channel);
          delivered = true;
        }
      } catch (err) {
        this.auditLogsRepo.record({
          category: 'paypay',
          event: 'refund_thread_notify_failed',
          targetId: order.orderId,
          summary: `Failed to send refund notice to private channel for order ${order.orderId}`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    if (!delivered) {
      try {
        const user = await this.client.users.fetch(order.buyerDiscordId);
        const dm = await user.createDM();
        if (isSendableChannel(dm)) {
          await dm.send({ content: message });
          delivered = true;
        }
      } catch (err) {
        this.auditLogsRepo.record({
          category: 'paypay',
          event: 'refund_dm_notify_failed',
          targetId: order.orderId,
          summary: `Failed to DM refund notice to buyer ${order.buyerDiscordId}`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    return delivered;
  }
}
