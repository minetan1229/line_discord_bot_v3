---
name: sqlite-session-store
description: >-
  Guides SQLite (better-sqlite3) WAL database design, queries, and AES-256-GCM
  encryption in src/db/ and src/crypto/. Use when creating or modifying schema,
  migrations, group/session/order/product/permission/settings repositories,
  responder lookup queries, or secret encryption/decryption.
---

# SQLite WAL & AES-256-GCM Store

## Scope and References

Read [schema.md](../../schema.md) and [project.md](../../project.md) (§4–5) before editing `src/db/` or `src/crypto/`.

## Mandatory Invariants

1. **SQLite Initialization**:
   - Enable `PRAGMA journal_mode = WAL;` and `PRAGMA foreign_keys = ON;` on every DB connection open.
   - Maintain SQLite as the single source of truth (no `li.json` / `gr.json`, no runtime `.env` rewriting).
2. **Schema & Foreign Keys**:
   - Keep all tables aligned with `.agents/schema.md` (`settings`, `user_permissions`, `groups`, `sessions`, `products`, `orders`, `paypay_logs`, `subscriptions`, `audit_logs`).
   - Preserve `idx_sessions_group_active`, `idx_sessions_pool_stock`, `idx_sessions_owner`, `idx_sessions_reserved_until`, `idx_orders_status`, `idx_subscriptions_due`, `idx_subscriptions_user`, and `idx_audit_logs_cat_created`.
   - Enforce `sessions.owner_discord_id` ownership isolation for `bot_ob` operations and select vending stock only from `bot_pool` (`group_id IS NULL AND purpose = 'stock' AND status = 'stock' AND owner_discord_id IS NULL`).
   - Never persist raw Discord/LINE chat messages or plaintext credentials inside `audit_logs`, and support periodic purge (>90 days), admin `/logs_delete`, `VACUUM INTO` hot backups, and safe `/db_reset` (stop all runners before closing/removing DB + `-wal`/`-shm` files and re-initializing schema).
3. **Atomic Transactions & Idempotency**:
   - Reserve stock (`'stock' -> 'reserved'` with 5-minute `reserved_until`) only on link submission (not modal open), roll back on failure, and sweep expired reservations periodically.
   - Enforce `orders.paypay_link_id` uniqueness and atomic refund locking (`status !== 'refunded'`) inside SQLite transactions (`db.transaction(...)`).
4. **Responder Selection & Autocomplete Queries**:
   - Active responder query must filter `group_id = ? AND status = 'active'` and order by `priority ASC, created_at ASC LIMIT 1`.
   - Autocomplete queries for `uuid`, `group`, `product`, and `order_id` must return at most 25 matching rows.
5. **AES-256-GCM Encryption**:
   - Validate `MASTER_ENCRYPTION_KEY` is strictly 32 bytes at startup; abort immediately if missing or invalid.
   - Store `auth_token_enc`, `password_enc`, `fivesim_api_key_enc`, and `paypay_session_enc` in `iv:tag:cipher` format using Node `crypto` with an authenticated tag.
   - Keep QR PNG buffers and plaintext credentials strictly in memory (never write plaintext secrets or QR images to disk).

## Verification

1. Run `node tools/audit-post-edit.mjs` to verify TypeScript strictness and absence of comments/placeholders.
2. Test encrypt/decrypt round-trip, tamper detection, WAL mode activation, `ON DELETE SET NULL` pool fallback, and stock reservation rollback against an in-memory/temp SQLite DB.
