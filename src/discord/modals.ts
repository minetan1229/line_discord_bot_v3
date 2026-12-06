import {
  ActionRowBuilder,
  ModalBuilder,
  TextInputBuilder,
  TextInputStyle,
} from 'discord.js';
import type { AuditCategory } from '../db/index.js';

export const PAYPAY_BUY_MODAL_PREFIX = 'paypay_buy_modal:';
export const SUB_PAY_MODAL_PREFIX = 'sub_pay_modal:';
export const DB_RESET_MODAL_PREFIX = 'db_reset_modal:';

export const CONFIRM_LOGS_DELETE_PREFIX = 'confirm_logs_delete:';
export const CANCEL_LOGS_DELETE_PREFIX = 'cancel_logs_delete:';
export const CONFIRM_LOGOUT_LINE_PREFIX = 'confirm_logout_line:';
export const CANCEL_LOGOUT_LINE_PREFIX = 'cancel_logout_line:';
export const SHOP_BUY_BUTTON_PREFIX = 'shop_buy:';

export interface PendingLogsDelete {
  actorDiscordId: string;
  target: 'audit_logs' | 'paypay_logs' | 'both';
  beforeDays?: number;
  category?: AuditCategory;
  expiresAt: number;
}

export function buildPayPayBuyModal(productId: string, productName: string, priceJpy: number): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${PAYPAY_BUY_MODAL_PREFIX}${encodeURIComponent(productId)}`)
    .setTitle(`PayPay購入: ${productName.slice(0, 30)} (${priceJpy}円)`);

  const linkInput = new TextInputBuilder()
    .setCustomId('link_url')
    .setLabel('PayPay 受け取りリンク URL')
    .setPlaceholder('https://pay.paypay.ne.jp/...')
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const passcodeInput = new TextInputBuilder()
    .setCustomId('passcode')
    .setLabel('パスコード (4桁・設定されている場合のみ)')
    .setPlaceholder('1234')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(4);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(linkInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(passcodeInput),
  );

  return modal;
}

export function buildSubPayModal(subId: string, monthlyPriceJpy: number): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${SUB_PAY_MODAL_PREFIX}${encodeURIComponent(subId)}`)
    .setTitle(`定期契約支払い (月額 ${monthlyPriceJpy}円)`);

  const linkInput = new TextInputBuilder()
    .setCustomId('link_url')
    .setLabel('PayPay 受け取りリンク URL')
    .setPlaceholder('https://pay.paypay.ne.jp/...')
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  const passcodeInput = new TextInputBuilder()
    .setCustomId('passcode')
    .setLabel('パスコード (4桁・設定されている場合のみ)')
    .setPlaceholder('1234')
    .setStyle(TextInputStyle.Short)
    .setRequired(false)
    .setMaxLength(4);

  modal.addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(linkInput),
    new ActionRowBuilder<TextInputBuilder>().addComponents(passcodeInput),
  );

  return modal;
}

export function buildDbResetModal(mode: 'data_only' | 'full_reset'): ModalBuilder {
  const modal = new ModalBuilder()
    .setCustomId(`${DB_RESET_MODAL_PREFIX}${mode}`)
    .setTitle(`DB初期化 2段階確認 (${mode})`);

  const confirmInput = new TextInputBuilder()
    .setCustomId('confirm_text')
    .setLabel(`確認のため「${mode}」と正確に入力してください`)
    .setPlaceholder(mode)
    .setStyle(TextInputStyle.Short)
    .setRequired(true);

  modal.addComponents(new ActionRowBuilder<TextInputBuilder>().addComponents(confirmInput));

  return modal;
}
