# line_discord_bot_v3

Discord から LINE Bot / SelfBot セッション管理、5sim（香港固定）による LINE アカウント作成、PayPay 自動受取自販機・定期契約管理を行う統合ボットです。

## 必要環境

- Node.js `>= 22.0.0`
- または Docker / Docker Compose

## セットアップ

### 1. 環境変数の設定

`.env.example` をコピーして `.env` を作成し、必要な値を設定してください。

```bash
cp .env.example .env
```

主な環境変数:

| 変数名 | 説明 |
|---|---|
| `DISCORD_TOKEN` | Discord Bot トークン |
| `DISCORD_CLIENT_ID` | Discord アプリケーションのクライアント ID |
| `INITIAL_ADMIN_ID` | 初期管理者の Discord ユーザー ID（任意） |
| `MASTER_ENCRYPTION_KEY` | DB 内の機密情報（トークン・API キー等）を AES-256-GCM で暗号化するためのマスターキー |
| `DB_PATH` | SQLite DB ファイルパス（既定: `./data/bot.sqlite`） |
| `BACKUP_DIR` | バックアップ保存先（既定: `./data/backups`） |
| `LOG_DIR` | ログ出力先（既定: `./data/logs`） |
| `FIVESIM_API_KEY` | 5sim API キー（Discord コマンド `/set_5sim_api_key` でも設定可能） |
| `DEFAULT_LINE_PASSWORD` | 新規作成 LINE アカウントの既定パスワード |
| `LINE_REGISTER_PROXY_URL` | LINE 登録時に使用するプロキシ URL（任意） |

### 2. 起動方法

#### ローカル実行

```bash
npm install
npm run dev
```

本番ビルドして起動する場合:

```bash
npm run build
npm start
```

#### Docker Compose

```bash
docker compose up -d --build
```

## 初期設定フロー

Bot 起動後、Discord 上で以下の順に初期設定を行います。

1. `/set_admin` — 最初の管理者（`admin`）を登録します（1名登録後は自動ロック）。
2. `/set_server` — 監査ログチャンネル、自販機チャンネル、引き渡し用スレッド親チャンネルを設定します。
3. 必要に応じて以下を設定します:
   - `/set_5sim_api_key` — 5sim API キーを暗号化して保存
   - `/paypay_login` — PayPay クライアントへログイン

## コマンド一覧

### Discord スラッシュコマンド

#### 全体・監視・DB管理
- `/help` — 自身の権限で利用可能なコマンド一覧を表示
- `/ping` — Discord / SQLite / 稼働セッションの応答確認（`bot_ob` 以上）
- `/sys` — CPU・メモリ・稼働セッション数・PayPay 状態を表示（`admin`）
- `/logs` / `/logs_delete` — 監査ログ・PayPay ログの閲覧・削除（`admin`）
- `/backup_db` — SQLite ホットバックアップ作成（`admin`）
- `/db_reset` — DB リセット（`data_only` / `full_reset`、2段階確認あり）（`admin`）
- `/restart` — 全セッションと DB を安全に停止して再起動（`admin`）

#### 初期設定・権限管理
- `/set_admin` — 初回管理者登録
- `/set_server` — 各種チャンネル設定（`admin`）
- `/grant_permission` — ユーザー権限（`admin` / `bot_ob` / `common`）・グループ枠・期限の付与/剥奪（`admin`）
- `/set_5sim_api_key` — 5sim API キー設定（`admin`）

#### 5sim・LINE アカウント作成（`admin`）
- `/5sim_status` — 5sim 残高および香港番号の在庫・単価確認
- `/create_line` — 香港番号を取得し LINE アカウントを新規登録（`stock` / `managed`）

#### LINE セッション・グループ管理（`bot_ob` 以上）
- `/login_line` — トークン / QR / メールで LINE ログイン
- `/logout_line` — セッション停止および削除
- `/pause_line` — セッションまたはグループの一時停止・再開
- `/bot_list_line` — 管理対象セッション一覧の表示
- `/create_group_id` — LINE グループ作成と `ob_mid` 指定
- `/change_group` — セッションの所属グループ・優先順位（`priority`）変更
- `/del_group_id` — グループ削除（所属セッションは `bot_pool` へ退避）

#### PayPay 自販機・定期契約
- `/shop_list` — 販売中の商品一覧を表示
- `/paypay_buy` — PayPay 送金リンク入力による購入（LINE アカウントは個別スレッドで 15 秒更新 QR を引き渡し）
- `/my_orders` — 自身の購入履歴・権限期限を確認
- `/paypay_login` / `/paypay_status` — PayPay ログイン・残高確認（`admin`）
- `/shop_manage` — 商品登録・価格変更・有効/無効切替（`admin`）
- `/paypay_send` / `/paypay_refund` — PayPay 送金リンク発行・返金処理（`admin`）
- `/sub_manage` — 定期契約の設定・停止・再開・解約（`admin`）
- `/sub_status` / `/sub_pay` — 定期契約状況の確認・PayPay 支払い

### LINE トークルーム内コマンド

各グループで最上位の `active` セッションのみが応答します。

- `/hi` — 生存確認応答（全員）
- `/bot_number` — グループ内の実効 Responder 順位・待機台数を表示（`ob_mid` 専用）
- `/bind <group_id>` — 現在のトークルームを指定 `group_id` に紐付け（`ob_mid` 専用）

## 開発・テスト

```bash
npm run typecheck
npm test
npm run build
```
