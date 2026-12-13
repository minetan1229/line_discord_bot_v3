# Command Reference (`.agents/command.md`)

Bot ごとにコマンド仕様・権限・レート制限・出力ルールを定義する。

---

## 1. Discord Bot コマンド一覧

全スラッシュコマンドは原則として **3秒以内に `deferReply({ flags: MessageFlags.Ephemeral })`** を実行し、機密情報（トークン・QR・リンク・パスワード等）を公開チャンネルに出力しない。また、高負荷防止のため全コマンドにユーザー単位のクールダウンおよび重い処理の二重実行ロック（In-Flight Lock）を適用する。

### 1.1 全体・ヘルプ・監視
| コマンド | 最低権限 | レート制限 | 概要・仕様 |
|---|---|---|---|
| `/help` | `common` | なし | 実行者の権限（`admin` / `bot_ob` / `common`）で利用可能なコマンド一覧と詳細を Ephemeral 表示する。 |
| `/ping` | `bot_ob` | 3回/分（ユーザー単位） | Discord Gateway / SQLite / 稼働セッションの応答レイテンシを確認する。 |
| `/sys` | `admin` | なし | CPU使用率、メモリ使用量、稼働中 `SessionRunner` 数、PayPayログイン状態を表示する。 |
| `/logs` | `admin` | なし | `audit_logs` から起動ログ・購入ログ・定期契約ログ・高負荷警告ログ・セッションログ等をカテゴリ別および件数指定で Ephemeral 表示する。 |
| `/logs_delete` | `admin` | なし | 引数: `target` (`audit_logs`/`paypay_logs`/`both`), `before_days` (任意), `category` (任意)。確認ボタン付きでログを削除し、監査チャンネルへ削除実行を通知する。 |
| `/backup_db` | `admin` | なし | SQLite `VACUUM INTO` により安全なホットバックアップを作成し、保存先またはダウンロードを返す。 |
| `/db_reset` | `admin` | なし | 引数: `mode` (`data_only`: 業務データのみ消去し設定・Admin権限は維持 / `full_reset`: 事前バックアップ作成後に全 `SessionRunner` 停止・DBファイル (`-wal`/`-shm`含む) 削除＆空DB再初期化)。誤操作防止の2段階確認（モーダル入力）必須。 |
| `/restart` | `admin` | なし | 稼働中の全 `SessionRunner` と DB を安全にフラッシュ・停止し、プロセスを再起動する。 |

### 1.2 初期設定・権限管理
| コマンド | 最低権限 | 引数 | 概要・仕様 |
|---|---|---|---|
| `/set_admin` | 初回のみ全員（1名登録後はロック） | なし | `user_permissions` に `admin` が 0件のときのみ、実行者を `admin` として登録する。1名登録後は自動ロックされる。 |
| `/set_server` | `admin` | `audit_channel`, `shop_channel` (任意), `delivery_channel` (任意) | 操作対象サーバーID・監査ログチャンネル・自販機チャンネル・15秒引き継ぎQR個別スレッド作成用親チャンネルを DB `settings` に保存する。 |
| `/grant_permission` | `admin` | `user`, `role` (`bot_ob`/`common`/`admin`), `max_groups`, `days` (任意) | Discord ユーザーへ権限・操作可能グループ枠・有効期限を手動付与または剥奪する。 |
| `/set_5sim_api_key` | `admin` | `api_key` | 5sim APIキーを AES-256-GCM で暗号化し DB `settings` に保存する（`.env` は書き換えない）。 |

### 1.3 5sim（香港固定）・LINEアカウント作成
| コマンド | 最低権限 | 引数 | 概要・仕様 |
|---|---|---|---|
| `/5sim_status` | `admin` | `operator` (任意, 既定 `any`) | 5sim 残高、香港 (`hongkong`) の電話番号在庫数および単価を表示する。 |
| `/create_line` | `admin` | `purpose` (`stock`/`managed`), `type` (`bot`/`self`), `operator` (任意, 既定 `any`), `group` (任意, Autocomplete) | 香港の電話番号を 5sim で取得し、SMSコード受信まで非同期ルーティングして LINE アカウントを新規登録する（タイムアウト時は自動キャンセル返金）。`purpose='stock'` は `bot_pool` (`group_id=NULL`, `ANDROID`固定, オフライン保管) へ登録し、登録名 (`hex_<random>`)・パスワード・トークンを暗号化して DB 保存する。 |

