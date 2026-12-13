---
name: fivesim-register
description: >-
  Guides implementation of Hong Kong-only 5sim API integration, asynchronous
  SMS code routing loops, timeout auto-cancellation, and LINE registration flow
  in src/fivesim/. Use when editing /create_line, /5sim_status, or 5sim polling.
---

# 5sim Hong Kong Registration (`src/fivesim/`)

## Scope and References

Read [project.md](../../project.md) (§5.2), [command.md](../../command.md) (§1.3), and [reference.md](../../reference.md) (`linejs-register`) before editing `src/fivesim/`.

## Mandatory Invariants

1. **Hong Kong Country Lock & Anti-BAN Guards**:
   - Always hardcode `country = 'hongkong'` in 5sim purchase and stock/price queries; allow configurable `operator` defaulting to `'any'`.
   - Support optional `LINE_REGISTER_PROXY_URL` and per-registration cooldowns to mitigate single-IP registration bans.
   - Name newly registered accounts `hex_<random>` and place `purpose = 'stock'` into `bot_pool` (`group_id = NULL`, `device = 'ANDROID'`, `owner_discord_id = NULL`).
2. **Async SMS Routing Loop**:
   - Never block Discord's 3-second interaction acknowledgment; run purchase -> SMS code polling -> registration asynchronously after `deferReply`.
   - Poll 5sim order status until the SMS verification code arrives or timeout (e.g. 120s) is reached.
3. **Auto-Cancel & Retry Guard**:
   - If the SMS code does not arrive before timeout, call 5sim's cancel endpoint so balance is refunded.
   - Cap retries on banned/already-registered numbers (e.g. max 2 retries) to prevent runaway balance drain.
4. **Encrypted Config & Credential Handling**:
   - Resolve the 5sim API key from SQLite `settings` (`fivesim_api_key_enc` decrypted) first, falling back to `.env` `FIVESIM_API_KEY`.
   - Encrypt registered LINE credentials (`auth_token_enc`, `password_enc`) before persisting to `sessions`.

## Verification

1. Run `node tools/audit-post-edit.mjs` after edits.
2. Unit test `hongkong` parameter enforcement, timeout auto-cancel call, retry cap, and encrypted DB fallback over `.env`.
