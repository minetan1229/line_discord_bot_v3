import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { type Client, Events } from 'discord.js';
import {
  type AppConfig,
  type AppLogger,
  createAppLogger,
  loadConfig,
  type LoadConfigOptions,
} from './config/index.js';
import {
  AuditLogsRepository,
  backupDatabase,
  fullResetDatabase,
  GroupsRepository,
  openDatabase,
  OrdersRepository,
  PayPayLogsRepository,
  PermissionsRepository,
  ProductsRepository,
  resetDataOnly,
  SessionsRepository,
  SettingsRepository,
  type SqliteDatabase,
  SubscriptionsRepository,
} from './db/index.js';
import {
  BackgroundScheduler,
  DiscordBotAdapter,
  type DiscordBotDeps,
  type DiscordRepositories,
  SqlitePayPayStore,
} from './discord/index.js';
import {
  FivesimClient,
  type IFivesimClient,
  type ILineRegistrar,
  LineJsRegistrar,
  LineRegistrationService,
} from './fivesim/index.js';
import {
  type ILineClientFactory,
  LineJsClientFactory,
  SessionManager,
  TransferQrService,
} from './line/index.js';
import {
  type IPayPayClient,
  PayPayMobileClient,
  type PayPaySessionState,
  PayPayVendingService,
} from './paypay/index.js';

export const APP_NAME = 'line_discord_bot_v3';

export interface CreateAppOptions {
  env?: NodeJS.ProcessEnv;
  envPath?: string;
  loadDotenv?: boolean;
  discordClient?: Client;
  paypayClient?: IPayPayClient;
  lineClientFactory?: ILineClientFactory;
  lineRegistrar?: ILineRegistrar;
  fivesimClientFactory?: (apiKey: string) => IFivesimClient;
  onRestart?: () => Promise<void> | void;
  now?: () => number;
}

export interface AppRuntime {
  config: AppConfig;
  db: SqliteDatabase;
  repos: DiscordRepositories;
  paypayClient: IPayPayClient;
  paypayVending: PayPayVendingService;
  registrationService: LineRegistrationService;
  sessionManager: SessionManager;
  transferQrService: TransferQrService;
  discordBot: DiscordBotAdapter;
  discordBotDeps: DiscordBotDeps;
  scheduler: BackgroundScheduler;
}

export interface AppInstance {
  getRuntime: () => AppRuntime;
  start: (options?: { skipDiscordLogin?: boolean }) => Promise<void>;
  stop: () => Promise<void>;
}

function buildRepositories(
  db: SqliteDatabase,
  masterKey: Buffer,
  logger: AppLogger,
): DiscordRepositories {
  return {
    settingsRepo: new SettingsRepository(db, masterKey),
    permissionsRepo: new PermissionsRepository(db),
    groupsRepo: new GroupsRepository(db),
    sessionsRepo: new SessionsRepository(db),
    productsRepo: new ProductsRepository(db),
    ordersRepo: new OrdersRepository(db),
    paypayLogsRepo: new PayPayLogsRepository(db, {
      onRecord: (record) => {
        logger.info('paypay-log', `${record.action} (${record.status}) ${record.amount_jpy} JPY`, {
          logId: record.log_id,
          orderId: record.order_id,
          actorDiscordId: record.actor_discord_id,
          targetDiscordId: record.target_discord_id,
          detail: record.detail,
        });
      },
    }),
    subscriptionsRepo: new SubscriptionsRepository(db),
    auditLogsRepo: new AuditLogsRepository(db, {
      onRecord: (record) => {
        logger.info(`audit:${record.category}`, `${record.event}: ${record.summary}`, {
          auditId: record.audit_id,
          actorDiscordId: record.actor_discord_id,
          targetId: record.target_id,
          metaJson: record.meta_json,
        });
      },
    }),
  };
}

function tryRestorePayPaySession(
  paypayClient: IPayPayClient,
  sessionJson: string | null,
  auditLogsRepo: AuditLogsRepository,
): void {
  if (!sessionJson) {
    return;
  }
  try {
    const parsed = JSON.parse(sessionJson) as PayPaySessionState;
    paypayClient.importSession(parsed);
  } catch (err) {
    auditLogsRepo.record({
      category: 'startup',
      event: 'paypay_session_import_failed',
      summary: `Failed to import persisted PayPay session: ${err instanceof Error ? err.message : String(err)}`,
    });
  }
}

