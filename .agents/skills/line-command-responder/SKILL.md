---
name: line-command-responder
description: >-
  Guides implementation of ultra-lightweight LINE talk-room command evaluation,
  authorization, and outbound message formatting in src/line/. Use when
  implementing or updating LINE-side commands such as /hi or /bot_number,
  ob_mid permission checks, message ID suffixing, or 9994-character
  splitting/text-file fallback.
---

# LINE Command Responder

## Scope and References

Read [command.md](../../command.md) (§2) before modifying LINE talk-room command handlers.

## Mandatory Invariants

1. **Ultra-Lightweight Fast Path & Flood Protection**:
   - Short-circuit non-matching messages (not starting with `/`) and recently sent self-message IDs in O(1) before any DB lookup.
   - Enforce per-group / per-sender Token Bucket flood limits with TTL cleanup (preventing memory leaks; silently drop excess bursts) and throttle outbound sends per session.
2. **Single Responder Guarantee**:
   - Before executing any LINE command in a talk room, confirm via write-through responder cache (backed by SQLite `status = 'active'`, `ORDER BY priority ASC, created_at ASC LIMIT 1`) that the receiving `SessionRunner` is the active top-priority responder.
3. **Event Filtering by Session Type**:
   - `bot`: process `OpType.RECEIVE_MESSAGE = 26` only.
   - `self`: process `OpType.RECEIVE_MESSAGE = 26` and `OpType.SEND_MESSAGE = 25`.
4. **Authorization (`ob_mid`)**:
   - Commands marked `ob_mid` only (such as `/bot_number`) must strictly match sender `MID === groups.ob_mid`.
5. **Response Formatting Rules (`command.md` §2.1)**:
   - Append `id:[6-char-random]` to the end of outgoing messages.
   - Keep each message within `9994` characters; if exceeded, split safely or send as a text file.

## Verification

1. Run `node tools/audit-post-edit.mjs` after edits.
2. Unit test fast non-command short-circuit, responder deduplication (only top session replies), `ob_mid` rejection, `id:` suffix formatting, and >9994-char boundary handling.
