import { randomBytes } from 'node:crypto';
import type { Client, Interaction, ModalBuilder } from 'discord.js';
import {
  AuditLogsRepository,
  GroupsRepository,
  openDatabase,
  OrdersRepository,
  PayPayLogsRepository,
  PermissionsRepository,
  ProductsRepository,
  SessionsRepository,
  SettingsRepository,
  type SqliteDatabase,
  SubscriptionsRepository,
} from '../../src/db/index.js';
import {
  DiscordBotAdapter,
  type DiscordBotDeps,
  type DiscordRepositories,
  SqlitePayPayStore,
} from '../../src/discord/index.js';
import {
  type IFivesimClient,
  type ILineRegistrar,
  LineRegistrationService,
} from '../../src/fivesim/index.js';
import {
  type EasyTransferQrResult,
  type ILineClient,
  type ILineClientFactory,
  type LineOperation,
  type SendMessageResult,
  SessionManager,
  TransferQrService,
} from '../../src/line/index.js';
import {
  type IPayPayClient,
  type PayPayBalanceInfo,
  type PayPayCreateLinkResult,
  type PayPayLinkInfo,
  type PayPayLoginResult,
  type PayPayReceiveResult,
  type PayPaySessionState,
  PayPayVendingService,
} from '../../src/paypay/index.js';

export class FakeLineClient implements ILineClient {
  mid: string | null;
  displayName: string | null;
  authToken: string | null;
  private disconnectListeners = new Set<(reason: string) => void>();
  private authListeners = new Set<(token: string) => void | Promise<void>>();
  qrCalls = 0;

  constructor(opts: { mid?: string; displayName?: string; authToken?: string } = {}) {
    this.mid = opts.mid ?? 'u_fake_mid';
    this.displayName = opts.displayName ?? 'hex_fake';
    this.authToken = opts.authToken ?? 'tok_fake';
  }

  async fetchOps(_revision: number): Promise<LineOperation[]> {
    return [];
  }

  async sendMessage(_to: string, _text: string): Promise<SendMessageResult> {
    return { id: 'msg-1' };
  }

  async sendTextFile(_to: string, _filename: string, _content: string): Promise<SendMessageResult> {
    return { id: 'file-1' };
  }

  async acceptChatInvitation(_chatMid: string): Promise<void> {}

  async requestEasyTransferQr(): Promise<EasyTransferQrResult> {
    this.qrCalls++;
    return {
      url: `line://nv/migration/qr?seq=${this.qrCalls}`,
      sessionId: `sess-${this.qrCalls}`,
      expiresInMs: 15_000,
    };
  }

  async disconnect(): Promise<void> {}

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

export class FakeLineClientFactory implements ILineClientFactory {
  clientsByToken = new Map<string, ILineClient>();

  setClient(token: string, client: ILineClient): void {
    this.clientsByToken.set(token, client);
  }

  async loginWithAuthToken(opts: { authToken: string }): Promise<ILineClient> {
    return this.clientsByToken.get(opts.authToken) ?? new FakeLineClient({ authToken: opts.authToken });
  }

  async loginWithQr(opts: { onQrUrl: (url: string) => Promise<void> | void }): Promise<ILineClient> {
    await opts.onQrUrl('line://au/q/fake-qr');
    return new FakeLineClient({ authToken: 'qr_token' });
  }

  async loginWithEmail(): Promise<ILineClient> {
    return new FakeLineClient({ authToken: 'email_token' });
  }
}

export class FakePayPayClient implements IPayPayClient {
  session: PayPaySessionState = {
    version: 1,
    accessToken: 'pp_access_tok',
    refreshToken: 'pp_refresh_tok',
    deviceUuid: 'dev-1',
    clientUuid: 'cli-1',
    registeredDevice: true,
    codeVerifier: null,
    cookies: [],
    updatedAt: 1000,
  };
  nextLinkInfo: PayPayLinkInfo = {
    linkId: 'testlink1',
    orderId: 'pp-ord-1',
    chatRoomId: 'chat-1',
    messageId: 'msg-1',
    amount: 1000,
    status: 'PENDING',
    messageStatus: 'PENDING',
    moneyLite: 0,
    money: 1000,
    hasPasscode: false,
    senderName: 'Buyer',
    senderExternalUserId: 'ext-1',
    senderIcon: '',
    raw: {},
  };
  createdLinks: Array<{ amountJpy: number; passcode?: string }> = [];

