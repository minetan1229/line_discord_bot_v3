import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { AttachmentBuilder, type Client, type Interaction } from 'discord.js';
import { afterEach, describe, expect, it } from 'vitest';
import { decryptSecret } from '../../src/crypto/index.js';
import { openDatabase } from '../../src/db/index.js';
import {
  CONFIRM_LOGS_DELETE_PREFIX,
  DB_RESET_MODAL_PREFIX,
  PAYPAY_BUY_MODAL_PREFIX,
  RESUME_QR_BUTTON_PREFIX,
  SUB_PAY_MODAL_PREFIX,
} from '../../src/discord/index.js';
import type { IFivesimClient, ILineRegistrar } from '../../src/fivesim/index.js';
import { createApp, type AppInstance } from '../../src/index.js';
import {
  LineOpType,
  type EasyTransferQrResult,
  type ILineClient,
  type ILineClientFactory,
  type LineOperation,
  type SendMessageResult,
} from '../../src/line/index.js';
import type {
  IPayPayClient,
  PayPayBalanceInfo,
  PayPayCreateLinkResult,
  PayPayLinkInfo,
  PayPayLoginResult,
  PayPayReceiveResult,
  PayPaySessionState,
} from '../../src/paypay/index.js';

class E2ELineClient implements ILineClient {
  mid: string | null;
  displayName: string | null;
  authToken: string | null;
  sentMessages: Array<{ to: string; text: string }> = [];
  acceptedChats: string[] = [];
  disconnected = false;
  qrCalls = 0;

  private disconnectListeners = new Set<(reason: string) => void>();
  private authListeners = new Set<(token: string) => void | Promise<void>>();
  private opQueue: LineOperation[][] = [];
  private pollWakeup: (() => void) | null = null;

  constructor(opts: { mid?: string; displayName?: string; authToken?: string } = {}) {
    this.mid = opts.mid ?? 'u_line_default';
    this.displayName = opts.displayName ?? 'hex_e2e';
    this.authToken = opts.authToken ?? 'tok_e2e';
  }

  enqueueOps(ops: LineOperation[]): void {
    this.opQueue.push(ops);
    const wake = this.pollWakeup;
    this.pollWakeup = null;
    wake?.();
  }

  async fetchOps(): Promise<LineOperation[]> {
    const queued = this.opQueue.shift();
    if (queued) {
      return queued;
    }
    if (this.disconnected) {
      return [];
    }
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pollWakeup === wake) {
          this.pollWakeup = null;
        }
        resolve();
      }, 25);
      const wake = () => {
        clearTimeout(timer);
        resolve();
      };
      this.pollWakeup = wake;
    });
    return this.opQueue.shift() ?? [];
  }

  async sendMessage(to: string, text: string): Promise<SendMessageResult> {
    const id = `line-msg-${this.sentMessages.length + 1}`;
    this.sentMessages.push({ to, text });
    return { id };
  }

  async sendTextFile(to: string, filename: string, content: string): Promise<SendMessageResult> {
    const id = `line-file-${this.sentMessages.length + 1}`;
    this.sentMessages.push({ to, text: `[FILE:${filename}] ${content}` });
    return { id };
  }

  async acceptChatInvitation(chatMid: string): Promise<void> {
    this.acceptedChats.push(chatMid);
  }

  async requestEasyTransferQr(): Promise<EasyTransferQrResult> {
    this.qrCalls++;
    return {
      url: `line://nv/migration/qr?seq=${this.qrCalls}`,
      sessionId: `qr-sess-${this.qrCalls}`,
      expiresInMs: 15_000,
    };
  }

  async disconnect(): Promise<void> {
    this.disconnected = true;
    const wake = this.pollWakeup;
    this.pollWakeup = null;
    wake?.();
  }

  onAuthTokenUpdate(listener: (newToken: string) => void | Promise<void>): () => void {
    this.authListeners.add(listener);
    return () => this.authListeners.delete(listener);
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => this.disconnectListeners.delete(listener);
  }

  emitDisconnect(reason = 'session_ended'): void {
    for (const listener of this.disconnectListeners) {
      listener(reason);
    }
  }
}

class E2ELineClientFactory implements ILineClientFactory {
  clientsByToken = new Map<string, E2ELineClient>();

  setClient(token: string, client: E2ELineClient): void {
    this.clientsByToken.set(token, client);
  }

  async loginWithAuthToken(opts: { authToken: string }): Promise<ILineClient> {
    const existing = this.clientsByToken.get(opts.authToken);
    if (existing) {
      existing.disconnected = false;
      return existing;
    }
    const created = new E2ELineClient({
      mid: `u_${opts.authToken.slice(0, 8)}`,
      authToken: opts.authToken,
    });
    this.clientsByToken.set(opts.authToken, created);
    return created;
  }

  async loginWithQr(opts: { onQrUrl: (url: string) => Promise<void> | void }): Promise<ILineClient> {
    await opts.onQrUrl('line://au/q/e2e-login');
    return new E2ELineClient({ authToken: 'qr_login_tok' });
  }

  async loginWithEmail(): Promise<ILineClient> {
    return new E2ELineClient({ authToken: 'email_login_tok' });
  }
}

class E2EPayPayClient implements IPayPayClient {
  session: PayPaySessionState = {
    version: 1,
    accessToken: null,
    refreshToken: null,
    deviceUuid: 'e2e-dev-1',
    clientUuid: 'e2e-cli-1',
    registeredDevice: false,
    codeVerifier: null,
    cookies: [],
    updatedAt: 0,
  };
  links = new Map<string, { amount: number; status: string }>();
  createdLinks: Array<{ link: string; amountJpy: number }> = [];