### 1.4 LINE セッション管理（`bot_ob` は自身が `owner_discord_id` の対象のみ）
| コマンド | 最低権限 | 引数 | 概要・仕様 |
|---|---|---|---|
| `/login_line` | `bot_ob` | `type` (`bot`/`self`), `method` (`token`/`qr`/`email`), `group` (任意, Autocomplete, 未指定時は自身の `bot_pool`) | 既存トークン再ログイン・QRログイン（PNGバッファをEphemeral表示）・メールログインを実行する。完了後に `owner_discord_id` 付きで DB 保存し、UUID/MID/登録名を通知する。 |
| `/logout_line` | `bot_ob` | `uuid` (Autocomplete 最大25件・所有範囲のみ) | 確認ボタン付きで対象セッションを安全停止し、`sessions` から完全削除する。 |
| `/pause_line` | `bot_ob` | `state` (`pause`/`resume`), `uuid` (任意, Autocomplete), `group` (任意, Autocomplete) | 対象セッションまたはグループ全体を一時停止（`sleep`, `paused_reason='manual'`）または再開（`active`）する。停止時は接続を安全終了し、上位停止時は同グループ内の次順位へ自動フェイルオーバーする。 |
| `/bot_list_line` | `bot_ob` | `group` (任意, Autocomplete) | 所有権範囲内のセッション（`admin` は `bot_pool` 在庫含む全体）の `uuid`, `mid`, `display_name`, `purpose`, `status`, `group_id`, `priority` を表示する。 |

### 1.5 LINE グループ管理
| コマンド | 最低権限 | 引数 | 概要・仕様 |
|---|---|---|---|
| `/create_group_id` | `bot_ob` | `name`, `bot_type` (`bot`/`self`), `ob_mid` | 新規グループを作成する（`bot_ob` は自身の `max_groups` 上限まで）。`ob_mid` がその LINE グループ内の最高権限者になる。 |
| `/change_group` | `bot_ob` | `uuid` (Autocomplete), `group` (任意, Autocomplete, 未指定で `bot_pool`), `priority` (任意) | セッションの所属グループ変更、`bot_pool`（`group_id = NULL`）への退避、Responder 優先順位（`priority`）変更を行う。 |
| `/del_group_id` | `bot_ob` | `group` (Autocomplete) | グループを削除する。所属していた `sessions.group_id` は `ON DELETE SET NULL` により自動的に `bot_pool` へ戻る。 |

### 1.6 PayPay 自販機・引き渡し・送金・返金
| コマンド | 最低権限 | 引数 | 概要・仕様 |
|---|---|---|---|
| `/shop_list` | `common` | なし | 販売中の商品一覧（LINEアカウント在庫数・Bot権限付与プラン・価格）を表示し、購入ボタンを提供する。 |
| `/paypay_buy` | `common` | `product` (Autocomplete) | **PayPay 受け取り入力 Box（モーダル）**を表示する（入力開いただけでは在庫ロックしない）。送金リンク送信時に `^https://pay\.paypay\.ne\.jp/[A-Za-z0-9_-]+$` 検証と `bot_pool` 在庫 (`purpose='stock'`, `status='stock'`) の瞬間仮押さえ（`reserved_until` 5分）を行い、二重使用検証・金額一致確認・自動受取を実行：<br>・**`line_account`**: `delivery_channel_id` 配下に購入者＋Botの **Private Thread（権限不足時はDM）** を作成し、`uuid`/`mid` 通知と **15秒更新のLINE引き継ぎQR** を表示。在庫不良時は別 `stock` へ自動代替（枯渇時は `refund_pending`）。引き継ぎ完了（セッション消滅）検知でQR停止・`sold` 確定・スレッドを **Archive + Lock**。<br>・**`bot_permission`**: 購入者へ `bot_ob` 権限・グループ枠・有効期限・Discordロールを自動付与。 |
| `/my_orders` | `common` | なし | 自身の購入履歴・支払い金額・付与済み権限の有効期限を確認する。 |
| `/paypay_login` | `admin` | `phone`, `password`, `auth_url` (2段階認証時) | TS版 PayPay クライアントでログインし、セッションを AES-256-GCM で暗号化して DB `settings` に保存する。 |
| `/paypay_status` | `admin` | なし | PayPay のログイン状態および現在残高を確認する。 |
| `/shop_manage` | `admin` | `action` (`add`/`toggle`/`price`), `kind` (`line_account`/`bot_permission`), `price_jpy`, `grant_max_groups`, `grant_days`, `discord_role` | 自販機商品の登録・価格変更・有効/無効切り替えを行う。 |
| `/paypay_send` | `admin` | `amount_jpy`, `passcode` (任意), `target_user` (任意) | PayPay 送金リンクを生成し、`paypay_logs` (`action='send'`) へ記録した上で Ephemeral（または対象者へ通知）でリンクを返す。 |
| `/paypay_refund` | `admin` | `order_id` または `log_id` (Autocomplete), `amount_jpy` (任意, 既定は注文全額), `passcode` (任意) | トランザクションで未返金を事前ロック（二重返金防止）した上で返金用 PayPay 送金リンクを発行し、購入者の個別チャット/DMへ送付する。`orders.status = 'refunded'` へ更新し、`bot_permission` の場合は付与権限を剥奪する。 |
| `/sub_manage` | `admin` | `action` (`assign`/`suspend`/`resume`/`cancel`), `user`, `group` (任意, Autocomplete), `monthly_price_jpy` (任意), `days` (任意, 既定30) | 指定した Discord User に 1か月定期契約（対象グループ・月額料金・期限）を設定・停止・再開・解約する。 |
| `/sub_status` | `common` | `sub_id` (任意, Autocomplete) | 自分の定期契約状況（対象グループ・月額・累計支払額・次回支払期限・停止状態）を確認する。 |
| `/sub_pay` | `common` | `sub_id` (Autocomplete) | 指定した定期契約の PayPay 自動受け取り入力 Box を開き、支払額に応じて契約期限（30日単位・累計残高充当）を延長する。`suspended` 状態の契約は自動で `active` へ復帰し、課金停止中（`paused_reason = 'billing'`）だった LINE Bot を自動再開する。 |