export function createApp(options: CreateAppOptions = {}): AppInstance {
  const baseLoadOpts: LoadConfigOptions = {
    env: options.env,
    envPath: options.envPath,
    loadDotenv: options.loadDotenv,
  };
  const initialConfig = loadConfig(baseLoadOpts);
  let db = openDatabase(initialConfig.dbPath);

  const now = options.now ?? (() => Date.now());
  const logger = createAppLogger({
    logDir: initialConfig.logDir,
    fileEnabled: initialConfig.logToFile,
    consoleEnabled: initialConfig.logToConsole,
    debugEnabled: initialConfig.lineDebug,
    now,
  });
  const onDebugLog = (scope: string, message: string, meta?: Record<string, unknown>) => {
    logger.debug(scope, message, meta);
  };
  const lineClientFactory =
    options.lineClientFactory ??
    new LineJsClientFactory({
      debug: initialConfig.lineDebug,
      onDebugLog,
    });
  const lineRegistrar =
    options.lineRegistrar ??
    new LineJsRegistrar({
      debug: initialConfig.lineDebug,
      onDebugLog,
    });
  const paypayClient = options.paypayClient ?? new PayPayMobileClient();
  const fivesimClientFactory =
    options.fivesimClientFactory ?? ((apiKey: string) => new FivesimClient({ apiKey }));

  let started = false;
  let stopped = false;

  const buildRuntime = (targetDb: SqliteDatabase): AppRuntime => {
    const cfg = loadConfig({ ...baseLoadOpts, db: targetDb });
    const repos = buildRepositories(targetDb, cfg.masterKey, logger);

    if (cfg.initialAdminId) {
      repos.permissionsRepo.seedInitialAdmin(cfg.initialAdminId, now());
    }

    tryRestorePayPaySession(paypayClient, cfg.paypaySessionJson, repos.auditLogsRepo);

    const paypayStore = new SqlitePayPayStore({
      ordersRepo: repos.ordersRepo,
      productsRepo: repos.productsRepo,
      permissionsRepo: repos.permissionsRepo,
      paypayLogsRepo: repos.paypayLogsRepo,
      subscriptionsRepo: repos.subscriptionsRepo,
      auditLogsRepo: repos.auditLogsRepo,
      runInTransaction: (fn) => targetDb.transaction(fn).immediate(),
    });

    const paypayVending = new PayPayVendingService({
      client: paypayClient,
      store: paypayStore,
      now,
    });

    const registrationService = new LineRegistrationService({
      db: targetDb,
      env: options.env,
      loadDotenv: options.loadDotenv,
      configResolver: () => {
        const live = loadConfig({ ...baseLoadOpts, db: targetDb });
        return {
          masterKey: live.masterKey,
          fivesimApiKey: live.fivesimApiKey,
          defaultLinePassword: live.defaultLinePassword,
          lineRegisterProxyUrl: live.lineRegisterProxyUrl,
        };
      },
      fivesimClientFactory,
      registrar: lineRegistrar,
      sessionsRepo: repos.sessionsRepo,
      auditLogsRepo: repos.auditLogsRepo,
      now,
    });

    const sessionManager = new SessionManager({
      db: targetDb,
      masterKey: cfg.masterKey,
      clientFactory: lineClientFactory,
      sessionsRepo: repos.sessionsRepo,
      groupsRepo: repos.groupsRepo,
      auditLogsRepo: repos.auditLogsRepo,
      debug: cfg.lineDebug,
      onDebugLog,
    });

    const transferQrService = new TransferQrService({
      db: targetDb,
      masterKey: cfg.masterKey,
      clientFactory: lineClientFactory,
      ordersRepo: repos.ordersRepo,
      sessionsRepo: repos.sessionsRepo,
      auditLogsRepo: repos.auditLogsRepo,
      debug: cfg.lineDebug,
      onDebugLog,
    });

    const makeBotDeps = (): DiscordBotDeps => ({
      client: options.discordClient,
      config: {
        guildId: cfg.guildId,
        auditChannelId: cfg.auditChannelId,
        shopChannelId: cfg.shopChannelId,
        deliveryChannelId: cfg.deliveryChannelId,
        discordClientId: cfg.discordClientId,
      },
      repos,
      paypayClient,
      paypayVending,
      registrationService,
      sessionManager,
      transferQrService,
      maintenance: {
        pingDb: () => {
          const t0 = performance.now();
          targetDb.prepare('SELECT 1').get();
          return performance.now() - t0;
        },
        backupDb: () => {
          const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
          const targetPath = path.join(cfg.backupDir, `backup-${stamp}.sqlite`);
          return backupDatabase(targetDb, targetPath);
        },
        resetDataOnly: () => {
          resetDataOnly(targetDb);
        },
        fullResetDb: async () => {
          runtime.scheduler.stop();
          await runtime.transferQrService.stopAll();
          const stamp = new Date(now()).toISOString().replace(/[:.]/g, '-');
          const backupPath = path.join(cfg.backupDir, `pre-reset-${stamp}.sqlite`);
          const resetResult = await fullResetDatabase({
            db: targetDb,
            dbPath: cfg.dbPath,
            backupPath,
            stopRunners: () => runtime.sessionManager.stopAll(),
          });
          db = resetResult.db;
          runtime = buildRuntime(db);
          if (started && !stopped) {
            runtime.scheduler.start();
          }
          return resetResult.backupPath;
        },
        restartProcess: async () => {
          await app.stop();
          if (options.onRestart) {
            await options.onRestart();
          }
        },
      },
      now,
    });

    const botDeps = makeBotDeps();
    const existingBot = runtime?.discordBot;
    const discordBot = existingBot ?? new DiscordBotAdapter({ deps: botDeps });
    if (existingBot) {
      existingBot.rebindDeps(botDeps);
    }

    const scheduler = new BackgroundScheduler({
      sessionsRepo: repos.sessionsRepo,
      subscriptionsRepo: repos.subscriptionsRepo,
      auditLogsRepo: repos.auditLogsRepo,
      sessionManager,
      auditMaxAgeDays: cfg.auditMaxAgeDays,
      now,
      onError: (taskName, err) => {
        repos.auditLogsRepo.record({
          category: 'load',
          event: 'scheduler_task_error',
          targetId: taskName,
          summary: `Background scheduler task ${taskName} failed: ${err instanceof Error ? err.message : String(err)}`,
        });
      },
    });

    return {
      config: cfg,
      db: targetDb,
      repos,
      paypayClient,
      paypayVending,
      registrationService,
      sessionManager,
      transferQrService,
      discordBot,
      discordBotDeps: botDeps,
      scheduler,
    };
  };

  let runtime!: AppRuntime;
  runtime = buildRuntime(db);

  const app: AppInstance = {
    getRuntime: () => runtime,

    start: async (startOpts = {}) => {
      if (started) {
        return;
      }
      started = true;
      stopped = false;

      runtime.repos.auditLogsRepo.record({
        category: 'startup',
        event: 'app_starting',
        summary: `Starting ${APP_NAME}`,
      });

      if (!startOpts.skipDiscordLogin) {
        if (!runtime.config.discordToken) {
          throw new Error('DISCORD_TOKEN is required to start Discord bot');
        }
        const client = runtime.discordBot.getClient();
        const readyPromise = client.isReady()
          ? Promise.resolve()
          : new Promise<void>((resolve) => {
              client.once(Events.ClientReady, () => resolve());
            });
        await runtime.discordBot.start(runtime.config.discordToken);
        await readyPromise;
        await runtime.discordBot.registerCommands(runtime.config.discordToken);
      }

      await runtime.sessionManager.startAllActive();
      await runtime.discordBot.getDeliveryController().recoverDeliveringOrders();
      runtime.scheduler.start();

      runtime.repos.auditLogsRepo.record({
        category: 'startup',
        event: 'app_started',
        summary: `${APP_NAME} started cleanly`,
      });
    },

    stop: async () => {
      if (stopped) {
        return;
      }
      stopped = true;
      started = false;

      runtime.scheduler.stop();
      await runtime.transferQrService.stopAll();
      await runtime.sessionManager.stopAll();
      await runtime.discordBot.stop().catch(() => undefined);

      if (db.open) {
        db.close();
      }
    },
  };

  return app;
}

export async function bootstrap(options: CreateAppOptions = {}): Promise<AppInstance> {
  const app = createApp({
    ...options,
    onRestart:
      options.onRestart ??
      (() => {
        process.exit(0);
      }),
  });

  const handleSignal = () => {
    void app.stop().finally(() => {
      process.exit(0);
    });
  };

  process.once('SIGINT', handleSignal);
  process.once('SIGTERM', handleSignal);

  await app.start();
  return app;
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (!entry) {
    return false;
  }
  return import.meta.url === pathToFileURL(path.resolve(entry)).href;
}

if (isDirectEntrypoint()) {
  void bootstrap().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
