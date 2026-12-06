import type { Client } from 'discord.js';
import type { AppConfig } from '../config/index.js';
import type {
  AuditLogsRepository,
  GroupsRepository,
  OrdersRepository,
  PayPayLogsRepository,
  PermissionRole,
  PermissionsRepository,
  ProductsRepository,
  SessionsRepository,
  SettingsRepository,
  SubscriptionsRepository,
} from '../db/index.js';
import type { LineRegistrationService } from '../fivesim/index.js';
import type { SessionManager, TransferQrService } from '../line/index.js';
import type { IPayPayClient, PayPayVendingService } from '../paypay/index.js';

export type CommandRole = PermissionRole | 'setup';

export interface DiscordRepositories {
  settingsRepo: SettingsRepository;
  permissionsRepo: PermissionsRepository;
  groupsRepo: GroupsRepository;
  sessionsRepo: SessionsRepository;
  productsRepo: ProductsRepository;
  ordersRepo: OrdersRepository;
  paypayLogsRepo: PayPayLogsRepository;
  subscriptionsRepo: SubscriptionsRepository;
  auditLogsRepo: AuditLogsRepository;
}

export interface DiscordMaintenanceHooks {
  pingDb: () => number;
  backupDb: () => string;
  resetDataOnly: () => void;
  fullResetDb: () => Promise<string>;
  restartProcess: () => Promise<void>;
}

export interface DiscordBotConfigView {
  guildId: string | null;
  auditChannelId: string | null;
  shopChannelId: string | null;
  deliveryChannelId: string | null;
  discordClientId: string;
}

export interface DiscordBotDeps {
  client?: Client;
  config: Pick<
    AppConfig,
    'guildId' | 'auditChannelId' | 'shopChannelId' | 'deliveryChannelId' | 'discordClientId'
  >;
  repos: DiscordRepositories;
  paypayClient: IPayPayClient;
  paypayVending: PayPayVendingService;
  registrationService: LineRegistrationService;
  sessionManager: SessionManager;
  transferQrService: TransferQrService;
  maintenance: DiscordMaintenanceHooks;
  generateQrBuffer?: (text: string) => Promise<Buffer>;
  now?: () => number;
}
