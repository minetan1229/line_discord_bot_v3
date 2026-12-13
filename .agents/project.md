# Project Architecture: line_discord_bot_v3

## 1. システム概要と目的
Discord をコントロールプレーンおよび自販機UIとして、複数の LINE セッション（`bot` / `self` / `bot_pool` 販売在庫）を単一の軽量仮想環境（Docker）上で維持・管理し、5sim（香港固定）によるアカウント登録、および TypeScript 移植版 PayPay クライアントによる自動決済・アカウント引き渡し（15秒更新引き継ぎQR）・権限付与・1か月定期契約を行うシステム。

## 2. アーキテクチャ方針とトレードオフ

### 2.1 採用構成: 単一ランタイム（Node.js 22+ / TypeScript）＋ モジュール障害隔離
- **コンテナ構成**: Docker（マルチステージビルドによる `node:22-alpine` ベースの軽量単一イメージ）。`better-sqlite3` 等のネイティブビルド依存は builder ステージに限定し、SQLite WAL のロック問題を避けるためデータは **Docker Named Volume** に永続化する。
- **PayPay・LINE 非公式プロトコル調査方針**: `.agents/reference.md` のリポジトリ群（`PayPaython-mobile`, `awswaf`, `MujaBot_library`, `linejs`, `linejs-register`, `CHRLINE-Patch` 等）を TypeScript 移植・プロトコル調査で参照する際は、`reference/`（`.gitignore` 管理）へ clone/pull して実装・Thrift定義を確認し、あわせて各リポジトリの GitHub Issues / PR 上の仕様変更報告・ワークアラウンドも調査する。PayPay 側は TLS 指紋や AWS WAF 等の仕様変動リスクに備え、`IPayPayClient` インターフェース境界を定義してトランスポート実装（`undici` / `impit` 等）を疎結合に差し替え可能にする。
- **テスト容易性（DI境界）**: `ILineClient` / `IPayPayClient` / `IFivesimClient` のインターフェース境界を設け、実アカウント・実課金なしで単体／結合テストを実行可能にする。
- **トレードオフ（何を優先し、何を捨てるか）**:
  - **優先**: 軽量性（Python ランタイム排除）、起動速度、環境可搬性、LINE Bot の超低遅延応答、単一DBによるデータ整合性。
  - **割り切り（捨てること）**: 複数ホストへの水平スケール、Web管理GUI、PayPay 非公式API移植時の初期実装コスト。
- **プロセス内障害隔離**:
  - LINE の各 `SessionRunner` は独立した非同期ループ＋`try/catch`＋指数バックオフで隔離し、1アカウントの切断・BANが他アカウントや Discord Gateway を巻き込まない。
  - `src/paypay/` および `src/fivesim/` の外部通信はタイムアウト・リトライ上限付きのアダプターとして隔離し、決済・登録側のエラーが常時稼働 LINE Bot の応答速度に影響しないようにする。

### 2.2 LINE Bot 超軽量・高速化方針
- `fetchOps` ループはイベント受信時に最小限の軽量チェックのみ実行する：
  1. `OpType` フィルタ（`bot`: `26` とグループ招待イベントのみ / `self`: `25`, `26`, 既読操作）。
  2. **自己送信ループ防止**: `self` の `OpType.SEND_MESSAGE (25)` 処理時は、Bot 自身が直近に送信した応答メッセージID（インメモリセット＋TTL管理）を除外し、無限自己応答を防ぐ。
  3. プレフィックス判定（`/` 始まり以外の通常メッセージは即座に破棄）。
  4. **重複処理防止**: セッションごとに直近処理済み `last_op_revision`（および直近メッセージID）を保持し、再起動・再接続時の二重応答を防ぐ。
  5. 有効 Responder 判定（TTL付きインメモリキャッシュ＋SQLite `(group_id, status, priority, created_at)` インデックスにより超高速判定。セッション変更・停止時のみ更新）。
- 画像生成（QR）や外部HTTP（PayPay / 5sim）は別非同期タスクに逃がし、`fetchOps` スレッドをブロックしない。

## 3. ディレクトリ・レイヤー構造

```
src/
├── discord/        # 薄いアダプター（コマンド定義・Autocomplete・Ephemeral/個別チャットUI）
├── line/           # SessionManager / SessionRunner / LINEコマンド応答（軽量・高速）
├── paypay/         # IPayPayClient / TypeScript移植版 PayPay クライアント・決済/送金/返金/定期契約
├── fivesim/        # 5sim API クライアント（香港固定）・非同期SMSルーティング登録フロー
├── db/             # SQLite (WAL) 接続・スキーマ初期化・各リポジトリ・オンラインバックアップ
├── crypto/         # AES-256-GCM 暗号化/復号（起動時に32バイト鍵長を厳密検証）
└── config/         # 環境変数読み込みと設定解決（DB優先・.envフォールバック）
```

