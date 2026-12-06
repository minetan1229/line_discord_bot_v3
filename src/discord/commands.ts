import {
  ChannelType,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
  SlashCommandBuilder,
  type SlashCommandOptionsOnlyBuilder,
} from 'discord.js';
import type { CommandRole } from './types.js';

export interface CommandSpec {
  name: string;
  minRole: CommandRole;
  description: string;
  usesModal: boolean;
  builder: SlashCommandBuilder | SlashCommandOptionsOnlyBuilder;
}

const AUDIT_CATEGORY_CHOICES = [
  { name: 'startup', value: 'startup' },
  { name: 'session', value: 'session' },
  { name: 'fivesim', value: 'fivesim' },
  { name: 'purchase', value: 'purchase' },
  { name: 'paypay', value: 'paypay' },
  { name: 'subscription', value: 'subscription' },
  { name: 'auth', value: 'auth' },
  { name: 'load', value: 'load' },
] as const;

const BOT_TYPE_CHOICES = [
  { name: 'bot', value: 'bot' },
  { name: 'self', value: 'self' },
] as const;

export function buildCommandSpecs(): CommandSpec[] {
  const helpBuilder = new SlashCommandBuilder()
    .setName('help')
    .setDescription('利用可能なコマンド一覧を表示します');

  const pingBuilder = new SlashCommandBuilder()
    .setName('ping')
    .setDescription('Discord Gateway・DB・稼働セッションの応答速度を確認します');

  const sysBuilder = new SlashCommandBuilder()
    .setName('sys')
    .setDescription('システム負荷・稼働セッション数・PayPayログイン状態を確認します');

  const logsBuilder = new SlashCommandBuilder()
    .setName('logs')
    .setDescription('監査ログをカテゴリ別に表示します')
    .addStringOption((opt) =>
      opt
        .setName('category')
        .setDescription('ログカテゴリ')
        .setRequired(false)
        .addChoices(...AUDIT_CATEGORY_CHOICES),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('limit')
        .setDescription('表示件数 (1〜50)')
        .setRequired(false)
        .setMinValue(1)
        .setMaxValue(50),
    );

  const logsDeleteBuilder = new SlashCommandBuilder()
    .setName('logs_delete')
    .setDescription('監査ログ・PayPayログを確認付きで削除します')
    .addStringOption((opt) =>
      opt
        .setName('target')
        .setDescription('削除対象テーブル')
        .setRequired(true)
        .addChoices(
          { name: 'audit_logs', value: 'audit_logs' },
          { name: 'paypay_logs', value: 'paypay_logs' },
          { name: 'both', value: 'both' },
        ),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('before_days')
        .setDescription('指定日数より古いログのみ削除')
        .setRequired(false)
        .setMinValue(0),
    )
    .addStringOption((opt) =>
      opt
        .setName('category')
        .setDescription('audit_logs 削除時の対象カテゴリ')
        .setRequired(false)
        .addChoices(...AUDIT_CATEGORY_CHOICES),
    );

  const backupDbBuilder = new SlashCommandBuilder()
    .setName('backup_db')
    .setDescription('SQLite オンラインホットバックアップを作成します');

  const dbResetBuilder = new SlashCommandBuilder()
    .setName('db_reset')
    .setDescription('データベースを2段階確認付きで初期化します')
    .addStringOption((opt) =>
      opt
        .setName('mode')
        .setDescription('初期化モード')
        .setRequired(true)
        .addChoices(
          { name: 'data_only', value: 'data_only' },
          { name: 'full_reset', value: 'full_reset' },
        ),
    );

  const restartBuilder = new SlashCommandBuilder()
    .setName('restart')
    .setDescription('全LINEセッションとDBを安全停止しプロセスを再起動します');

  const setAdminBuilder = new SlashCommandBuilder()
    .setName('set_admin')
    .setDescription('初回のみ実行者を管理者として登録します');

  const setServerBuilder = new SlashCommandBuilder()
    .setName('set_server')
    .setDescription('サーバーIDと各種通知・納品チャンネルを設定します')
    .addChannelOption((opt) =>
      opt
        .setName('audit_channel')
        .setDescription('監査ログ通知チャンネル')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(true),
    )
    .addChannelOption((opt) =>
      opt
        .setName('shop_channel')
        .setDescription('自販機チャンネル')
        .addChannelTypes(ChannelType.GuildText, ChannelType.GuildAnnouncement)
        .setRequired(false),
    )
    .addChannelOption((opt) =>
      opt
        .setName('delivery_channel')
        .setDescription('15秒引き継ぎQRスレッド作成用親チャンネル')
        .addChannelTypes(ChannelType.GuildText)
        .setRequired(false),
    );

  const grantPermissionBuilder = new SlashCommandBuilder()
    .setName('grant_permission')
    .setDescription('ユーザーへ権限・グループ枠・有効期限を付与します')
    .addUserOption((opt) =>
      opt.setName('user').setDescription('対象ユーザー').setRequired(true),
    )
    .addStringOption((opt) =>
      opt
        .setName('role')
        .setDescription('付与権限')
        .setRequired(true)
        .addChoices(
          { name: 'bot_ob', value: 'bot_ob' },
          { name: 'common', value: 'common' },
          { name: 'admin', value: 'admin' },
        ),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('max_groups')
        .setDescription('最大管理グループ数')
        .setRequired(true)
        .setMinValue(0),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('days')
        .setDescription('有効日数（未指定時は無期限）')
        .setRequired(false)
        .setMinValue(1),
    );

  const set5simApiKeyBuilder = new SlashCommandBuilder()
    .setName('set_5sim_api_key')
    .setDescription('5sim APIキーを暗号化してDBへ保存します')
    .addStringOption((opt) =>
      opt.setName('api_key').setDescription('5sim APIキー').setRequired(true),
    );

  const fivesimStatusBuilder = new SlashCommandBuilder()
    .setName('5sim_status')
    .setDescription('5sim残高および香港(hongkong)LINE番号在庫を確認します')
    .addStringOption((opt) =>
      opt
        .setName('operator')
        .setDescription('オペレーター指定 (既定: any)')
        .setRequired(false),
    );

  const createLineBuilder = new SlashCommandBuilder()
    .setName('create_line')
    .setDescription('5sim(香港)でLINEアカウントを新規登録します')
    .addStringOption((opt) =>
      opt
        .setName('purpose')
        .setDescription('用途')
        .setRequired(true)
        .addChoices(
          { name: 'stock', value: 'stock' },
          { name: 'managed', value: 'managed' },
        ),
    )
    .addStringOption((opt) =>
      opt
        .setName('type')
        .setDescription('セッション種別')
        .setRequired(true)
        .addChoices(...BOT_TYPE_CHOICES),
    )
    .addStringOption((opt) =>
      opt
        .setName('operator')
        .setDescription('5simオペレーター (既定: any)')
        .setRequired(false),
    )
    .addStringOption((opt) =>
      opt
        .setName('group')
        .setDescription('所属グループID (managed時のみ)')
        .setRequired(false)
        .setAutocomplete(true),
    );

  const loginLineBuilder = new SlashCommandBuilder()
    .setName('login_line')
    .setDescription('既存トークン・QR・メールでLINEアカウントにログインします')
    .addStringOption((opt) =>
      opt
        .setName('type')
        .setDescription('セッション種別')
        .setRequired(true)
        .addChoices(...BOT_TYPE_CHOICES),
    )
    .addStringOption((opt) =>
      opt
        .setName('method')
        .setDescription('ログイン方式')
        .setRequired(true)
        .addChoices(
          { name: 'token', value: 'token' },
          { name: 'qr', value: 'qr' },
          { name: 'email', value: 'email' },
        ),
    )
    .addStringOption((opt) =>
      opt
        .setName('group')
        .setDescription('所属グループID（未指定時は自身のbot_pool）')
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt.setName('token').setDescription('LINE認証トークン (token方式)').setRequired(false),
    )
    .addStringOption((opt) =>
      opt.setName('email').setDescription('メールアドレス (email方式)').setRequired(false),
    )
    .addStringOption((opt) =>
      opt.setName('password').setDescription('パスワード (email方式)').setRequired(false),
    )
    .addStringOption((opt) =>
      opt.setName('pincode').setDescription('PINコード (任意)').setRequired(false),
    );

  const logoutLineBuilder = new SlashCommandBuilder()
    .setName('logout_line')
    .setDescription('LINEセッションを確認付きで停止・削除します')
    .addStringOption((opt) =>
      opt
        .setName('uuid')
        .setDescription('対象セッションUUID')
        .setRequired(true)
        .setAutocomplete(true),
    );

  const pauseLineBuilder = new SlashCommandBuilder()
    .setName('pause_line')
    .setDescription('LINEセッションまたはグループ全体を一時停止/再開します')
    .addStringOption((opt) =>
      opt
        .setName('state')
        .setDescription('操作内容')
        .setRequired(true)
        .addChoices(
          { name: 'pause', value: 'pause' },
          { name: 'resume', value: 'resume' },
        ),
    )
    .addStringOption((opt) =>
      opt
        .setName('uuid')
        .setDescription('対象セッションUUID')
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt
        .setName('group')
        .setDescription('対象グループID')
        .setRequired(false)
        .setAutocomplete(true),
    );

  const botListLineBuilder = new SlashCommandBuilder()
    .setName('bot_list_line')
    .setDescription('所有権範囲内のLINEセッション一覧を表示します')
    .addStringOption((opt) =>
      opt
        .setName('group')
        .setDescription('対象グループIDで絞り込み')
        .setRequired(false)
        .setAutocomplete(true),
    );

  const createGroupIdBuilder = new SlashCommandBuilder()
    .setName('create_group_id')
    .setDescription('LINE Bot運用グループを新規作成します')
    .addStringOption((opt) =>
      opt.setName('name').setDescription('グループ表示名').setRequired(true),
    )
    .addStringOption((opt) =>
      opt
        .setName('bot_type')
        .setDescription('Bot種別')
        .setRequired(true)
        .addChoices(...BOT_TYPE_CHOICES),
    )
    .addStringOption((opt) =>
      opt.setName('ob_mid').setDescription('LINE側最高権限者のMID').setRequired(true),
    );

  const changeGroupBuilder = new SlashCommandBuilder()
    .setName('change_group')
    .setDescription('セッションの所属グループ・bot_pool退避・優先順位を変更します')
    .addStringOption((opt) =>
      opt
        .setName('uuid')
        .setDescription('対象セッションUUID')
        .setRequired(true)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt
        .setName('group')
        .setDescription('移動先グループID（未指定時はbot_poolへ退避）')
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('priority')
        .setDescription('Responder優先順位（昇順）')
        .setRequired(false)
        .setMinValue(1)
        .setMaxValue(10000),
    );

  const delGroupIdBuilder = new SlashCommandBuilder()
    .setName('del_group_id')
    .setDescription('グループを削除し所属セッションをbot_poolへ戻します')
    .addStringOption((opt) =>
      opt
        .setName('group')
        .setDescription('削除対象グループID')
        .setRequired(true)
        .setAutocomplete(true),
    );

  const shopListBuilder = new SlashCommandBuilder()
    .setName('shop_list')
    .setDescription('販売中の商品一覧と在庫数・購入ボタンを表示します');

  const paypayBuyBuilder = new SlashCommandBuilder()
    .setName('paypay_buy')
    .setDescription('PayPayリンク入力Boxを開いて商品を購入します')
    .addStringOption((opt) =>
      opt
        .setName('product')
        .setDescription('購入する商品')
        .setRequired(true)
        .setAutocomplete(true),
    );

  const myOrdersBuilder = new SlashCommandBuilder()
    .setName('my_orders')
    .setDescription('自身の購入履歴・支払い金額・権限有効期限を確認します');

  const paypayLoginBuilder = new SlashCommandBuilder()
    .setName('paypay_login')
    .setDescription('PayPayアカウントにログインしセッションを暗号化保存します')
    .addStringOption((opt) =>
      opt.setName('phone').setDescription('PayPay電話番号').setRequired(false),
    )
    .addStringOption((opt) =>
      opt.setName('password').setDescription('PayPayパスワード').setRequired(false),
    )
    .addStringOption((opt) =>
      opt.setName('auth_url').setDescription('2段階認証用OTLリンクURL').setRequired(false),
    );

  const paypayStatusBuilder = new SlashCommandBuilder()
    .setName('paypay_status')
    .setDescription('PayPayログイン状態および現在残高を確認します');

  const shopManageBuilder = new SlashCommandBuilder()
    .setName('shop_manage')
    .setDescription('自販機商品の追加・価格変更・有効切替を行います')
    .addStringOption((opt) =>
      opt
        .setName('action')
        .setDescription('管理アクション')
        .setRequired(true)
        .addChoices(
          { name: 'add', value: 'add' },
          { name: 'toggle', value: 'toggle' },
          { name: 'price', value: 'price' },
        ),
    )
    .addStringOption((opt) =>
      opt
        .setName('product')
        .setDescription('対象商品ID (toggle/price時)')
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt.setName('name').setDescription('商品名 (add時)').setRequired(false),
    )
    .addStringOption((opt) =>
      opt
        .setName('kind')
        .setDescription('商品種別 (add時)')
        .setRequired(false)
        .addChoices(
          { name: 'line_account', value: 'line_account' },
          { name: 'bot_permission', value: 'bot_permission' },
        ),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('price_jpy')
        .setDescription('価格（円）')
        .setRequired(false)
        .setMinValue(1),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('grant_max_groups')
        .setDescription('bot_permission時の最大グループ数')
        .setRequired(false)
        .setMinValue(0),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('grant_days')
        .setDescription('bot_permission時の有効日数')
        .setRequired(false)
        .setMinValue(1),
    )
    .addRoleOption((opt) =>
      opt
        .setName('discord_role')
        .setDescription('連動付与するDiscordロール')
        .setRequired(false),
    );

  const paypaySendBuilder = new SlashCommandBuilder()
    .setName('paypay_send')
    .setDescription('PayPay送金リンクを生成します')
    .addIntegerOption((opt) =>
      opt
        .setName('amount_jpy')
        .setDescription('送金額（円）')
        .setRequired(true)
        .setMinValue(1),
    )
    .addStringOption((opt) =>
      opt.setName('passcode').setDescription('4桁パスコード (任意)').setRequired(false),
    )
    .addUserOption((opt) =>
      opt.setName('target_user').setDescription('通知対象ユーザー (任意)').setRequired(false),
    );

  const paypayRefundBuilder = new SlashCommandBuilder()
    .setName('paypay_refund')
    .setDescription('注文またはログIDを指定して二重返金防止付きで返金します')
    .addStringOption((opt) =>
      opt
        .setName('order_id')
        .setDescription('対象注文ID')
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt
        .setName('log_id')
        .setDescription('対象PayPayログID')
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('amount_jpy')
        .setDescription('返金額（円・未指定時は注文全額）')
        .setRequired(false)
        .setMinValue(1),
    )
    .addStringOption((opt) =>
      opt.setName('passcode').setDescription('4桁パスコード (任意)').setRequired(false),
    );

  const subManageBuilder = new SlashCommandBuilder()
    .setName('sub_manage')
    .setDescription('1か月定期契約の設定・停止・再開・解約を行います')
    .addStringOption((opt) =>
      opt
        .setName('action')
        .setDescription('契約操作')
        .setRequired(true)
        .addChoices(
          { name: 'assign', value: 'assign' },
          { name: 'suspend', value: 'suspend' },
          { name: 'resume', value: 'resume' },
          { name: 'cancel', value: 'cancel' },
        ),
    )
    .addUserOption((opt) =>
      opt.setName('user').setDescription('契約ユーザー (assign時)').setRequired(false),
    )
    .addStringOption((opt) =>
      opt
        .setName('sub_id')
        .setDescription('対象契約ID (suspend/resume/cancel時)')
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addStringOption((opt) =>
      opt
        .setName('group')
        .setDescription('対象グループID (assign時)')
        .setRequired(false)
        .setAutocomplete(true),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('monthly_price_jpy')
        .setDescription('月額料金（円・assign時）')
        .setRequired(false)
        .setMinValue(1),
    )
    .addIntegerOption((opt) =>
      opt
        .setName('days')
        .setDescription('初回有効日数（既定30日）')
        .setRequired(false)
        .setMinValue(1),
    );

  const subStatusBuilder = new SlashCommandBuilder()
    .setName('sub_status')
    .setDescription('自分の1か月定期契約状況を確認します')
    .addStringOption((opt) =>
      opt
        .setName('sub_id')
        .setDescription('確認対象契約ID')
        .setRequired(false)
        .setAutocomplete(true),
    );

  const subPayBuilder = new SlashCommandBuilder()
    .setName('sub_pay')
    .setDescription('定期契約のPayPay支払い入力Boxを開きます')
    .addStringOption((opt) =>
      opt
        .setName('sub_id')
        .setDescription('支払い対象契約ID')
        .setRequired(true)
        .setAutocomplete(true),
    );

  return [
    { name: 'help', minRole: 'common', description: helpBuilder.description, usesModal: false, builder: helpBuilder },
    { name: 'ping', minRole: 'bot_ob', description: pingBuilder.description, usesModal: false, builder: pingBuilder },
    { name: 'sys', minRole: 'admin', description: sysBuilder.description, usesModal: false, builder: sysBuilder },
    { name: 'logs', minRole: 'admin', description: logsBuilder.description, usesModal: false, builder: logsBuilder },
    { name: 'logs_delete', minRole: 'admin', description: logsDeleteBuilder.description, usesModal: false, builder: logsDeleteBuilder },
    { name: 'backup_db', minRole: 'admin', description: backupDbBuilder.description, usesModal: false, builder: backupDbBuilder },
    { name: 'db_reset', minRole: 'admin', description: dbResetBuilder.description, usesModal: true, builder: dbResetBuilder },
    { name: 'restart', minRole: 'admin', description: restartBuilder.description, usesModal: false, builder: restartBuilder },
    { name: 'set_admin', minRole: 'setup', description: setAdminBuilder.description, usesModal: false, builder: setAdminBuilder },
    { name: 'set_server', minRole: 'admin', description: setServerBuilder.description, usesModal: false, builder: setServerBuilder },
    { name: 'grant_permission', minRole: 'admin', description: grantPermissionBuilder.description, usesModal: false, builder: grantPermissionBuilder },
    { name: 'set_5sim_api_key', minRole: 'admin', description: set5simApiKeyBuilder.description, usesModal: false, builder: set5simApiKeyBuilder },
    { name: '5sim_status', minRole: 'admin', description: fivesimStatusBuilder.description, usesModal: false, builder: fivesimStatusBuilder },
    { name: 'create_line', minRole: 'admin', description: createLineBuilder.description, usesModal: false, builder: createLineBuilder },
    { name: 'login_line', minRole: 'bot_ob', description: loginLineBuilder.description, usesModal: false, builder: loginLineBuilder },
    { name: 'logout_line', minRole: 'bot_ob', description: logoutLineBuilder.description, usesModal: false, builder: logoutLineBuilder },
    { name: 'pause_line', minRole: 'bot_ob', description: pauseLineBuilder.description, usesModal: false, builder: pauseLineBuilder },
    { name: 'bot_list_line', minRole: 'bot_ob', description: botListLineBuilder.description, usesModal: false, builder: botListLineBuilder },
    { name: 'create_group_id', minRole: 'bot_ob', description: createGroupIdBuilder.description, usesModal: false, builder: createGroupIdBuilder },
    { name: 'change_group', minRole: 'bot_ob', description: changeGroupBuilder.description, usesModal: false, builder: changeGroupBuilder },
    { name: 'del_group_id', minRole: 'bot_ob', description: delGroupIdBuilder.description, usesModal: false, builder: delGroupIdBuilder },
    { name: 'shop_list', minRole: 'common', description: shopListBuilder.description, usesModal: false, builder: shopListBuilder },
    { name: 'paypay_buy', minRole: 'common', description: paypayBuyBuilder.description, usesModal: true, builder: paypayBuyBuilder },
    { name: 'my_orders', minRole: 'common', description: myOrdersBuilder.description, usesModal: false, builder: myOrdersBuilder },
    { name: 'paypay_login', minRole: 'admin', description: paypayLoginBuilder.description, usesModal: false, builder: paypayLoginBuilder },
    { name: 'paypay_status', minRole: 'admin', description: paypayStatusBuilder.description, usesModal: false, builder: paypayStatusBuilder },
    { name: 'shop_manage', minRole: 'admin', description: shopManageBuilder.description, usesModal: false, builder: shopManageBuilder },
    { name: 'paypay_send', minRole: 'admin', description: paypaySendBuilder.description, usesModal: false, builder: paypaySendBuilder },
    { name: 'paypay_refund', minRole: 'admin', description: paypayRefundBuilder.description, usesModal: false, builder: paypayRefundBuilder },
    { name: 'sub_manage', minRole: 'admin', description: subManageBuilder.description, usesModal: false, builder: subManageBuilder },
    { name: 'sub_status', minRole: 'common', description: subStatusBuilder.description, usesModal: false, builder: subStatusBuilder },
    { name: 'sub_pay', minRole: 'common', description: subPayBuilder.description, usesModal: true, builder: subPayBuilder },
  ];
}

export function buildAllCommandPayloads(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return buildCommandSpecs().map((spec) => spec.builder.toJSON());
}