---

## 2. LINE Bot コマンド一覧（トークルーム内）

LINE 側の処理は**超軽量・高速動作**を最優先とし、各グループで最上位の `active` セッション（`ORDER BY priority ASC, created_at ASC LIMIT 1`）のみが 1回だけ応答する。

### 2.1 共通ルール・高負荷防止
- **イベントフィルタ（O(1) 高速破棄・自己ループ防止）**:
  - `type = 'bot'` (`DESKTOPWIN`): `OpType.RECEIVE_MESSAGE (26)` およびグループ招待イベントを評価。
  - `type = 'self'` (`IOSIPAD`): `OpType.RECEIVE_MESSAGE (26)` および `OpType.SEND_MESSAGE (25)`、既読管理を評価。ただし自分が送信した応答メッセージIDは除外し自己応答ループを防ぐ。
  - セッションごとの `last_op_revision` により、再接続・再起動時のイベント重複処理を防止する。
  - プレフィックス `/` 以外の通常メッセージは DB アクセス前に即時破棄する。
- **フラッド保護・送信スロットリング**:
  - グループ単位／送信者単位の TTL 付き Token Bucket を超過したコマンド連打はサイレントドロップ（応答スキップ）する。
  - 同一セッションの連続送信に最小インターバルを設け、LINE 側のレート制限・凍結を防ぐ。
- **応答フォーマット**:
  - すべての返信メッセージ末尾に `id:[6桁ランダム英数字]` を付与する。
  - 1メッセージ上限は **9994文字** とし、超過時は安全に分割送信するかテキストファイル送信へフォールバックする。

### 2.2 コマンド一覧
| コマンド | 実行権限 | 概要 |
|---|---|---|
| `/hi` | 全員 | 高速生存確認応答を返す（`id:[6桁]` 付与）。 |
| `/bot_number` | `ob_mid` 専用 | 現在のグループ内で稼働中の実効 Responder 順位・待機中 `active` 台数を返す。送信者 `MID !== groups.ob_mid` の場合は無視または拒否する。 |
| `/bind <group_id>` | `ob_mid` 専用 | 現在のLINEトークルーム（`line_gid`）を指定 `group_id` に紐付ける（未参加からの手動バインド用。招待時自動参加による自動バインドも併用）。 |

---

## 3. 内部モジュール境界（コード規約連携）
- `src/discord/`: UI・権限チェック・入力検証のみ（SQLiteやPayPay/LINEロジックを直接書かない）。
- `src/line/`: `SessionManager` / `SessionRunner` と軽量コマンド応答。
- `src/paypay/`: TS移植版 PayPay APIクライアント＋受け取りBox検証・送金・ログ返金。
- `src/fivesim/`: 香港専用 5sim APIクライアント＋非同期コード待機ルーティング。
- `src/db/` & `src/crypto/`: SQLite WAL リポジトリと AES-256-GCM 暗号化。