  async login(): Promise<PayPayLoginResult> {
    this.session = {
      ...this.session,
      accessToken: 'pp_access_e2e',
      refreshToken: 'pp_refresh_e2e',
      registeredDevice: true,
      updatedAt: Date.now(),
    };
    return {
      status: 'logged_in',
      accessToken: this.session.accessToken,
      refreshToken: this.session.refreshToken,
      deviceUuid: this.session.deviceUuid,
      clientUuid: this.session.clientUuid,
    };
  }

  async loginAcceptUrl(): Promise<PayPayLoginResult> {
    return this.login();
  }

  async getBalance(): Promise<PayPayBalanceInfo> {
    return {
      money: 50_000,
      moneyLite: 5_000,
      allBalance: 55_000,
      usableBalance: 55_000,
      points: 200,
      bankBalance: 0,
      raw: {},
    };
  }

  async linkCheck(linkUrlOrId: string): Promise<PayPayLinkInfo> {
    const entry = this.links.get(linkUrlOrId) ?? { amount: 0, status: 'REJECTED' };
    return {
      linkId: linkUrlOrId,
      orderId: `pp-ord-${linkUrlOrId.slice(-6)}`,
      chatRoomId: 'pp-room-1',
      messageId: 'pp-msg-1',
      amount: entry.amount,
      status: entry.status,
      messageStatus: entry.status,
      moneyLite: 0,
      money: entry.amount,
      hasPasscode: false,
      senderName: 'Buyer',
      senderExternalUserId: 'ext-buyer',
      senderIcon: '',
      raw: {},
    };
  }

  async linkReceive(linkUrlOrId: string): Promise<PayPayReceiveResult> {
    const entry = this.links.get(linkUrlOrId);
    if (!entry || entry.status !== 'PENDING') {
      throw new Error('Link not pending');
    }
    entry.status = 'SUCCESS';
    return {
      linkId: linkUrlOrId,
      orderId: `pp-ord-${linkUrlOrId.slice(-6)}`,
      amount: entry.amount,
      raw: {},
    };
  }

  async createLink(amountJpy: number): Promise<PayPayCreateLinkResult> {
    const id = `e2eLink${this.createdLinks.length + 1}`;
    const link = `https://pay.paypay.ne.jp/${id}`;
    this.createdLinks.push({ link, amountJpy });
    return {
      link,
      linkId: id,
      chatRoomId: 'pp-send-room',
      orderId: `pp-send-${this.createdLinks.length}`,
      amountJpy,
      raw: {},
    };
  }

  exportSession(): PayPaySessionState {
    return { ...this.session };
  }

  importSession(session: PayPaySessionState): void {
    this.session = { ...session };
  }
}

interface RecordedMsg {
  id: string;
  content?: string;
  files?: unknown[];
  components?: unknown[];
  edits: Array<{ content?: string; files?: unknown[] }>;
}

class E2EThreadChannel {
  readonly id: string;
  readonly membersAdded: string[] = [];
  readonly sentMessages: RecordedMsg[] = [];
  archived = false;
  locked = false;

  constructor(id: string) {
    this.id = id;
  }

  isThread(): boolean {
    return true;
  }

  readonly members = {
    add: async (userId: string) => {
      this.membersAdded.push(userId);
    },
  };

  async send(opts: { content?: string; files?: unknown[]; components?: unknown[] }) {
    const record: RecordedMsg = {
      id: `tmsg-${this.sentMessages.length + 1}`,
      content: opts.content,
      files: opts.files,
      components: opts.components,
      edits: [],
    };
    this.sentMessages.push(record);
    return {
      id: record.id,
      edit: async (editOpts: { content?: string; files?: unknown[] }) => {
        record.edits.push(editOpts);
      },
    };
  }

  async setArchived(value: boolean): Promise<void> {
    this.archived = value;
  }

  async setLocked(value: boolean): Promise<void> {
    this.locked = value;
  }
}

class E2ETextChannel {
  readonly id: string;
  readonly sentMessages: Array<{ content?: string; files?: unknown[]; components?: unknown[] }> = [];
  readonly createdThreads: E2EThreadChannel[] = [];
  private readonly channelsById: Map<string, E2ETextChannel | E2EThreadChannel | E2EDmChannel>;

  constructor(
    id: string,
    channelsById: Map<string, E2ETextChannel | E2EThreadChannel | E2EDmChannel>,
  ) {
    this.id = id;
    this.channelsById = channelsById;
  }

  async send(opts: { content?: string; files?: unknown[]; components?: unknown[] }) {
    this.sentMessages.push(opts);
    return {
      id: `cmsg-${this.sentMessages.length}`,
      edit: async () => {},
    };
  }

  readonly threads = {
    create: async () => {
      const thread = new E2EThreadChannel(`thread-${this.createdThreads.length + 1}`);
      this.createdThreads.push(thread);
      this.channelsById.set(thread.id, thread);
      return thread;
    },
  };
}

class E2EDmChannel {
  readonly id: string;
  readonly sentMessages: RecordedMsg[] = [];

  constructor(id: string) {
    this.id = id;
  }

  async send(opts: { content?: string; files?: unknown[]; components?: unknown[] }) {
    const record: RecordedMsg = {
      id: `dm-${this.sentMessages.length + 1}`,
      content: opts.content,
      files: opts.files,
      components: opts.components,
      edits: [],
    };
    this.sentMessages.push(record);
    return {
      id: record.id,
      edit: async (editOpts: { content?: string; files?: unknown[] }) => {
        record.edits.push(editOpts);
      },
    };
  }
}