## 4. ドメインモデルと状態遷移

### 4.1 LINE アカウント（`sessions`）と `bot_pool` 在庫モデル
JSONファイル（`li.json` / `gr.json`）は廃止し、SQLite を単一の信頼できる情報源（Single Source of Truth）とする。

- **`bot_pool` と販売在庫の関係**:
  - `sessions.group_id IS NULL` が `bot_pool`（未割り当てプール）を表す。
  - 販売用在庫（`purpose = 'stock'`, `status = 'stock'`, `owner_discord_id IS NULL`, `group_id IS NULL`）も `bot_pool` 内で待機保管される。
  - 販売時（`/paypay_buy`）は **`bot_pool` 内の `purpose = 'stock'` かつ `status = 'stock'` のアカウントのみ** を自動引き当てて引き渡す。`bot_ob` が所有する `managed` セッション（`owner_discord_id IS NOT NULL`）が誤って販売されることはない。
  - 管理者は `/change_group` で `bot_pool` の `stock` アカウントをグループへ編入（`managed` 化）したり、逆に未使用の管理者所有セッションを `stock` に戻すことも可能。
- **デバイス固定ルール（引き継ぎQR制約対応）**:
  - 新規登録時および `purpose = 'stock'` 保管時: **`ANDROID`（プライマリ端末プロファイル）** のまま維持する（かんたん引き継ぎQR発行のため、`stock` はセカンダリ端末へ切り替えない）。また、普段の在庫待機中は常時 `fetchOps` を張らずオフライン保管とし、軽量性を保つ。
  - `purpose = 'managed'` かつ `type = 'bot'`: `DESKTOPWIN`（`OpType.RECEIVE_MESSAGE = 26` およびグループ招待等を評価）。
  - `purpose = 'managed'` かつ `type = 'self'`: `IOSIPAD`（`OpType.RECEIVE_MESSAGE = 26`, `OpType.SEND_MESSAGE = 25`, 既読管理を評価）。
- **ステータス (`status`)**:
  - 運用系: `active` | `sleep`（一時停止中） | `expired` | `ban`
  - 販売系: `stock`（`bot_pool` 待機在庫） -> `reserved`（決済処理中の短時間ロック） -> `sold`（引き渡し完了・サーバー側セッション完全停止）
- **Bot 一時停止と再開 (`active` ⇄ `sleep`)**:
  - `/pause_line` による手動停止では `paused_reason = 'manual'`、定期契約切れによる自動停止では `paused_reason = 'billing'` を記録し、課金復帰時に手動停止中の Bot まで誤って再開しないよう区別する。
- **同一 MID の複数セッション許容**: `mid` が重複しても `uuid`（UUIDv4）単位で別レコード・別セッションとして管理する。

### 4.2 グループ管理・LINEトークルーム紐付け・フェイルオーバー（`groups`）
- `group_id`（内部管理UUIDv4）と `line_gid`（実際のLINEトークルームMID、未参加時は `NULL`）を分離する。
- **LINE トークルーム（`line_gid`）の紐付け（バインド）**:
  - `groups` 作成直後は `line_gid = NULL`。
  - 所属する `managed` Bot が LINE トークルームへ招待された際（`OpType.NOTIFIED_INVITE_INTO_CHAT` 検知＋自動参加）、またはトークルーム内で `ob_mid` が `/bind <group_id>` を実行した際に `groups.line_gid` を自動バインドする（別グループへの二重バインドは `UNIQUE` 制約で拒否）。
- **`self` の扱い**: `self` も運用時は1つの `group_id` に所属する。
- **Responder 選出とフェイルオーバー**:
  - `bot1`〜`bot5` の番号書き換えは行わず、`priority`（昇順）＋ `created_at`（昇順）で動的に最上位の `status = 'active'` セッション1件のみが応答する。

### 4.3 権限・所有権モデル
1. **Discord 側権限 (`user_permissions.role`)**:
   - `admin`: 全コマンド操作可能。
   - `bot_ob`: **自身が `owner_discord_id` であるグループおよびセッションのみ** 操作可能（他人の `bot_pool` セッションやグループは閲覧・操作不可 / IDOR防止）。
   - `common`: 一般ユーザー。`/help`, `/shop_list`, `/paypay_buy`, `/my_orders`, `/sub_status`, `/sub_pay` のみ利用可能。
