# Database Schema & State Transitions (`.agents/schema.md`)

SQLite (`better-sqlite3`, `PRAGMA journal_mode = WAL;`, `PRAGMA foreign_keys = ON;`) を単一の信頼できる情報源とする。

## 1. テーブル定義

### `settings`（動的設定・暗号化シークレット）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `key` | TEXT | PRIMARY KEY | 設定キー (`fivesim_api_key_enc`, `paypay_session_enc`, `guild_id`, `audit_channel_id`, `shop_channel_id`, `delivery_channel_id`) |
| `value` | TEXT | NOT NULL | 設定値（機密値は AES-256-GCM `iv:tag:cipher`） |
| `updated_at` | INTEGER | NOT NULL | Unix epoch ms |

### `user_permissions`（Discord 権限・単発契約枠）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `discord_user_id` | TEXT | PRIMARY KEY | Discord User ID |
| `role` | TEXT | NOT NULL | `'admin' \| 'bot_ob' \| 'common'` |
| `max_groups` | INTEGER | NOT NULL DEFAULT 0 | 単発枠で作成・操作可能なグループ上限数 |
| `expires_at` | INTEGER | NULL | 単発 `bot_permission` の有効期限（無期限・定期契約由来と分離し `NULL` 可） |
| `granted_by` | TEXT | NULL | 付与元（`'setup'`, `'paypay:<order_id>'`, `'subscription'`, または Admin ID） |
| `updated_at` | INTEGER | NOT NULL | Unix epoch ms |

### `groups`（LINE Bot 運用グループ）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `group_id` | TEXT | PRIMARY KEY | 内部管理用 UUIDv4 |
| `line_gid` | TEXT | UNIQUE NULL | LINE トークルーム MID（招待参加・`/bind` まで `NULL`） |
| `name` | TEXT | NOT NULL | グループ表示名 |
| `bot_type` | TEXT | NOT NULL | `'bot' \| 'self'` |
| `ob_mid` | TEXT | NOT NULL | LINE 側最高権限者の MID |
| `owner_discord_id` | TEXT | NOT NULL | 管理所有権を持つ Discord User ID |
| `created_at` | INTEGER | NOT NULL | Unix epoch ms |

### `sessions`（LINE アカウント・セッション / `bot_pool` 含む）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `uuid` | TEXT | PRIMARY KEY | セッション一意ID (UUIDv4) |
| `mid` | TEXT | NULL | LINE MID（重複可、同一MID別セッション対応） |
| `display_name` | TEXT | NOT NULL | 初期登録名 (`hex_<random>`) / アカウント名 |
| `auth_token_enc` | TEXT | NULL | AES-256-GCM 暗号化済み `auth_token` |
| `password_enc` | TEXT | NULL | AES-256-GCM 暗号化済み登録パスワード |
| `purpose` | TEXT | NOT NULL | `'managed' \| 'stock'` |
| `type` | TEXT | NOT NULL | `'bot' \| 'self'` |
| `device` | TEXT | NOT NULL | `'DESKTOPWIN' \| 'IOSIPAD' \| 'ANDROID'`（`stock` は `'ANDROID'` 維持） |
| `status` | TEXT | NOT NULL | `'active' \| 'sleep' \| 'expired' \| 'ban' \| 'stock' \| 'reserved' \| 'sold'` |
| `paused_reason` | TEXT | NULL | `'manual' \| 'billing'`（停止理由識別用。稼働中は `NULL`） |
| `reserved_until` | INTEGER | NULL | `'reserved'` 仮押さえの有効期限（Unix epoch ms、タイムアウト自動解放用） |
| `owner_discord_id` | TEXT | NULL | 所有者 Discord User ID（販売在庫 `stock` およびシステム共用は `NULL`） |
| `group_id` | TEXT | NULL REFERENCES `groups(group_id)` ON DELETE SET NULL | `NULL` は `bot_pool` 待機（在庫 `stock` も `group_id IS NULL`） |
| `priority` | INTEGER | NOT NULL DEFAULT 100 | Responder 優先順位（昇順） |
| `last_op_revision` | INTEGER | NOT NULL DEFAULT 0 | 再接続時の重複イベント処理防止用リビジョン |
| `login_count` | INTEGER | NOT NULL DEFAULT 0 | ログイン回数 |
| `last_login_at` | INTEGER | NULL | 最終ログイン日時 |
| `created_at` | INTEGER | NOT NULL | Unix epoch ms |

