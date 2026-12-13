---
name: discord-adapter
description: >-
  Guides implementation and modification of Discord v14 slash commands,
  autocomplete handlers, private delivery threads, and PayPay input boxes in
  src/discord/. Use when adding or updating /session, /group, /5sim, /paypay,
  /pause_line, /logs, /logs_delete, or /db_reset commands, permission checks,
  ephemeral responses, or QR PNG buffer attachments.
---

# Discord Gateway Adapter (`discord.js` v14)

## Scope and References

Read [command.md](../../command.md) (§1) and [project.md](../../project.md) (§3–5) before editing `src/discord/`.

## Mandatory Invariants

1. **Thin Adapter Boundary**:
   - Keep `src/discord/` strictly limited to input validation, DB/role permission checks, and response/UI formatting.
   - Delegate all state changes, session operations, 5sim routing, and PayPay calls to domain services and DB repositories.
2. **Client, Intents & Ownership Isolation**:
   - Initialize Discord client with minimal non-privileged intents needed for guilds and private threads (`Guilds`).
   - Enforce `admin`, `bot_ob`, and `common` permissions via `user_permissions`, and restrict `bot_ob` operations/autocomplete strictly to `owner_discord_id = caller`.
3. **3-Second Timeout, Thread Limits & Confidentiality**:
   - Call `deferReply({ flags: MessageFlags.Ephemeral })` immediately at command entry before any async work.
   - Return QR PNG buffers (generated in memory via `qrcode`), PayPay links, and credentials ephemerally or inside a buyer-only Private Thread under `delivery_channel_id` (falling back to DM if thread permissions/limits fail); archive and lock threads on completion.
4. **Autocomplete, Rate Limits, & UX Simplicity**:
   - Enable `setAutocomplete(true)` on `uuid`, `group`, `product`, `order_id`, and `sub_id` options, returning up to 25 matching records.
   - Apply per-user command cooldowns (with TTL map cleanup), in-flight locks on payment/registration/login commands, and bounded concurrency semaphores for external APIs and QR attachment edits.
   - Use modals / private threads for PayPay link submission boxes and 15-second Transfer QR auto-refresh loops.

## Verification

1. Run `node tools/audit-post-edit.mjs` after edits.
2. Verify command builder schemas, autocomplete 25-item cap, `/set_admin` one-time lock, and `Ephemeral` flag usage via unit tests.