2. **LINE 側権限 (`groups.ob_mid`)**:
   - 各LINEグループにおける最高権限者の `mid`。`/bot_number`, `/bind` 等はこの `ob_mid` のみ実行可能。

## 5. 主要ワークフローとセキュリティ仕様

### 5.1 初期設定・暗号鍵・認証情報管理
- **暗号鍵検証**: 起動時に `MASTER_ENCRYPTION_KEY` が 32バイト（64桁hex 等）であることを厳密検証し、不正・未設定時は起動を即時拒否する。
- **初回 Admin 設定 (`/set_admin`)**: `user_permissions` に `admin` が 0件のときのみ先着登録可、1名登録後は自動ロック。`.env` の `INITIAL_ADMIN_ID` による事前シードにも対応。
- **動的シークレット管理**: `/set_5sim_api_key` や PayPay セッションは `.env` を書き換えず、AES-256-GCM で暗号化して SQLite `settings` に保存する（参照優先順位: `DB > .env`）。
- **登録アカウント情報**: 新規登録時の初期アカウント名は `hex_<random>` 形式とし、パスワード（既定 `DEFAULT_LINE_PASSWORD`）および `auth_token` は AES-256-GCM で暗号化保存する。

### 5.2 5sim 香港特化登録フロー
- 登録国は **`hongkong` 固定**。連続登録による IP BAN を緩和するため、任意の登録用プロキシ（`LINE_REGISTER_PROXY_URL`）および登録最小クールダウン間隔を設定可能にする。
- コマンド入口で即座に `deferReply({ flags: MessageFlags.Ephemeral })` を返し、非同期ルーティングで「番号確保 → SMSコード受信ポーリング（最大120秒）→ 未着時自動キャンセル返金 → `bot_pool`（`purpose='stock'` または指定 `group_id`）へ保存」まで完結させる。リトライ上限（例: 2回）で無限課金を防ぐ。

### 5.3 PayPay 自動受け取りリンク Box ＆ 商品納品・リカバリフロー
1. **URL検証と瞬間ロックによるゾンビ在庫防止**:
   - 受け取り入力 Box へ入力されたリンクは **`^https://pay\.paypay\.ne\.jp/[A-Za-z0-9_-]+$`** のホワイトリストで厳格検証し、リンクIDを正規化する。
   - **入力画面を開いただけでは在庫をロックしない**。ユーザーがリンクを送信した瞬間の短い SQLite トランザクション内で `orders.status = 'verifying'` ＆ `bot_pool` 在庫1件を `reserved`（`reserved_until = now + 5分`）へ確保する。期限切れ `reserved` は定期スイーパーで自動解放する。
   - `paypay_link_id` 一意制約で二重使用を防ぎ、`link_check`（金額一致・状態確認）→ `link_receive` を実行する。通信断等で成否不明になった場合は再照会し、失敗時は即座に `stock` へ戻す。
2. **LINE アカウント引き渡し（15秒引き継ぎQR + 個別チャット + 代替在庫・復旧）**:
   - 決済確定後、設定された `delivery_channel_id` 配下に購入者＋Botのみの **Private Thread**（権限不足や上限時は DM フォールバック）を作成し、`uuid` / `mid` を通知して **15秒更新のかんたん引き継ぎQR**（メモリ上PNG生成）を表示する。
   - **在庫不良時自動代替**: 引き渡し直前のトークン接続／QR発行で当該在庫の BAN・失効が発覚した場合、該当在庫を `ban`/`expired` へ更新し、`bot_pool` の別 `stock` 在庫で自動再試行する。代替在庫がない場合は `orders.status = 'refund_pending'` として管理者へ緊急通知し、`/paypay_refund` で返金する。
   - **引き継ぎ完了検知とスレッド整理**: サーバー側セッション切断（引き抜かれ）検知でQR更新を停止して `sold` 確定。スレッド上限（Discord 1000スレッド制限）回避のため、完了・タイムアウト・返金時はスレッドを即時 **Archive + Lock** する。
   - **再起動リカバリ**: 起動時に `orders.status = 'delivering'` の未完了注文を検出し、対象スレッドへ「引き継ぎQR再開ボタン」を自動投稿して購入者が置き去りにならないようにする。
3. **Bot 権限付与**:
   - `bot_permission` 購入時は `user_permissions` に `bot_ob`・`max_groups`・`expires_at`（および Discord ロール）を原子的に付与する。
