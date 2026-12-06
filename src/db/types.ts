export type SettingKey =
  | 'fivesim_api_key_enc'
  | 'paypay_session_enc'
  | 'guild_id'
  | 'audit_channel_id'
  | 'shop_channel_id'
  | 'delivery_channel_id';

export interface SettingRecord {
  key: string;
  value: string;
  updated_at: number;
}

export type PermissionRole = 'admin' | 'bot_ob' | 'common';

export interface UserPermissionRecord {
  discord_user_id: string;
  role: PermissionRole;
  max_groups: number;
  expires_at: number | null;
  granted_by: string | null;
  updated_at: number;
}

export type BotType = 'bot' | 'self';

export interface GroupRecord {
  group_id: string;
  line_gid: string | null;
  name: string;
  bot_type: BotType;
  ob_mid: string;
  owner_discord_id: string;
  created_at: number;
}

export type SessionPurpose = 'managed' | 'stock';
export type SessionDevice = 'DESKTOPWIN' | 'IOSIPAD' | 'ANDROID';
export type SessionStatus = 'active' | 'sleep' | 'expired' | 'ban' | 'stock' | 'reserved' | 'sold';
export type PausedReason = 'manual' | 'billing';

export interface SessionRecord {
  uuid: string;
  mid: string | null;
  display_name: string;
  auth_token_enc: string | null;
  password_enc: string | null;
  purpose: SessionPurpose;
  type: BotType;
  device: SessionDevice;
  status: SessionStatus;
  paused_reason: PausedReason | null;
  reserved_until: number | null;
  owner_discord_id: string | null;
  group_id: string | null;
  priority: number;
  last_op_revision: number;
  login_count: number;
  last_login_at: number | null;
  created_at: number;
}

export type ProductKind = 'line_account' | 'bot_permission';

export interface ProductRecord {
  product_id: string;
  name: string;
  kind: ProductKind;
  price_jpy: number;
  grant_role: string | null;
  grant_max_groups: number;
  grant_duration_days: number | null;
  discord_role_id: string | null;
  is_active: number;
  created_at: number;
}

export type OrderStatus =
  | 'verifying'
  | 'paid'
  | 'delivering'
  | 'completed'
  | 'failed'
  | 'refund_pending'
  | 'refunded';

export interface OrderRecord {
  order_id: string;
  buyer_discord_id: string;
  product_id: string | null;
  subscription_id: string | null;
  amount_jpy: number;
  paypay_link_id: string | null;
  session_uuid: string | null;
  private_channel_id: string | null;
  status: OrderStatus;
  created_at: number;
  completed_at: number | null;
}

export type PayPayLogAction = 'receive' | 'send' | 'refund';
export type PayPayLogStatus = 'success' | 'failed';

export interface PayPayLogRecord {
  log_id: string;
  order_id: string | null;
  action: PayPayLogAction;
  amount_jpy: number;
  paypay_link: string;
  target_discord_id: string | null;
  actor_discord_id: string;
  status: PayPayLogStatus;
  detail: string | null;
  created_at: number;
}

export type SubscriptionStatus = 'active' | 'suspended' | 'canceled';

export interface SubscriptionRecord {
  sub_id: string;
  discord_user_id: string;
  group_id: string | null;
  monthly_price_jpy: number;
  paid_total_jpy: number;
  credit_jpy: number;
  current_period_end: number;
  status: SubscriptionStatus;
  created_at: number;
  updated_at: number;
}

export type AuditCategory =
  | 'startup'
  | 'session'
  | 'fivesim'
  | 'purchase'
  | 'paypay'
  | 'subscription'
  | 'auth'
  | 'load';

export interface AuditLogRecord {
  audit_id: string;
  category: AuditCategory;
  event: string;
  actor_discord_id: string | null;
  target_id: string | null;
  summary: string;
  meta_json: string | null;
  created_at: number;
}