- **必須インデックス**:
  - `idx_sessions_group_active ON sessions(group_id, status, priority, created_at)`
  - `idx_sessions_pool_stock ON sessions(group_id, purpose, status, owner_discord_id, created_at)`
  - `idx_sessions_owner ON sessions(owner_discord_id, group_id)`
  - `idx_sessions_reserved_until ON sessions(status, reserved_until)`

### `products`（PayPay 自販機商品マスタ）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `product_id` | TEXT | PRIMARY KEY | 商品ID (UUIDv4 またはスラッグ) |
| `name` | TEXT | NOT NULL | 商品名 |
| `kind` | TEXT | NOT NULL | `'line_account' \| 'bot_permission'` |
| `price_jpy` | INTEGER | NOT NULL | 価格（円） |
| `grant_role` | TEXT | NULL | `bot_permission` 時に付与する権限 (`'bot_ob'`) |
| `grant_max_groups` | INTEGER | NOT NULL DEFAULT 1 | `bot_permission` 時に付与するグループ枠数 |
| `grant_duration_days` | INTEGER | NULL | 付与期間（日数、無期限は `NULL`） |
| `discord_role_id` | TEXT | NULL | 連動して付与する Discord ロール ID |
| `is_active` | INTEGER | NOT NULL DEFAULT 1 | 販売中フラグ (`1` / `0`) |
| `created_at` | INTEGER | NOT NULL | Unix epoch ms |

### `orders`（注文・引き渡し・冪等性・リカバリ管理）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `order_id` | TEXT | PRIMARY KEY | 注文ID (UUIDv4) |
| `buyer_discord_id` | TEXT | NOT NULL | 購入者 Discord ID |
| `product_id` | TEXT | NULL REFERENCES `products(product_id)` | 購入商品（定期契約支払時は `NULL`） |
| `subscription_id` | TEXT | NULL REFERENCES `subscriptions(sub_id)` ON DELETE SET NULL | 定期契約への支払い時は対象契約ID |
| `amount_jpy` | INTEGER | NOT NULL | 請求/入金金額（円） |
| `paypay_link_id` | TEXT | UNIQUE NULL | 使用済み PayPay リンク識別子（二重使用防止） |
| `session_uuid` | TEXT | NULL REFERENCES `sessions(uuid)` ON DELETE SET NULL | 引当済み在庫アカウント UUID |
| `private_channel_id` | TEXT | NULL | 15秒引き継ぎQR用 Discord Private Thread / DM ID |
| `status` | TEXT | NOT NULL | `'verifying' \| 'paid' \| 'delivering' \| 'completed' \| 'failed' \| 'refund_pending' \| 'refunded'` |
| `created_at` | INTEGER | NOT NULL | Unix epoch ms |
| `completed_at` | INTEGER | NULL | 完了日時 |

- **必須インデックス**:
  - `idx_orders_status ON orders(status, created_at)`

### `paypay_logs`（PayPay 送金・受取・返金監査ログ）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `log_id` | TEXT | PRIMARY KEY | ログID (UUIDv4) |
| `order_id` | TEXT | NULL REFERENCES `orders(order_id)` ON DELETE SET NULL | 関連注文ID |
| `action` | TEXT | NOT NULL | `'receive' \| 'send' \| 'refund'` |
| `amount_jpy` | INTEGER | NOT NULL | 金額（円） |
| `paypay_link` | TEXT | NOT NULL | 対象/発行 PayPay リンク URL |
| `target_discord_id` | TEXT | NULL | 対象 Discord User ID |
| `actor_discord_id` | TEXT | NOT NULL | 実行者 Discord User ID |
| `status` | TEXT | NOT NULL | `'success' \| 'failed'` |
| `detail` | TEXT | NULL | エラーや補足情報 |
| `created_at` | INTEGER | NOT NULL | Unix epoch ms |

