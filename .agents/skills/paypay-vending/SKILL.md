---
name: paypay-vending
description: >-
  Guides implementation and maintenance of the TypeScript-ported PayPay client,
  automated receive-box checkout, LINE 15s Transfer QR delivery in private
  chats, bot_ob permission granting, /paypay_send, and /paypay_refund in
  src/paypay/.
---

# PayPay Vending & Transfer Delivery (`src/paypay/`)

## Scope and References

Read [project.md](../../project.md) (§2, §5.3), [schema.md](../../schema.md), [command.md](../../command.md) (§1.6), and [reference.md](../../reference.md) before editing `src/paypay/`.

## Mandatory Invariants

1. **Pure TypeScript Implementation Behind `IPayPayClient`**:
   - Define an `IPayPayClient` interface boundary and port PayPay mobile client capabilities (`login`, `balance`, `link_check`, `link_receive`, `create_link`) into TypeScript without spawning Python runtimes.
   - Encrypt persisted PayPay session state in SQLite `settings` (`paypay_session_enc`) using AES-256-GCM.
2. **Idempotent Receive-Box Checkout & Stock Safety**:
   - Strictly validate submitted PayPay links against `^https://pay\.paypay\.ne\.jp/[A-Za-z0-9_-]+$` and normalize link IDs.
   - Reserve `bot_pool` stock (`group_id IS NULL AND purpose = 'stock' AND status = 'stock' AND owner_discord_id IS NULL`) with a 5-minute `reserved_until` only upon modal link submission.
   - Enforce `orders.paypay_link_id` uniqueness to block link reuse/double-spending, verify exact `amount_jpy` match via `link_check`, then execute `link_receive` (recovering `'verifying'` states on transient timeout).
   - Always roll back `'reserved' -> 'stock'` on validation or receive failure.
3. **Private Chat & 15s Transfer QR Delivery**:
   - Deliver `line_account` purchases only inside a buyer-only private Discord thread/channel.
   - Emit account `uuid` / `mid` and refresh the Easy Transfer QR PNG buffer in memory every ~12–15s until the server-side session disconnects/invalidates (`'sold'`) or the safety TTL expires.
4. **Permission Grant, Subscription Auto-Suspend, & Refund Integrity**:
   - On `bot_permission` purchase, grant `user_permissions` (`bot_ob`, `max_groups`, `expires_at`, optional Discord role) atomically.
   - For 1-month subscriptions (`subscriptions`), credit payments to `paid_total_jpy` / `credit_jpy`, extend in 30-day increments once `credit_jpy >= monthly_price_jpy` (from `now` when resuming `'suspended'`, or from `current_period_end` when `'active'`).
   - On periodic billing check, automatically transition overdue subscriptions to `'suspended'` and pause linked active sessions with `paused_reason = 'billing'` (`status = 'sleep'`). On `/sub_pay` settlement, reactivate `'suspended'` subscriptions and resume only `paused_reason = 'billing'` sessions.
   - Enforce transactional pre-locking (`status !== 'refunded'`) in `/paypay_refund` to prevent double refunds, record every `receive`, `send`, and `refund` in `paypay_logs`, and revoke granted permissions when refunding a `bot_permission` order.
5. **Fault Isolation**:
   - Isolate PayPay errors so exceptions never crash Discord Gateway or active LINE `SessionRunner` instances.

## Verification

1. Run `node tools/audit-post-edit.mjs` after edits.
2. Unit test double-spend rejection (`paypay_link_id` uniqueness), amount mismatch rollback, `paypay_logs` auditing for `/paypay_send` and `/paypay_refund`, and permission revocation on refund.