  async login(): Promise<PayPayLoginResult> {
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
      money: 5000,
      moneyLite: 1000,
      allBalance: 6000,
      usableBalance: 6000,
      points: 100,
      bankBalance: 0,
      raw: {},
    };
  }

  async linkCheck(linkUrlOrId: string): Promise<PayPayLinkInfo> {
    return { ...this.nextLinkInfo, linkId: linkUrlOrId };
  }

  async linkReceive(linkUrlOrId: string): Promise<PayPayReceiveResult> {
    return {
      linkId: linkUrlOrId,
      orderId: this.nextLinkInfo.orderId,
      amount: this.nextLinkInfo.amount,
      raw: {},
    };
  }

  async createLink(amountJpy: number, passcode?: string): Promise<PayPayCreateLinkResult> {
    this.createdLinks.push({ amountJpy, passcode });
    const id = `refund${this.createdLinks.length}`;
    return {
      link: `https://pay.paypay.ne.jp/${id}`,
      linkId: id,
      chatRoomId: 'chat-r',
      orderId: `ord-r-${this.createdLinks.length}`,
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

export interface SentMessageMock {
  id: string;
  content?: string;
  files?: unknown[];
  components?: unknown[];
  edits: Array<{ content?: string; files?: unknown[] }>;
}

export class FakeThreadChannel {
  readonly id: string;
  readonly membersAdded: string[] = [];
  readonly sentMessages: SentMessageMock[] = [];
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

  async send(opts: { content?: string; files?: unknown[]; components?: unknown[] }): Promise<{
    id: string;
    edit: (editOpts: { content?: string; files?: unknown[] }) => Promise<void>;
  }> {
    const record: SentMessageMock = {
      id: `msg-${this.sentMessages.length + 1}`,
      content: opts.content,
      files: opts.files,
      components: opts.components,
      edits: [],
    };
    this.sentMessages.push(record);
    return {
      id: record.id,
      edit: async (editOpts) => {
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

export class FakeTextChannel {
  readonly id: string;
  readonly sentMessages: Array<{ content?: string; files?: unknown[]; components?: unknown[] }> = [];
  readonly createdThreads: FakeThreadChannel[] = [];
  failThreadCreation = false;

  constructor(id: string) {
    this.id = id;
  }

  async send(opts: { content?: string; files?: unknown[]; components?: unknown[] }): Promise<{ id: string; edit: () => Promise<void> }> {
    this.sentMessages.push(opts);
    return {
      id: `ch-msg-${this.sentMessages.length}`,
      edit: async () => {},
    };
  }

  readonly threads = {
    create: async () => {
      if (this.failThreadCreation) {
        throw new Error('Maximum number of active threads reached (1000)');
      }
      const thread = new FakeThreadChannel(`thread-${this.createdThreads.length + 1}`);
      this.createdThreads.push(thread);
      return thread;
    },
  };
}

export class FakeDmChannel {
  readonly id: string;
  readonly sentMessages: SentMessageMock[] = [];

  constructor(id: string) {
    this.id = id;
  }

  async send(opts: { content?: string; files?: unknown[]; components?: unknown[] }): Promise<{
    id: string;
    edit: (editOpts: { content?: string; files?: unknown[] }) => Promise<void>;
  }> {
    const record: SentMessageMock = {
      id: `dm-msg-${this.sentMessages.length + 1}`,
      content: opts.content,
      files: opts.files,
      components: opts.components,
      edits: [],
    };
    this.sentMessages.push(record);
    return {
      id: record.id,
      edit: async (editOpts) => {
        record.edits.push(editOpts);
      },
    };
  }
}

export function createMockDiscordClient(): {
  client: Client;
  channelsById: Map<string, FakeTextChannel | FakeThreadChannel | FakeDmChannel>;
  dmByUserId: Map<string, FakeDmChannel>;
  registeredCommands: unknown[];
} {
  const channelsById = new Map<string, FakeTextChannel | FakeThreadChannel | FakeDmChannel>();
  const dmByUserId = new Map<string, FakeDmChannel>();
  const registeredCommands: unknown[] = [];

  const mock = {
    ws: { ping: 42 },
    token: 'mock-token',
    isReady: () => true,
    on: () => mock,
    once: () => mock,
    login: async () => 'mock-token',
    destroy: async () => {},
    application: {
      commands: {
        set: async (cmds: unknown[]) => {
          registeredCommands.push(...cmds);
        },
      },
    },
    channels: {
      fetch: async (id: string) => channelsById.get(id) ?? null,
    },
    users: {
      fetch: async (userId: string) => ({
        id: userId,
        createDM: async () => {
          let dm = dmByUserId.get(userId);
          if (!dm) {
            dm = new FakeDmChannel(`dm-${userId}`);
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
    registeredCommands,
  };
}

export interface DiscordTestContext {
  db: SqliteDatabase;
  masterKey: Buffer;
  repos: DiscordRepositories;
  paypayClient: FakePayPayClient;
  paypayVending: PayPayVendingService;
  lineClientFactory: FakeLineClientFactory;
  sessionManager: SessionManager;
  transferQrService: TransferQrService;
  registrationService: LineRegistrationService;
  mockDiscord: ReturnType<typeof createMockDiscordClient>;
  bot: DiscordBotAdapter;
  nowMs: { value: number };
  resetCalls: { dataOnly: number; fullReset: number; restart: number };
}

export function createDiscordTestContext(opts: { transferSleepMs?: number } = {}): DiscordTestContext {
  const db = openDatabase(':memory:');
  const masterKey = randomBytes(32);
  const nowMs = { value: 1_700_000_000_000 };
  const now = () => nowMs.value;

  const repos: DiscordRepositories = {
    settingsRepo: new SettingsRepository(db, masterKey),
    permissionsRepo: new PermissionsRepository(db),
    groupsRepo: new GroupsRepository(db),
    sessionsRepo: new SessionsRepository(db),
    productsRepo: new ProductsRepository(db),
    ordersRepo: new OrdersRepository(db),
    paypayLogsRepo: new PayPayLogsRepository(db),
    subscriptionsRepo: new SubscriptionsRepository(db),
    auditLogsRepo: new AuditLogsRepository(db),
  };

  const paypayClient = new FakePayPayClient();
  const store = new SqlitePayPayStore({
    ordersRepo: repos.ordersRepo,
    productsRepo: repos.productsRepo,
    permissionsRepo: repos.permissionsRepo,
    paypayLogsRepo: repos.paypayLogsRepo,
    subscriptionsRepo: repos.subscriptionsRepo,
    auditLogsRepo: repos.auditLogsRepo,
    runInTransaction: (fn) => db.transaction(fn).immediate(),
  });
  const paypayVending = new PayPayVendingService({
    client: paypayClient,
    store,
    now,
  });

  const lineClientFactory = new FakeLineClientFactory();
  const sessionManager = new SessionManager({
    db,
    masterKey,
    clientFactory: lineClientFactory,
    sessionsRepo: repos.sessionsRepo,
    groupsRepo: repos.groupsRepo,
    auditLogsRepo: repos.auditLogsRepo,
  });

  const transferQrService = new TransferQrService({
    db,
    masterKey,
    clientFactory: lineClientFactory,
    ordersRepo: repos.ordersRepo,
    sessionsRepo: repos.sessionsRepo,
    auditLogsRepo: repos.auditLogsRepo,
    defaultRefreshIntervalMs: opts.transferSleepMs ?? 100,
    generateQrBuffer: async (url) => Buffer.from(`PNG:${url}`),
    sleep: async (_ms, signal) => {
      if (signal.aborted) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 10));
    },
  });

  const fakeFivesimClient: IFivesimClient = {
    getBalance: async () => ({ id: 1, email: 'a@b.c', balance: 50, frozenBalance: 0, rating: 5, raw: {} }),
    getHongKongStatus: async () => ({
      country: 'hongkong',
      operator: 'any',
      product: 'line',
      totalCount: 100,
      minCost: 10,
      maxCost: 20,
      operators: [{ operator: 'three', cost: 10, count: 100, rate: 99 }],
      raw: {},
    }),
    buyActivationNumber: async () => ({
      id: 9001,
      phone: '+85291234567',
      operator: 'three',
      product: 'line',
      price: 10,
      status: 'RECEIVED',
      expires: '',
      sms: [{ id: 1, createdAt: '', date: '', sender: 'LINE', text: 'Code 123456', code: '123456' }],
      createdAt: '',
      country: 'hongkong',
      raw: {},
    }),
    checkOrder: async () => ({
      id: 9001,
      phone: '+85291234567',
      operator: 'three',
      product: 'line',
      price: 10,
      status: 'RECEIVED',
      expires: '',
      sms: [{ id: 1, createdAt: '', date: '', sender: 'LINE', text: 'Code 123456', code: '123456' }],
      createdAt: '',
      country: 'hongkong',
      raw: {},
    }),
    finishOrder: async () => ({
      id: 9001,
      phone: '+85291234567',
      operator: 'three',
      product: 'line',
      price: 10,
      status: 'FINISHED',
      expires: '',
      sms: [],
      createdAt: '',
      country: 'hongkong',
      raw: {},
    }),
    cancelOrder: async () => ({
      id: 9001,
      phone: '+85291234567',
      operator: 'three',
      product: 'line',
      price: 10,
      status: 'CANCELED',
      expires: '',
      sms: [],
      createdAt: '',
      country: 'hongkong',
      raw: {},
    }),
    banOrder: async () => ({
      id: 9001,
      phone: '+85291234567',
      operator: 'three',
      product: 'line',
      price: 10,
      status: 'BANNED',
      expires: '',
      sms: [],
      createdAt: '',
      country: 'hongkong',
      raw: {},
    }),
  };

  const fakeRegistrar: ILineRegistrar = {
    startRegistration: async (input) => ({
      authSessionId: 'auth-sess-1',
      udid: 'udid-1',
      deviceModel: 'SM-N950F',
      device: 'ANDROID',
      countryCode: '852',
      regionCode: 'HK',
      phoneNumber: input.phoneNumber,
      formattedPhoneNumber: input.phoneNumber,
      displayName: input.displayName ?? 'hex_test01',
      password: input.password,
      proxyUrl: null,
      availableMethods: [1],
      aesKeyHex: '00'.repeat(16),
      encryptedLegy: true,
      xLineApplication: 'ANDROID',
      userAgent: 'Line',
    }),
    submitSmsCode: async (sess) => ({
      mid: 'u_reg_mid_1',
      authToken: 'reg_auth_token_1',
      authKey: 'auth_key_1',
      primaryToken: 'reg_auth_token_1',
      accessTokenV3: 'reg_auth_token_1',
      refreshToken: null,
      durationUntilRefreshInSec: null,
      loginSessionId: null,
      displayName: sess.displayName,
      device: 'ANDROID',
    }),
  };

  const registrationService = new LineRegistrationService({
    db,
    configResolver: () => ({
      masterKey,
      fivesimApiKey: 'test-5sim-key',
      defaultLinePassword: 'TestPassword1',
      lineRegisterProxyUrl: null,
    }),
    fivesimClientFactory: () => fakeFivesimClient,
    registrar: fakeRegistrar,
    sessionsRepo: repos.sessionsRepo,
    auditLogsRepo: repos.auditLogsRepo,
    cooldownMs: 0,
    now,
  });

  const mockDiscord = createMockDiscordClient();
  const resetCalls = { dataOnly: 0, fullReset: 0, restart: 0 };

  const deps: DiscordBotDeps = {
    client: mockDiscord.client,
    config: {
      guildId: 'guild-1',
      auditChannelId: 'audit-ch-1',
      shopChannelId: 'shop-ch-1',
      deliveryChannelId: 'delivery-ch-1',
      discordClientId: 'bot-client-1',
    },
    repos,
    paypayClient,
    paypayVending,
    registrationService,
    sessionManager,
    transferQrService,
    maintenance: {
      pingDb: () => 0.5,
      backupDb: () => './data/backups/test-backup.sqlite',
      resetDataOnly: () => {
        resetCalls.dataOnly++;
      },
      fullResetDb: async () => {
        resetCalls.fullReset++;
        return './data/backups/pre-reset.sqlite';
      },
      restartProcess: async () => {
        resetCalls.restart++;
      },
    },
    generateQrBuffer: async (url) => Buffer.from(`PNG:${url}`),
    now,
  };

  const bot = new DiscordBotAdapter({ deps, commandCooldownMs: 0 });

  return {
    db,
    masterKey,
    repos,
    paypayClient,
    paypayVending,
    lineClientFactory,
    sessionManager,
    transferQrService,
    registrationService,
    mockDiscord,
    bot,
    nowMs,
    resetCalls,
  };
}

export interface RecordedCommandInteraction {
  interaction: Interaction;
  calls: string[];
  replies: unknown[];
  deferCalls: unknown[];
  editReplies: unknown[];
  followUps: unknown[];
  modals: ModalBuilder[];
}

export function makeChatInputInteraction(params: {
  commandName: string;
  userId: string;
  guildId?: string;
  options?: Record<string, unknown>;
}): RecordedCommandInteraction {
  const calls: string[] = [];
  const replies: unknown[] = [];
  const deferCalls: unknown[] = [];
  const editReplies: unknown[] = [];
  const followUps: unknown[] = [];
  const modals: ModalBuilder[] = [];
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
    guildId: params.guildId ?? 'guild-1',
    deferred: false,
    replied: false,
    isAutocomplete: () => false,
    isChatInputCommand: () => true,
    isButton: () => false,
    isModalSubmit: () => false,
    options: {
      getString: (name: string) => {
        const v = opts[name];
        return typeof v === 'string' ? v : null;
      },
      getInteger: (name: string) => {
        const v = opts[name];
        return typeof v === 'number' ? v : null;
      },
      getChannel: (name: string) => opts[name] ?? null,
      getUser: (name: string) => opts[name] ?? null,
      getRole: (name: string) => opts[name] ?? null,
    },
    deferReply: async (arg: unknown) => {
      calls.push('deferReply');
      obj.deferred = true;
      deferCalls.push(arg);
    },
    reply: async (arg: unknown) => {
      calls.push('reply');
      obj.replied = true;
      replies.push(arg);
    },
    editReply: async (arg: unknown) => {
      calls.push('editReply');
      editReplies.push(arg);
    },
    followUp: async (arg: unknown) => {
      calls.push('followUp');
      followUps.push(arg);
    },
    showModal: async (modal: ModalBuilder) => {
      calls.push('showModal');
      obj.replied = true;
      modals.push(modal);
    },
  };

  return {
    interaction: obj as unknown as Interaction,
    calls,
    replies,
    deferCalls,
    editReplies,
    followUps,
    modals,
  };
}

export function makeAutocompleteInteraction(params: {
  commandName: string;
  userId: string;
  focusedName: string;
  focusedValue: string;
}): {
  interaction: Interaction;
  respondedChoices: Array<Array<{ name: string; value: string }>>;
} {
  const respondedChoices: Array<Array<{ name: string; value: string }>> = [];
  const obj = {
    commandName: params.commandName,
    user: { id: params.userId },
    isAutocomplete: () => true,
    isChatInputCommand: () => false,
    isButton: () => false,
    isModalSubmit: () => false,
    options: {
      getFocused: () => ({ name: params.focusedName, value: params.focusedValue }),
    },
    respond: async (choices: Array<{ name: string; value: string }>) => {
      respondedChoices.push(choices);
    },
  };
  return { interaction: obj as unknown as Interaction, respondedChoices };
}

export function makeModalSubmitInteraction(params: {
  customId: string;
  userId: string;
  fields: Record<string, string>;
}): {
  interaction: Interaction;
  calls: string[];
  deferCalls: unknown[];
  editReplies: unknown[];
} {
  const calls: string[] = [];
  const deferCalls: unknown[] = [];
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
    deferReply: async (arg: unknown) => {
      calls.push('deferReply');
      obj.deferred = true;
      deferCalls.push(arg);
    },
    editReply: async (arg: unknown) => {
      calls.push('editReply');
      editReplies.push(arg);
    },
  };

  return {
    interaction: obj as unknown as Interaction,
    calls,
    deferCalls,
    editReplies,
  };
}

export function makeButtonInteraction(params: {
  customId: string;
  userId: string;
  channel?: unknown;
}): {
  interaction: Interaction;
  calls: string[];
  replies: unknown[];
  updates: unknown[];
  deferCalls: unknown[];
  editReplies: unknown[];
  modals: ModalBuilder[];
} {
  const calls: string[] = [];
  const replies: unknown[] = [];
  const updates: unknown[] = [];
  const deferCalls: unknown[] = [];
  const editReplies: unknown[] = [];
  const modals: ModalBuilder[] = [];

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
    deferReply: async (arg: unknown) => {
      calls.push('deferReply');
      obj.deferred = true;
      deferCalls.push(arg);
    },
    reply: async (arg: unknown) => {
      calls.push('reply');
      obj.replied = true;
      replies.push(arg);
    },
    editReply: async (arg: unknown) => {
      calls.push('editReply');
      editReplies.push(arg);
    },
    update: async (arg: unknown) => {
      calls.push('update');
      obj.replied = true;
      updates.push(arg);
    },
    showModal: async (modal: ModalBuilder) => {
      calls.push('showModal');
      obj.replied = true;
      modals.push(modal);
    },
  };

  return {
    interaction: obj as unknown as Interaction,
    calls,
    replies,
    updates,
    deferCalls,
    editReplies,
    modals,
  };
}