### `subscriptions`（1か月定期契約・自動停止管理）
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `sub_id` | TEXT | PRIMARY KEY | 契約ID (UUIDv4) |
| `discord_user_id` | TEXT | NOT NULL | 契約者の Discord User ID |
| `group_id` | TEXT | NULL REFERENCES `groups(group_id)` ON DELETE SET NULL | 契約対象の LINE グループ ID |
| `monthly_price_jpy` | INTEGER | NOT NULL | 1か月（30日）あたりの契約金額（円） |
| `paid_total_jpy` | INTEGER | NOT NULL DEFAULT 0 | 累計支払額（円） |
| `credit_jpy` | INTEGER | NOT NULL DEFAULT 0 | 次回更新充当用の積立残高（円） |
| `current_period_end` | INTEGER | NOT NULL | 現在の契約有効期限（Unix epoch ms） |
| `status` | TEXT | NOT NULL | `'active' \| 'suspended' \| 'canceled'` |
| `created_at` | INTEGER | NOT NULL | Unix epoch ms |
| `updated_at` | INTEGER | NOT NULL | Unix epoch ms |

- **必須インデックス**:
  - `idx_subscriptions_due ON subscriptions(status, current_period_end)`
  - `idx_subscriptions_user ON subscriptions(discord_user_id, status)`

### `audit_logs`（起動・セッション・購入等の運用監査ログ）
※ Discord / LINE の通常会話内容は記録しない。90日超過ログは定期パージ対象。
| カラム | 型 | 制約 | 説明 |
|---|---|---|---|
| `audit_id` | TEXT | PRIMARY KEY | ログID (UUIDv4) |
| `category` | TEXT | NOT NULL | `'startup' \| 'session' \| 'fivesim' \| 'purchase' \| 'paypay' \| 'subscription' \| 'auth' \| 'load'` |
| `event` | TEXT | NOT NULL | イベント識別子 |
| `actor_discord_id` | TEXT | NULL | 操作を行った Discord User ID（システム自動処理は `NULL`） |
| `target_id` | TEXT | NULL | 対象 `uuid`, `group_id`, `order_id` 等 |
| `summary` | TEXT | NOT NULL | 1行の簡潔なイベント要約（平文シークレット禁止） |
| `meta_json` | TEXT | NULL | 補足メタデータ JSON |
| `created_at` | INTEGER | NOT NULL | Unix epoch ms |

- **必須インデックス**:
  - `idx_audit_logs_cat_created ON audit_logs(category, created_at DESC)`
  - `idx_audit_logs_created ON audit_logs(created_at DESC)`

---

## 2. 主要な状態遷移

### `bot_pool` 在庫 LINE アカウントの引き渡し遷移
1. `/create_line` (purpose=`stock`) 完了 → `sessions` に `group_id = NULL`, `purpose = 'stock'`, `status = 'stock'`, `device = 'ANDROID'`, `owner_discord_id = NULL` で保存（`bot_pool` 待機・オフライン保管）
2. ユーザーが PayPay 入力 Box からリンクを送信 → SQLite トランザクションで `bot_pool` 在庫1件を `status = 'reserved'` (`reserved_until = now + 5分`) にロックし、`orders.status = 'verifying'` を作成
3. URL/金額/受取失敗 → `sessions.status = 'stock'`, `reserved_until = NULL` にロールバック、`orders.status = 'failed'`
4. PayPay 受取成功 → `orders.status = 'delivering'`、Private Thread 作成、15秒引き継ぎQR開始
   - 万一当該在庫が失効/BANしていた場合 → 当該在庫を `'ban'`/`'expired'` 化し、`bot_pool` の別 `'stock'` で自動代替（在庫枯渇時は `orders.status = 'refund_pending'`）
5. 購入者スキャンによるセッション消滅検知 → QR更新停止、Private Thread を Archive + Lock、`sessions.status = 'sold'`、`orders.status = 'completed'`
6. `/paypay_refund` 実行 → トランザクションで `status !== 'refunded'` を事前ロック後、返金リンク生成し `orders.status = 'refunded'`（二重返金不可）
