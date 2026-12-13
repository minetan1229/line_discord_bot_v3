---
description: Project-specific AI agent harness rules for line_discord_bot_v3
---

# Project Harness Rules

1. **参照の最小化と外部リファレンス調査**: 実装前に必要な仕様箇所のみを参照する（全体構成・トレードオフは `.agents/project.md`、テーブル・状態遷移は `.agents/schema.md`、コマンドI/Fは `.agents/command.md`、外部参考リンクは `.agents/reference.md`）。`.agents/reference.md` のリポジトリ詳細やプロトコル／WAF回避の知見が必要な場合は、`reference/`（`.gitignore` 対象）へ clone/pull して一次ソースを参照し、必要に応じて対象リポジトリの GitHub Issues / PR も確認する。
2. **単一軽量ランタイムと障害隔離**: 本プロジェクトは Node.js / TypeScript 単一軽量コンテナ上で動作し、LINE セッション維持・グループ単一応答・5sim（香港）登録・PayPay（TS移植版）自販機・権限付与を責務ごとに疎結合モジュールへ分離する。PayPay や 5sim の障害で稼働中 `SessionRunner` や Discord Gateway を停止させない。
3. **レイヤー境界の維持**:
   - `src/discord/`: 薄いアダプター（UI・権限確認・入力検証のみ、ビジネスロジックを持たない）
   - `src/line/`: `SessionManager` / `SessionRunner` / 超軽量コマンド応答・15秒引き継ぎQR制御
   - `src/paypay/`: TypeScript 移植版 PayPay クライアント・受け取りBox決済・送金・ログ返金
   - `src/fivesim/`: 5sim 香港特化クライアント・非同期コード受信ルーティング
   - `src/db/`, `src/crypto/`: SQLite (WAL) 単一情報源と AES-256-GCM 永続化
4. **コード品質・設計境界ゲート**: `src/` と `tools/` ではコメント（`//`, `/* */`）・張りぼて（`TODO`, 空実装, 空 `catch`, `@ts-ignore`/`@ts-nocheck`, ダミー値）・ハードコードされた絶対パス・`li.json`/`gr.json` 参照・実行時 `.env` 書換・QR PNG ディスク保存・Python サブプロセス起動・`src/discord/` からの `better-sqlite3` 直接参照・`src/fivesim/` でのタイ国指定を禁止する。変更後は `node tools/audit-post-edit.mjs` および全体検証 `node tools/verify-all.mjs` で確認する。
5. **委任と隔離**: 並列・独立実装時は `git worktree` を使用し、単純作業・確認・ドキュメント整理は `kilocode` CLI (`Nemotron 3 Ultra` high) へ委任してメインエージェントが監査する。
6. **スキル等の柔軟な追加・更新**: 実装や調査の過程で新しい知見・手順・不変条件が得られた場合は、`.agents/skills/` 等へ任意のタイミングでスキルを追加・更新してよい（`AGENTS.md`・`.agents/rule.md`・`.env` の編集は除く）。