function createE2EDiscordClient() {
  const channelsById = new Map<string, E2ETextChannel | E2EThreadChannel | E2EDmChannel>();
  const dmByUserId = new Map<string, E2EDmChannel>();
  const memberRoles = new Map<string, Set<string>>();

  const ensureRoles = (userId: string) => {
    let set = memberRoles.get(userId);
    if (!set) {
      set = new Set<string>();
      memberRoles.set(userId, set);
    }
    return set;
  };

  const mock = {
    ws: { ping: 25 },
    token: 'e2e-discord-token',
    isReady: () => true,
    on: () => mock,
    once: () => mock,
    login: async () => 'e2e-discord-token',
    destroy: async () => {},
    application: {
      commands: {
        set: async () => {},
      },
    },
    channels: {
      fetch: async (id: string) => channelsById.get(id) ?? null,
    },
    guilds: {
      fetch: async () => ({
        members: {
          fetch: async (userId: string) => ({
            roles: {
              add: async (roleId: string) => {
                ensureRoles(userId).add(roleId);
              },
              remove: async (roleId: string) => {
                ensureRoles(userId).delete(roleId);
              },
            },
          }),
        },
      }),
    },
    users: {
      fetch: async (userId: string) => ({
        id: userId,
        createDM: async () => {
          let dm = dmByUserId.get(userId);
          if (!dm) {
            dm = new E2EDmChannel(`dm-${userId}`);
            dmByUserId.set(userId, dm);
            channelsById.set(dm.id, dm);
          }
          return dm;
        },
      }),
    },
  };

  return {
    client: mock as unknown as Client,
    channelsById,
    dmByUserId,
    memberRoles,
  };
}

function makeChatCommand(params: {
  commandName: string;
  userId: string;
  guildId?: string;
  options?: Record<string, unknown>;
}) {
  const editReplies: unknown[] = [];
  const replies: unknown[] = [];
  const modals: Array<{ toJSON(): { custom_id: string } }> = [];
  const opts = params.options ?? {};

  const obj = {
    commandName: params.commandName,
    user: {
      id: params.userId,
      createDM: async () => ({
        id: `dm-${params.userId}`,
        send: async () => ({ id: 'dm-1' }),
      }),
    },
    guildId: params.guildId ?? 'guild-e2e',
    deferred: false,
    replied: false,
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isButton: () => false,
    isModalSubmit: () => false,
    options: {
      getString: (name: string) => (typeof opts[name] === 'string' ? (opts[name] as string) : null),
      getInteger: (name: string) => (typeof opts[name] === 'number' ? (opts[name] as number) : null),
      getChannel: (name: string) => opts[name] ?? null,
      getUser: (name: string) => opts[name] ?? null,
      getRole: (name: string) => opts[name] ?? null,
    },
    deferReply: async () => {
      obj.deferred = true;
    },
    reply: async (arg: unknown) => {
      obj.replied = true;
      replies.push(arg);
    },
    editReply: async (arg: unknown) => {
      editReplies.push(arg);
    },
    followUp: async () => {},
    showModal: async (modal: { toJSON(): { custom_id: string } }) => {
      obj.replied = true;
      modals.push(modal);
    },
  };

  return {
    interaction: obj as unknown as Interaction,
    editReplies,
    replies,
    modals,
  };
}

function makeModalSubmit(params: {
  customId: string;
  userId: string;
  fields: Record<string, string>;
}) {
  const editReplies: unknown[] = [];
  const obj = {
    customId: params.customId,
    user: { id: params.userId },
    deferred: false,
    replied: false,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => false,
    isModalSubmit: () => true,
    fields: {
      getTextInputValue: (id: string) => params.fields[id] ?? '',
    },
    deferReply: async () => {
      obj.deferred = true;
    },
    editReply: async (arg: unknown) => {
      editReplies.push(arg);
    },
  };
  return { interaction: obj as unknown as Interaction, editReplies };
}

function makeButtonClick(params: {
  customId: string;
  userId: string;
  channel?: unknown;
}) {
  const updates: unknown[] = [];
  const editReplies: unknown[] = [];
  const replies: unknown[] = [];
  const obj = {
    customId: params.customId,
    user: { id: params.userId },
    channel: params.channel ?? null,
    deferred: false,
    replied: false,
    isAutocomplete: () => false,
    isChatInputCommand: () => false,
    isButton: () => true,
    isModalSubmit: () => false,
    update: async (arg: unknown) => {
      updates.push(arg);
    },
    reply: async (arg: unknown) => {
      obj.replied = true;
      replies.push(arg);
    },
    deferReply: async () => {
      obj.deferred = true;
    },
    editReply: async (arg: unknown) => {
      editReplies.push(arg);
    },
  };
  return { interaction: obj as unknown as Interaction, updates, editReplies, replies };
}

