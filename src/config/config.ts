import fs from 'node:fs';
import dotenv from 'dotenv';
import { validateMasterKey } from '../crypto/index.js';
import type { SqliteDatabase } from '../db/database.js';
import { SettingsRepository } from '../db/repositories/settings.js';

export interface AppConfig {
  masterKey: Buffer;
  discordToken: string;
  discordClientId: string;
  initialAdminId: string | null;
  dbPath: string;
  backupDir: string;
  defaultLinePassword: string;
  lineRegisterProxyUrl: string | null;
  fivesimApiKey: string | null;
  paypaySessionJson: string | null;
  guildId: string | null;
  auditChannelId: string | null;
  shopChannelId: string | null;
  deliveryChannelId: string | null;
}

export interface LoadConfigOptions {
  db?: SqliteDatabase;
  env?: NodeJS.ProcessEnv;
  envPath?: string;
  loadDotenv?: boolean;
}

function nonEmpty(value: string | undefined | null): string | null {
  if (typeof value !== 'string') {
    return null;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function resolveEnvMap(options: LoadConfigOptions): NodeJS.ProcessEnv {
  if (options.env) {
    if (options.envPath && fs.existsSync(options.envPath)) {
      const parsed = dotenv.parse(fs.readFileSync(options.envPath, 'utf8'));
      return { ...parsed, ...options.env };
    }
    return options.env;
  }

  if (options.loadDotenv !== false) {
    dotenv.config({
      path: options.envPath,
      quiet: true,
    });
  }
  return process.env;
}

export function loadConfig(options: LoadConfigOptions = {}): AppConfig {
  const env = resolveEnvMap(options);
  const masterKey = validateMasterKey(env.MASTER_ENCRYPTION_KEY);

  const settings = options.db ? new SettingsRepository(options.db, masterKey) : null;

  const fivesimApiKey =
    nonEmpty(settings?.getEncrypted('fivesim_api_key_enc')) ?? nonEmpty(env.FIVESIM_API_KEY);
  const paypaySessionJson =
    nonEmpty(settings?.getEncrypted('paypay_session_enc')) ?? nonEmpty(env.PAYPAY_SESSION_JSON);
  const guildId = nonEmpty(settings?.get('guild_id')) ?? nonEmpty(env.GUILD_ID);
  const auditChannelId =
    nonEmpty(settings?.get('audit_channel_id')) ?? nonEmpty(env.AUDIT_CHANNEL_ID);
  const shopChannelId =
    nonEmpty(settings?.get('shop_channel_id')) ?? nonEmpty(env.SHOP_CHANNEL_ID);
  const deliveryChannelId =
    nonEmpty(settings?.get('delivery_channel_id')) ?? nonEmpty(env.DELIVERY_CHANNEL_ID);

  return {
    masterKey,
    discordToken: (env.DISCORD_TOKEN ?? '').trim(),
    discordClientId: (env.DISCORD_CLIENT_ID ?? '').trim(),
    initialAdminId: nonEmpty(env.INITIAL_ADMIN_ID),
    dbPath: nonEmpty(env.DB_PATH) ?? './data/bot.sqlite',
    backupDir: nonEmpty(env.BACKUP_DIR) ?? './data/backups',
    defaultLinePassword: nonEmpty(env.DEFAULT_LINE_PASSWORD) ?? 'Hexhex1758',
    lineRegisterProxyUrl: nonEmpty(env.LINE_REGISTER_PROXY_URL),
    fivesimApiKey,
    paypaySessionJson,
    guildId,
    auditChannelId,
    shopChannelId,
    deliveryChannelId,
  };
}