4. **送金リンク作成・ログ返金 (`/paypay_send`, `/paypay_refund`)**:
   - `/paypay_refund` はトランザクションで `orders.status !== 'refunded'` を事前ロックして**二重返金を完全防止**し、返金用送金リンク（`create_link`）を発行（残高不足時はエラー通知して状態ロールバック）、権限付与済み注文なら権限も自動剥奪する。

### 5.4 監査・運用ログ・DBバックアップ／削除（会話ログは記録しない）
- Discord / LINE の通常会話は一切保存しない。起動、高負荷警告、セッション遷移、5sim、購入/返金、定期契約、権限変更のみ `audit_logs` へ記録する。
- **ログ肥大化防止・手動削除**: 定期スイーパーが一定保持期間（例: 90日超過または最大件数超過）の古い `audit_logs` を自動パージするほか、`admin` は Discord の `/logs_delete` から期間・カテゴリ指定または全削除ができる（誤操作防止の確認ボタン付き、削除イベント自体は監査チャンネルへ通知）。
- **オンラインバックアップ・DB初期化**:
  - `admin` は `/backup_db` で SQLite `VACUUM INTO` による安全なホットバックアップを取得できる。
  - `admin` は `/db_reset` で Discord から DB のデータ消去またはファイル削除を伴う完全初期化を実行できる（2段階確認モーダル必須、実行前に稼働中の全 `SessionRunner` を安全停止し、DBクローズ後に削除・再初期化または安全初期化を行う）。

### 5.5 1か月定期契約（PayPay サブスクリプション＆自動停止）
- **契約単位と権限整合**: `subscriptions` が対象グループ（`group_id`）の 1か月（30日）契約の正とし、契約が `active` である間、契約者の対象グループ操作権限（`bot_ob`）を有効とする。単発の `bot_permission` 購入は `user_permissions.expires_at` で独立管理し、競合させない。
- **累計充当・更新計算ルール**:
  - 支払い（`/sub_pay`）ごとに `paid_total_jpy` と `credit_jpy` に加算する。`credit_jpy >= monthly_price_jpy` を満たすたびに `N = floor(credit_jpy / monthly_price_jpy)` か月分（`N * 30日`）を消費・延長する。月額未満の入金時は `credit_jpy` に積み立てられるが、契約が `suspended` の場合は `monthly_price_jpy` 以上が貯まるまで再開しない。
  - **起算日**: `status === 'active'` のまま追加延長する場合は `current_period_end + N * 30日`、`status === 'suspended'` から復帰する場合は不正な即再失効を防ぐため **`now + N * 30日`** を新期限とする。
- **自動停止・自動再開**: 定期ジョブが `current_period_end < now` を検出したら `suspended` へ遷移し、対象グループの `active` セッションを `sleep` (`paused_reason = 'billing'`) で停止。支払い完了時は `paused_reason = 'billing'` のセッションのみ自動再開する。

### 5.6 高負荷防止・過負荷対策（Discord / LINE 両側）
1. **Discord 側**:
   - ユーザー単位コマンドクールダウン Map（**TTL自動掃除付き**でメモリリーク防止）、決済・登録・ログインの二重実行ロック（In-Flight Lock）、外部API同時実行 Semaphore。
   - 15秒QR更新の同時実行数やメッセージ編集間隔を制御し、Discord チャンネル添付ファイル編集レート制限（429）を回避する。
2. **LINE 側**:
   - O(1) `/` プレフィックス破棄＋`last_op_revision` 重複排除＋自己送信除外ガード。
   - TTL自動掃除付き Token Bucket によるグループ／送信者単位のフラッド制御（超過時はサイレントドロップ）。
   - セッション単位の送信スロットリング＋高負荷時の新規登録・QR生成抑制（既存稼働セッション維持優先）。

## 6. 開発・実装ロードマップ
1. **Phase 1**: PayPay クライアントの TypeScript 移植（`src/paypay/`, `IPayPayClient` 境界含む）と単体テスト
2. **Phase 2**: SQLite (WAL) スキーマ・リポジトリ・AES-256-GCM 暗号化基盤・ホットバックアップ（`src/db/`, `src/crypto/`）
3. **Phase 3**: LINE `SessionManager` / `SessionRunner` 超軽量実装・招待バインド・15秒引き継ぎQR制御（`src/line/`）
4. **Phase 4**: 5sim 香港登録ルーティングフロー（`src/fivesim/`）
5. **Phase 5**: Discord Bot スラッシュコマンド・Private Thread 自動生成・受け取り Box UI・定期契約ジョブ（`src/discord/`）
6. **Phase 6**: Docker（マルチステージ軽量単一コンテナ + Named Volume）ビルド検証・結合テスト
