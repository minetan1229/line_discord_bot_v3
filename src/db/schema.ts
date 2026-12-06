export const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS user_permissions (
  discord_user_id TEXT PRIMARY KEY,
  role TEXT NOT NULL CHECK (role IN ('admin', 'bot_ob', 'common')),
  max_groups INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  granted_by TEXT,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS groups (
  group_id TEXT PRIMARY KEY,
  line_gid TEXT UNIQUE,
  name TEXT NOT NULL,
  bot_type TEXT NOT NULL CHECK (bot_type IN ('bot', 'self')),
  ob_mid TEXT NOT NULL,
  owner_discord_id TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  uuid TEXT PRIMARY KEY,
  mid TEXT,
  display_name TEXT NOT NULL,
  auth_token_enc TEXT,
  password_enc TEXT,
  purpose TEXT NOT NULL CHECK (purpose IN ('managed', 'stock')),
  type TEXT NOT NULL CHECK (type IN ('bot', 'self')),
  device TEXT NOT NULL CHECK (device IN ('DESKTOPWIN', 'IOSIPAD', 'ANDROID')),
  status TEXT NOT NULL CHECK (status IN ('active', 'sleep', 'expired', 'ban', 'stock', 'reserved', 'sold')),
  paused_reason TEXT CHECK (paused_reason IS NULL OR paused_reason IN ('manual', 'billing')),
  reserved_until INTEGER,
  owner_discord_id TEXT,
  group_id TEXT REFERENCES groups(group_id) ON DELETE SET NULL,
  priority INTEGER NOT NULL DEFAULT 100,
  last_op_revision INTEGER NOT NULL DEFAULT 0,
  login_count INTEGER NOT NULL DEFAULT 0,
  last_login_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS products (
  product_id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('line_account', 'bot_permission')),
  price_jpy INTEGER NOT NULL,
  grant_role TEXT,
  grant_max_groups INTEGER NOT NULL DEFAULT 1,
  grant_duration_days INTEGER,
  discord_role_id TEXT,
  is_active INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS subscriptions (
  sub_id TEXT PRIMARY KEY,
  discord_user_id TEXT NOT NULL,
  group_id TEXT REFERENCES groups(group_id) ON DELETE SET NULL,
  monthly_price_jpy INTEGER NOT NULL,
  paid_total_jpy INTEGER NOT NULL DEFAULT 0,
  credit_jpy INTEGER NOT NULL DEFAULT 0,
  current_period_end INTEGER NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'suspended', 'canceled')),
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS orders (
  order_id TEXT PRIMARY KEY,
  buyer_discord_id TEXT NOT NULL,
  product_id TEXT REFERENCES products(product_id),
  subscription_id TEXT REFERENCES subscriptions(sub_id) ON DELETE SET NULL,
  amount_jpy INTEGER NOT NULL,
  paypay_link_id TEXT UNIQUE,
  session_uuid TEXT REFERENCES sessions(uuid) ON DELETE SET NULL,
  private_channel_id TEXT,
  status TEXT NOT NULL CHECK (status IN ('verifying', 'paid', 'delivering', 'completed', 'failed', 'refund_pending', 'refunded')),
  created_at INTEGER NOT NULL,
  completed_at INTEGER
);

CREATE TABLE IF NOT EXISTS paypay_logs (
  log_id TEXT PRIMARY KEY,
  order_id TEXT REFERENCES orders(order_id) ON DELETE SET NULL,
  action TEXT NOT NULL CHECK (action IN ('receive', 'send', 'refund')),
  amount_jpy INTEGER NOT NULL,
  paypay_link TEXT NOT NULL,
  target_discord_id TEXT,
  actor_discord_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('success', 'failed')),
  detail TEXT,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS audit_logs (
  audit_id TEXT PRIMARY KEY,
  category TEXT NOT NULL CHECK (category IN ('startup', 'session', 'fivesim', 'purchase', 'paypay', 'subscription', 'auth', 'load')),
  event TEXT NOT NULL,
  actor_discord_id TEXT,
  target_id TEXT,
  summary TEXT NOT NULL,
  meta_json TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_group_active ON sessions(group_id, status, priority, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_pool_stock ON sessions(group_id, purpose, status, owner_discord_id, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_owner ON sessions(owner_discord_id, group_id);
CREATE INDEX IF NOT EXISTS idx_sessions_reserved_until ON sessions(status, reserved_until);
CREATE INDEX IF NOT EXISTS idx_orders_status ON orders(status, created_at);
CREATE INDEX IF NOT EXISTS idx_subscriptions_due ON subscriptions(status, current_period_end);
CREATE INDEX IF NOT EXISTS idx_subscriptions_user ON subscriptions(discord_user_id, status);
CREATE INDEX IF NOT EXISTS idx_audit_logs_cat_created ON audit_logs(category, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
`;
