---
name: linejs-session-impl
description: >-
  Guides implementation, debugging, and maintenance of @evex/linejs session
  runners, ultra-lightweight event dispatch, 15s Easy Transfer QR control, and
  managers in src/line/. Use when working on SessionManager, SessionRunner,
  QR/token login, fetchOps loops, exponential backoff reconnection,
  update:authtoken persistence, or TalkException failover.
---

# LINE Session Implementation (`@evex/linejs`)

## Scope and References

Read only the relevant sections of [project.md](../../project.md) (§2, §4–5) and [reference.md](../../reference.md) before modifying `src/line/`.

## Mandatory Invariants

1. **Device Profile Pinning & Offline Stock**:
   - Registration flow (`5sim` + `linejs-register` reference) and `purpose = 'stock'` (`bot_pool` inventory): keep `ANDROID` primary profile offline without running `fetchOps` until delivery.
   - `purpose = 'managed'` + `type = 'bot'` -> `DESKTOPWIN`, evaluate `OpType.RECEIVE_MESSAGE = 26` and group invitation events (`NOTIFIED_INVITE_INTO_CHAT` -> auto-bind `groups.line_gid`).
   - `purpose = 'managed'` + `type = 'self'` -> `IOSIPAD`, evaluate `OpType.RECEIVE_MESSAGE = 26`, `OpType.SEND_MESSAGE = 25`, and read-receipt operations.
2. **Ultra-Lightweight Fast Dispatch & Loop/Dup Guards**:
   - Keep `fetchOps` hot paths minimal: discard non-command messages immediately by `/` prefix, exclude recently sent self-message IDs (TTL set) to avoid self-reply loops, and track `last_op_revision` to avoid duplicate handling on reconnect.
   - Offload QR generation, PayPay, and Discord UI updates so `fetchOps` is never blocked.
3. **Token Refresh Persistence**:
   - Subscribe to `update:authtoken`, immediately re-encrypt via AES-256-GCM, and persist `auth_token_enc` to SQLite.
4. **Fault Isolation, Pause/Resume, and Reconnection**:
   - Wrap each `SessionRunner` `fetchOps` loop in an isolated `try/catch` so one session failure never stops the process.
   - Retry transient network errors with exponential backoff (`1s -> 2s -> 4s ... max 60s`).
   - On auth-revocation or freeze `TalkException`, update DB `status` to `'expired'` or `'ban'` and stop only that runner cleanly.
   - Support `/pause_line` (`active` <-> `sleep`): cleanly stop the runner loop on `'sleep'` (allowing automatic failover to the next active runner) and restart reconnection on `'active'`, recording lifecycle events to `audit_logs`.
5. **15s Easy Transfer QR Lifecycle & Startup Recovery**:
   - Refresh transfer QR in memory every ~12–15s inside the buyer's Private Thread (or DM fallback), then archive and lock the thread upon completion.
   - If the selected `stock` account fails/is banned when starting delivery, mark it `'ban'`/`'expired'` and automatically fall back to another healthy `'stock'` account in `bot_pool` (or transition to `'refund_pending'` if none remain).
   - On startup, detect any `orders.status = 'delivering'` and post a recovery "Resume QR" button in the delivery thread.
6. **Dynamic Failover & Code Hygiene**:
   - Never rewrite session IDs or priority order on failure; resolve the active responder dynamically (`status = 'active'`, `ORDER BY priority ASC, created_at ASC LIMIT 1`).
   - Keep functions small and self-descriptive without `//` or `/* */` comments.

## Verification

1. Run `node tools/audit-post-edit.mjs` to verify zero rule violations and TypeScript strict compilation.
2. Run unit tests covering `SessionRunner` error isolation, backoff bounds, `SessionManager` responder selection, and transfer-QR loop termination.