describe('End-to-End Integration Lifecycle', () => {
  const tempDirs: string[] = [];
  const apps: AppInstance[] = [];

  afterEach(async () => {
    while (apps.length > 0) {
      const app = apps.pop();
      if (app) {
        await app.stop().catch(() => undefined);
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  it('exercises full lifecycle across 5sim HK, PayPay checkout/recovery, LINE runner, subscription billing, refund, logs, backup, and db_reset', async () => {
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'line-bot-e2e-'));
    tempDirs.push(tempDir);
    const dbPath = path.join(tempDir, 'bot.sqlite');
    const backupDir = path.join(tempDir, 'backups');
    const masterKeyHex = randomBytes(32).toString('hex');
    const nowMs = { value: 1_700_000_000_000 };

    const adminId = 'admin-e2e-1';
    const buyerId = 'buyer-e2e-1';
    const fivesimSeenCountries: string[] = [];
    let fivesimOrderSeq = 5000;
    let regSeq = 0;

    const discordMock = createE2EDiscordClient();
    const auditChannel = new E2ETextChannel('audit-ch-1', discordMock.channelsById);
    const shopChannel = new E2ETextChannel('shop-ch-1', discordMock.channelsById);
    const deliveryChannel = new E2ETextChannel('delivery-ch-1', discordMock.channelsById);
    discordMock.channelsById.set(auditChannel.id, auditChannel);
    discordMock.channelsById.set(shopChannel.id, shopChannel);
    discordMock.channelsById.set(deliveryChannel.id, deliveryChannel);

    const paypayClient = new E2EPayPayClient();
    const lineClientFactory = new E2ELineClientFactory();

    const createFivesimClient = (apiKey: string): IFivesimClient => {
      if (apiKey !== '5sim-secret-key') {
        throw new Error(`Unexpected 5sim API key: ${apiKey}`);
      }
      return {
        getBalance: async () => ({
          id: 77,
          email: 'ops@example.com',
          balance: 120,
          frozenBalance: 0,
          rating: 5,
          raw: {},
        }),
        getHongKongStatus: async (operator, product) => {
          fivesimSeenCountries.push('hongkong');
          return {
            country: 'hongkong',
            operator,
            product,
            totalCount: 42,
            minCost: 12,
            maxCost: 18,
            operators: [{ operator: 'three', cost: 12, count: 42, rate: 98 }],
            raw: {},
          };
        },
        buyActivationNumber: async (operator, product) => {
          fivesimSeenCountries.push('hongkong');
          fivesimOrderSeq++;
          return {
            id: fivesimOrderSeq,
            phone: `+8529111${fivesimOrderSeq}`,
            operator,
            product,
            price: 12,
            status: 'RECEIVED',
            expires: '',
            sms: [{ id: 1, createdAt: '', date: '', sender: 'LINE', text: 'Code 654321', code: '654321' }],
            createdAt: '',
            country: 'hongkong',
            raw: {},
          };
        },
        checkOrder: async (orderId) => ({
          id: orderId,
          phone: `+8529111${orderId}`,
          operator: 'three',
          product: 'line',
          price: 12,
          status: 'RECEIVED',
          expires: '',
          sms: [{ id: 1, createdAt: '', date: '', sender: 'LINE', text: 'Code 654321', code: '654321' }],
          createdAt: '',
          country: 'hongkong',
          raw: {},
        }),
        finishOrder: async (orderId) => ({
          id: orderId,
          phone: `+8529111${orderId}`,
          operator: 'three',
          product: 'line',
          price: 12,
          status: 'FINISHED',
          expires: '',
          sms: [],
          createdAt: '',
          country: 'hongkong',
          raw: {},
        }),
        cancelOrder: async (orderId) => ({
          id: orderId,
          phone: '',
          operator: 'three',
          product: 'line',
          price: 12,
          status: 'CANCELED',
          expires: '',
          sms: [],
          createdAt: '',
          country: 'hongkong',
          raw: {},
        }),
        banOrder: async (orderId) => ({
          id: orderId,
          phone: '',
          operator: 'three',
          product: 'line',
          price: 12,
          status: 'BANNED',
          expires: '',
          sms: [],
          createdAt: '',
          country: 'hongkong',
          raw: {},
        }),
      };
    };

    const fakeRegistrar: ILineRegistrar = {
      startRegistration: async (input) => ({
        authSessionId: `reg-sess-${regSeq + 1}`,
        udid: `udid-${regSeq + 1}`,
        deviceModel: 'SM-N950F',
        device: 'ANDROID',
        countryCode: input.countryCode ?? '852',
        regionCode: 'HK',
        phoneNumber: input.phoneNumber,
        formattedPhoneNumber: input.phoneNumber,
        displayName: input.displayName ?? 'hex_reg',
        password: input.password,
        proxyUrl: null,
        availableMethods: [1],
        aesKeyHex: '11'.repeat(16),
        encryptedLegy: true,
        xLineApplication: 'ANDROID',
        userAgent: 'Line',
      }),
      submitSmsCode: async (sess) => {
        regSeq++;
        return {
          mid: `u_reg_hk_${regSeq}`,
          authToken: `tok_hk_stock_${regSeq}`,
          authKey: `key_hk_${regSeq}`,
          primaryToken: `tok_hk_stock_${regSeq}`,
          accessTokenV3: `tok_hk_stock_${regSeq}`,
          refreshToken: null,
          durationUntilRefreshInSec: null,
          loginSessionId: null,
          displayName: sess.displayName,
          device: 'ANDROID',
        };
      },
    };

    const buildTestApp = () => {
      const app = createApp({
        loadDotenv: false,
        env: {
          MASTER_ENCRYPTION_KEY: masterKeyHex,
          DB_PATH: dbPath,
          BACKUP_DIR: backupDir,
          INITIAL_ADMIN_ID: adminId,
          DEFAULT_LINE_PASSWORD: 'E2eLinePassword!',
          DISCORD_TOKEN: '',
          DISCORD_CLIENT_ID: 'bot-client-e2e',
        },
        discordClient: discordMock.client,
        paypayClient,
        lineClientFactory,
        lineRegistrar: fakeRegistrar,
        fivesimClientFactory: createFivesimClient,
        now: () => nowMs.value,
      });
      apps.push(app);
      return app;
    };

    const app = buildTestApp();
    await app.start({ skipDiscordLogin: true });
    let rt = app.getRuntime();

    const journalMode = rt.db.pragma('journal_mode', { simple: true });
    expect(String(journalMode).toLowerCase()).toBe('wal');
    expect(rt.repos.permissionsRepo.isAdmin(adminId)).toBe(true);

    const setServerCmd = makeChatCommand({
      commandName: 'set_server',
      userId: adminId,
      guildId: 'guild-e2e',
      options: {
        audit_channel: { id: auditChannel.id },
        shop_channel: { id: shopChannel.id },
        delivery_channel: { id: deliveryChannel.id },
      },
    });
    await rt.discordBot.handleInteraction(setServerCmd.interaction);
    expect(rt.repos.settingsRepo.get('delivery_channel_id')).toBe(deliveryChannel.id);

    const set5simCmd = makeChatCommand({
      commandName: 'set_5sim_api_key',
      userId: adminId,
      options: { api_key: '5sim-secret-key' },
    });
    await rt.discordBot.handleInteraction(set5simCmd.interaction);
    const raw5simEnc = rt.repos.settingsRepo.get('fivesim_api_key_enc');
    expect(raw5simEnc?.split(':')).toHaveLength(3);
    expect(decryptSecret(raw5simEnc!, rt.config.masterKey)).toBe('5sim-secret-key');

    const status5simCmd = makeChatCommand({
      commandName: '5sim_status',
      userId: adminId,
    });
    await rt.discordBot.handleInteraction(status5simCmd.interaction);
    expect(String(status5simCmd.editReplies[0])).toContain('hongkong');

    const createLineCmd = makeChatCommand({
      commandName: 'create_line',
      userId: adminId,
      options: { purpose: 'stock', type: 'bot', operator: 'three' },
    });
    await rt.discordBot.handleInteraction(createLineCmd.interaction);
    expect(fivesimSeenCountries.every((c) => c === 'hongkong')).toBe(true);
    expect(rt.repos.sessionsRepo.countAvailableStock()).toBe(1);

    const stockSessions = rt.repos.sessionsRepo.listSessions({
      isAdmin: true,
      purpose: 'stock',
      status: 'stock',
    });
    expect(stockSessions).toHaveLength(1);
    const stockSession = stockSessions[0];
    expect(stockSession.device).toBe('ANDROID');
    expect(stockSession.group_id).toBeNull();
    expect(stockSession.owner_discord_id).toBeNull();
    expect(stockSession.display_name).toMatch(/^hex_[0-9a-f]+$/);
    expect(decryptSecret(stockSession.auth_token_enc!, rt.config.masterKey)).toBe('tok_hk_stock_1');
    expect(decryptSecret(stockSession.password_enc!, rt.config.masterKey)).toBe('E2eLinePassword!');

    const stockLineClient = new E2ELineClient({
      mid: stockSession.mid!,
      displayName: stockSession.display_name,
      authToken: 'tok_hk_stock_1',
    });
    lineClientFactory.setClient('tok_hk_stock_1', stockLineClient);

    const ppLoginCmd = makeChatCommand({
      commandName: 'paypay_login',
      userId: adminId,
      options: { phone: '09012345678', password: 'secret' },
    });
    await rt.discordBot.handleInteraction(ppLoginCmd.interaction);
    expect(rt.repos.settingsRepo.getEncrypted('paypay_session_enc')).toContain('pp_access_e2e');

    const addLineProdCmd = makeChatCommand({
      commandName: 'shop_manage',
      userId: adminId,
      options: {
        action: 'add',
        name: 'HK LINE Account',
        kind: 'line_account',
        price_jpy: 1500,
      },
    });
    await rt.discordBot.handleInteraction(addLineProdCmd.interaction);

    nowMs.value += 2000;
    const addPermProdCmd = makeChatCommand({
      commandName: 'shop_manage',
      userId: adminId,
      options: {
        action: 'add',
        name: 'Bot OB Plan',
        kind: 'bot_permission',
        price_jpy: 2000,
        grant_max_groups: 2,
        grant_days: 30,
        discord_role: { id: 'role-bot-ob' },
      },
    });
    await rt.discordBot.handleInteraction(addPermProdCmd.interaction);

    const products = rt.repos.productsRepo.listActiveProducts();
    const lineProduct = products.find((p) => p.kind === 'line_account')!;
    const permProduct = products.find((p) => p.kind === 'bot_permission')!;

    const shopListCmd = makeChatCommand({
      commandName: 'shop_list',
      userId: buyerId,
    });
    await rt.discordBot.handleInteraction(shopListCmd.interaction);
    expect((shopListCmd.editReplies[0] as { content: string }).content).toContain('在庫: 1件');

    const openBuyCmd = makeChatCommand({
      commandName: 'paypay_buy',
      userId: buyerId,
      options: { product: lineProduct.product_id },
    });
    await rt.discordBot.handleInteraction(openBuyCmd.interaction);
    expect(openBuyCmd.modals).toHaveLength(1);
    expect(rt.repos.sessionsRepo.countAvailableStock()).toBe(1);

    const lineBuyLink = 'https://pay.paypay.ne.jp/buyLineE2E1';
    paypayClient.links.set(lineBuyLink, { amount: 1500, status: 'PENDING' });
    const submitLineBuy = makeModalSubmit({
      customId: `${PAYPAY_BUY_MODAL_PREFIX}${encodeURIComponent(lineProduct.product_id)}`,
      userId: buyerId,
      fields: { link_url: lineBuyLink, passcode: '' },
    });
    await rt.discordBot.handleInteraction(submitLineBuy.interaction);
    expect(String(submitLineBuy.editReplies[0])).toContain('個別スレッド');

    await new Promise((resolve) => setTimeout(resolve, 40));
    expect(deliveryChannel.createdThreads).toHaveLength(1);
    const deliveryThread = deliveryChannel.createdThreads[0];
    expect(deliveryThread.membersAdded).toEqual([buyerId]);
    expect(deliveryThread.sentMessages.length).toBeGreaterThanOrEqual(2);
    expect(deliveryThread.sentMessages[1].files?.[0]).toBeInstanceOf(AttachmentBuilder);

    const deliveringOrders = rt.repos.ordersRepo.listDeliveringOrders();
    expect(deliveringOrders).toHaveLength(1);
    const lineOrderId = deliveringOrders[0].order_id;
    expect(rt.repos.sessionsRepo.getSession(stockSession.uuid)?.status).toBe('reserved');

    await app.stop();

    const appAfterRestart = buildTestApp();
    await appAfterRestart.start({ skipDiscordLogin: true });
    rt = appAfterRestart.getRuntime();

    const resumeMsgs = deliveryThread.sentMessages.filter((m) =>
      String(m.content ?? '').includes('引き継ぎQRを再開'),
    );
    expect(resumeMsgs).toHaveLength(1);
    const resumeRow = resumeMsgs[0].components?.[0] as {
      components: Array<{ data: { custom_id: string; label: string } }>;
    };
    expect(resumeRow.components[0].data.custom_id).toBe(`${RESUME_QR_BUTTON_PREFIX}${lineOrderId}`);
    expect(resumeRow.components[0].data.label).toBe('引き継ぎQR再開');

    const resumeClick = makeButtonClick({
      customId: `${RESUME_QR_BUTTON_PREFIX}${lineOrderId}`,
      userId: buyerId,
      channel: deliveryThread,
    });
    await rt.discordBot.handleInteraction(resumeClick.interaction);
    expect(String(resumeClick.editReplies[0])).toContain('再開しました');

    await new Promise((resolve) => setTimeout(resolve, 40));
    stockLineClient.emitDisconnect('session_ended');
    await new Promise((resolve) => setTimeout(resolve, 50));

    expect(rt.repos.ordersRepo.getOrder(lineOrderId)?.status).toBe('completed');
    expect(rt.repos.sessionsRepo.getSession(stockSession.uuid)?.status).toBe('sold');
    expect(deliveryThread.archived).toBe(true);
    expect(deliveryThread.locked).toBe(true);

    nowMs.value += 2000;
    const permBuyLink = 'https://pay.paypay.ne.jp/buyPermE2E1';
    paypayClient.links.set(permBuyLink, { amount: 2000, status: 'PENDING' });
    const submitPermBuy = makeModalSubmit({
      customId: `${PAYPAY_BUY_MODAL_PREFIX}${encodeURIComponent(permProduct.product_id)}`,
      userId: buyerId,
      fields: { link_url: permBuyLink, passcode: '' },
    });
    await rt.discordBot.handleInteraction(submitPermBuy.interaction);
    expect(String(submitPermBuy.editReplies[0])).toContain('bot_ob');

    const buyerPerm = rt.repos.permissionsRepo.getPermission(buyerId);
    expect(buyerPerm?.role).toBe('bot_ob');
    expect(buyerPerm?.max_groups).toBe(2);
    expect(discordMock.memberRoles.get(buyerId)?.has('role-bot-ob')).toBe(true);

    const permOrders = rt.repos.ordersRepo
      .listOrdersByBuyer(buyerId)
      .filter((o) => o.product_id === permProduct.product_id);
    expect(permOrders).toHaveLength(1);
    const permOrderId = permOrders[0].order_id;

    const createGroup1 = makeChatCommand({
      commandName: 'create_group_id',
      userId: buyerId,
      options: { name: 'AlphaGroup', bot_type: 'bot', ob_mid: 'u_ob_1' },
    });
    await rt.discordBot.handleInteraction(createGroup1.interaction);

    nowMs.value += 2000;
    const createGroup2 = makeChatCommand({
      commandName: 'create_group_id',
      userId: buyerId,
      options: { name: 'BetaGroup', bot_type: 'bot', ob_mid: 'u_ob_1' },
    });
    await rt.discordBot.handleInteraction(createGroup2.interaction);

    const buyerGroups = rt.repos.groupsRepo.listGroups({ isAdmin: false, ownerDiscordId: buyerId });
    expect(buyerGroups).toHaveLength(2);
    const group1 = buyerGroups[0];
    const group2 = buyerGroups[1];

    const botClient1 = new E2ELineClient({ mid: 'u_bot_1', displayName: 'Bot1', authToken: 'tok_bot_1' });
    const botClient2 = new E2ELineClient({ mid: 'u_bot_2', displayName: 'Bot2', authToken: 'tok_bot_2' });
    lineClientFactory.setClient('tok_bot_1', botClient1);
    lineClientFactory.setClient('tok_bot_2', botClient2);

    const loginBot1 = makeChatCommand({
      commandName: 'login_line',
      userId: buyerId,
      options: { type: 'bot', method: 'token', group: group1.group_id, token: 'tok_bot_1' },
    });
    await rt.discordBot.handleInteraction(loginBot1.interaction);

    nowMs.value += 2000;
    const loginBot2 = makeChatCommand({
      commandName: 'login_line',
      userId: buyerId,
      options: { type: 'bot', method: 'token', group: group1.group_id, token: 'tok_bot_2' },
    });
    await rt.discordBot.handleInteraction(loginBot2.interaction);

    const group1Sessions = rt.repos.sessionsRepo.listSessions({
      isAdmin: true,
      groupId: group1.group_id,
    });
    expect(group1Sessions).toHaveLength(2);
    const session1 = group1Sessions[0];
    const session2 = group1Sessions[1];
    expect(rt.sessionManager.getRunningCount()).toBe(2);

    const runner1 = rt.sessionManager.getRunner(session1.uuid)!;
    const runner2 = rt.sessionManager.getRunner(session2.uuid)!;

    const ignoredNormal = await runner1.handleOperation({
      revision: 1,
      type: LineOpType.RECEIVE_MESSAGE,
      message: { id: 'm-norm', from: 'u_anyone', to: 'c_room_1', toType: 2, text: 'hello' },
    });
    expect(ignoredNormal).toBe(false);

    const inviteHandled = await runner1.handleOperation({
      revision: 2,
      type: LineOpType.NOTIFIED_INVITE_INTO_CHAT,
      param1: 'c_room_1',
    });
    expect(inviteHandled).toBe(true);
    expect(botClient1.acceptedChats).toEqual(['c_room_1']);
    expect(rt.repos.groupsRepo.getGroup(group1.group_id)?.line_gid).toBe('c_room_1');

    const hiRunner1 = await runner1.handleOperation({
      revision: 3,
      type: LineOpType.RECEIVE_MESSAGE,
      message: { id: 'm-hi', from: 'u_anyone', to: 'c_room_1', toType: 2, text: '/hi' },
    });
    const hiRunner2 = await runner2.handleOperation({
      revision: 3,
      type: LineOpType.RECEIVE_MESSAGE,
      message: { id: 'm-hi', from: 'u_anyone', to: 'c_room_1', toType: 2, text: '/hi' },
    });
    expect(hiRunner1).toBe(true);
    expect(hiRunner2).toBe(false);
    expect(botClient1.sentMessages[0].text).toMatch(/^pong \(bot:[^\n]+\)\nid:\[[A-Za-z0-9]{6}\]$/);

    const nonObBotNum = await runner1.handleOperation({
      revision: 4,
      type: LineOpType.RECEIVE_MESSAGE,
      message: { id: 'm-bn-no', from: 'u_stranger', to: 'c_room_1', toType: 2, text: '/bot_number' },
    });
    expect(nonObBotNum).toBe(false);

    const obBotNum = await runner1.handleOperation({
      revision: 5,
      type: LineOpType.RECEIVE_MESSAGE,
      message: { id: 'm-bn-ok', from: 'u_ob_1', to: 'c_room_1', toType: 2, text: '/bot_number' },
    });
    expect(obBotNum).toBe(true);
    expect(botClient1.sentMessages[1].text).toContain('Responder #1/2');

    const botClient3 = new E2ELineClient({ mid: 'u_bot_3', displayName: 'Bot3', authToken: 'tok_bot_3' });
    lineClientFactory.setClient('tok_bot_3', botClient3);
    const session3 = await rt.sessionManager.loginWithToken({
      type: 'bot',
      purpose: 'managed',
      ownerDiscordId: buyerId,
      groupId: group2.group_id,
      authToken: 'tok_bot_3',
    });
    const runner3 = rt.sessionManager.getRunner(session3.uuid)!;

    const dupBind = await runner3.handleOperation({
      revision: 1,
      type: LineOpType.RECEIVE_MESSAGE,
      message: {
        id: 'm-bind-dup',
        from: 'u_ob_1',
        to: 'c_room_1',
        toType: 2,
        text: `/bind ${group2.group_id}`,
      },
    });
    expect(dupBind).toBe(true);
    expect(botClient3.sentMessages[0].text).toContain('Bind failed');
    expect(rt.repos.groupsRepo.getGroup(group2.group_id)?.line_gid).toBeNull();

    const okBind = await runner3.handleOperation({
      revision: 2,
      type: LineOpType.RECEIVE_MESSAGE,
      message: {
        id: 'm-bind-ok',
        from: 'u_ob_1',
        to: 'c_room_2',
        toType: 2,
        text: `/bind ${group2.group_id}`,
      },
    });
    expect(okBind).toBe(true);
    expect(rt.repos.groupsRepo.getGroup(group2.group_id)?.line_gid).toBe('c_room_2');

    await rt.sessionManager.stopSession(session3.uuid);
    rt.repos.sessionsRepo.deleteSession(session3.uuid);

    const pauseManualCmd = makeChatCommand({
      commandName: 'pause_line',
      userId: buyerId,
      options: { state: 'pause', uuid: session2.uuid },
    });
    await rt.discordBot.handleInteraction(pauseManualCmd.interaction);
    expect(rt.repos.sessionsRepo.getSession(session2.uuid)?.status).toBe('sleep');
    expect(rt.repos.sessionsRepo.getSession(session2.uuid)?.paused_reason).toBe('manual');

    const assignSubCmd = makeChatCommand({
      commandName: 'sub_manage',
      userId: adminId,
      options: {
        action: 'assign',
        user: { id: buyerId },
        group: group1.group_id,
        monthly_price_jpy: 1000,
        days: 30,
      },
    });
    await rt.discordBot.handleInteraction(assignSubCmd.interaction);
    const sub = rt.repos.subscriptionsRepo.listByUser(buyerId)[0];
    expect(sub.status).toBe('active');

    nowMs.value += 31 * 24 * 60 * 60 * 1000;
    const overdueRes = await rt.scheduler.checkOverdueSubscriptions();
    expect(overdueRes.suspendedSubIds).toContain(sub.sub_id);
    expect(rt.repos.subscriptionsRepo.getSubscription(sub.sub_id)?.status).toBe('suspended');
    expect(rt.repos.sessionsRepo.getSession(session1.uuid)?.status).toBe('sleep');
    expect(rt.repos.sessionsRepo.getSession(session1.uuid)?.paused_reason).toBe('billing');
    expect(rt.repos.sessionsRepo.getSession(session2.uuid)?.paused_reason).toBe('manual');
    expect(rt.sessionManager.getRunningCount()).toBe(0);

    const subPayLink = 'https://pay.paypay.ne.jp/subPayE2E1';
    paypayClient.links.set(subPayLink, { amount: 1000, status: 'PENDING' });
    const openSubPayCmd = makeChatCommand({
      commandName: 'sub_pay',
      userId: buyerId,
      options: { sub_id: sub.sub_id },
    });
    await rt.discordBot.handleInteraction(openSubPayCmd.interaction);
    expect(openSubPayCmd.modals).toHaveLength(1);

    const submitSubPay = makeModalSubmit({
      customId: `${SUB_PAY_MODAL_PREFIX}${encodeURIComponent(sub.sub_id)}`,
      userId: buyerId,
      fields: { link_url: subPayLink, passcode: '' },
    });
    await rt.discordBot.handleInteraction(submitSubPay.interaction);
    expect(String(submitSubPay.editReplies[0])).toContain('active');
    expect(rt.repos.subscriptionsRepo.getSubscription(sub.sub_id)?.status).toBe('active');
    expect(rt.repos.sessionsRepo.getSession(session1.uuid)?.status).toBe('active');
    expect(rt.repos.sessionsRepo.getSession(session1.uuid)?.paused_reason).toBeNull();
    expect(rt.repos.sessionsRepo.getSession(session2.uuid)?.status).toBe('sleep');
    expect(rt.repos.sessionsRepo.getSession(session2.uuid)?.paused_reason).toBe('manual');
    expect(rt.sessionManager.getRunningCount()).toBe(1);

    const refundCmd1 = makeChatCommand({
      commandName: 'paypay_refund',
      userId: adminId,
      options: { order_id: permOrderId },
    });
    await rt.discordBot.handleInteraction(refundCmd1.interaction);
    expect(String(refundCmd1.editReplies[0])).toContain('返金が完了しました');
    expect(rt.repos.ordersRepo.getOrder(permOrderId)?.status).toBe('refunded');
    expect(rt.repos.permissionsRepo.getPermission(buyerId)).toBeNull();
    expect(discordMock.memberRoles.get(buyerId)?.has('role-bot-ob')).toBe(false);
    expect(discordMock.dmByUserId.get(buyerId)?.sentMessages.some((m) => String(m.content).includes('返金リンク'))).toBe(true);

    nowMs.value += 2000;
    const linksBeforeDoubleRefund = paypayClient.createdLinks.length;
    const refundCmd2 = makeChatCommand({
      commandName: 'paypay_refund',
      userId: adminId,
      options: { order_id: permOrderId },
    });
    await rt.discordBot.handleInteraction(refundCmd2.interaction);
    expect(String(refundCmd2.editReplies[0])).toContain('already_refunded');
    expect(paypayClient.createdLinks.length).toBe(linksBeforeDoubleRefund);

    const logsCmd = makeChatCommand({
      commandName: 'logs',
      userId: adminId,
      options: { limit: 10 },
    });
    await rt.discordBot.handleInteraction(logsCmd.interaction);
    expect(String(logsCmd.editReplies[0]).length).toBeGreaterThan(0);

    const logsDeleteCmd = makeChatCommand({
      commandName: 'logs_delete',
      userId: adminId,
      options: { target: 'both' },
    });
    await rt.discordBot.handleInteraction(logsDeleteCmd.interaction);
    const deletePayload = logsDeleteCmd.editReplies[0] as {
      components: Array<{ components: Array<{ data: { custom_id: string } }> }>;
    };
    const confirmDeleteId = deletePayload.components[0].components[0].data.custom_id;
    expect(confirmDeleteId.startsWith(CONFIRM_LOGS_DELETE_PREFIX)).toBe(true);

    const confirmDeleteClick = makeButtonClick({
      customId: confirmDeleteId,
      userId: adminId,
    });
    await rt.discordBot.handleInteraction(confirmDeleteClick.interaction);
    expect(String(confirmDeleteClick.updates[0] && (confirmDeleteClick.updates[0] as { content: string }).content)).toContain('ログ削除を完了しました');
    expect(rt.repos.paypayLogsRepo.listLogs()).toHaveLength(0);
    expect(auditChannel.sentMessages.some((m) => String(m.content).includes('ログ削除を実行しました'))).toBe(true);

    const backupCmd = makeChatCommand({
      commandName: 'backup_db',
      userId: adminId,
    });
    await rt.discordBot.handleInteraction(backupCmd.interaction);
    const backupReply = backupCmd.editReplies[0] as { content: string; files: AttachmentBuilder[] };
    expect(backupReply.content).toContain('ホットバックアップを作成しました');
    expect(backupReply.files).toHaveLength(1);
    const backupFiles = fs.readdirSync(backupDir).filter((f) => f.startsWith('backup-'));
    expect(backupFiles).toHaveLength(1);
    const openedBackup = openDatabase(path.join(backupDir, backupFiles[0]));
    expect(openedBackup.prepare('SELECT COUNT(*) AS cnt FROM sessions').get()).toBeDefined();
    openedBackup.close();

    const dataResetCmd = makeChatCommand({
      commandName: 'db_reset',
      userId: adminId,
      options: { mode: 'data_only' },
    });
    await rt.discordBot.handleInteraction(dataResetCmd.interaction);
    expect(dataResetCmd.modals[0].toJSON().custom_id).toBe(`${DB_RESET_MODAL_PREFIX}data_only`);

    const submitDataReset = makeModalSubmit({
      customId: `${DB_RESET_MODAL_PREFIX}data_only`,
      userId: adminId,
      fields: { confirm_text: 'data_only' },
    });
    await rt.discordBot.handleInteraction(submitDataReset.interaction);
    expect(String(submitDataReset.editReplies[0])).toContain('data_only');
    expect(rt.repos.sessionsRepo.listSessions({ isAdmin: true })).toHaveLength(0);
    expect(rt.repos.groupsRepo.listGroups({ isAdmin: true })).toHaveLength(0);
    expect(rt.repos.settingsRepo.get('delivery_channel_id')).toBe(deliveryChannel.id);
    expect(rt.repos.permissionsRepo.isAdmin(adminId)).toBe(true);

    nowMs.value += 2000;
    const fullResetCmd = makeChatCommand({
      commandName: 'db_reset',
      userId: adminId,
      options: { mode: 'full_reset' },
    });
    await rt.discordBot.handleInteraction(fullResetCmd.interaction);
    const submitFullReset = makeModalSubmit({
      customId: `${DB_RESET_MODAL_PREFIX}full_reset`,
      userId: adminId,
      fields: { confirm_text: 'full_reset' },
    });
    await rt.discordBot.handleInteraction(submitFullReset.interaction);
    expect(String(submitFullReset.editReplies[0])).toContain('full_reset');

    const freshRt = appAfterRestart.getRuntime();
    expect(freshRt.repos.settingsRepo.get('delivery_channel_id')).toBeNull();
    expect(freshRt.repos.permissionsRepo.isAdmin(adminId)).toBe(true);
    const preResetBackups = fs.readdirSync(backupDir).filter((f) => f.startsWith('pre-reset-'));
    expect(preResetBackups).toHaveLength(1);
  });
});
