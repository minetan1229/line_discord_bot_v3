import { randomBytes } from 'node:crypto';
import {
  AuditLogsRepository,
  GroupsRepository,
  OrdersRepository,
  ProductsRepository,
  SessionsRepository,
  type SqliteDatabase,
  openDatabase,
} from '../../src/db/index.js';
import type {
  EasyTransferQrResult,
  ILineClient,
  ILineClientFactory,
  LineOperation,
  LoginWithEmailOptions,
  LoginWithQrOptions,
  LoginWithTokenOptions,
  SendMessageResult,
} from '../../src/line/index.js';

export interface SentMessageCall {
  to: string;
  text: string;
}

export interface SentTextFileCall {
  to: string;
  filename: string;
  content: string;
}

export class MockLineClient implements ILineClient {
  mid: string | null;
  displayName: string | null;
  authToken: string | null;

  fetchOpsCalls: Array<{ revision: number; count?: number }> = [];
  sentMessages: SentMessageCall[] = [];
  sentTextFiles: SentTextFileCall[] = [];
  acceptedChats: string[] = [];
  chatCheckedCalls: Array<{ chatMid: string; lastMessageId: string }> = [];
  disconnectCount = 0;
  easyTransferQrCount = 0;

  private opQueue: LineOperation[][] = [];
  private fetchOpsHandler?: (revision: number, count?: number) => Promise<LineOperation[]>;
  private easyTransferHandler?: () => Promise<EasyTransferQrResult>;
  private authTokenListeners = new Set<(token: string) => void | Promise<void>>();
  private disconnectListeners = new Set<(reason: string) => void>();
  private logListeners = new Set<(entry: { type: string; data: unknown }) => void>();
  private msgSeq = 0;

  constructor(options: { mid?: string | null; displayName?: string | null; authToken?: string | null } = {}) {
    this.mid = options.mid ?? 'u_mock_bot_mid';
    this.displayName = options.displayName ?? 'MockBot';
    this.authToken = options.authToken ?? 'mock-auth-token';
  }

  enqueueOps(ops: LineOperation[]): void {
    this.opQueue.push(ops);
  }

  setFetchOpsHandler(handler: (revision: number, count?: number) => Promise<LineOperation[]>): void {
    this.fetchOpsHandler = handler;
  }

  setEasyTransferHandler(handler: () => Promise<EasyTransferQrResult>): void {
    this.easyTransferHandler = handler;
  }

  async emitAuthTokenUpdate(newToken: string): Promise<void> {
    this.authToken = newToken;
    for (const listener of this.authTokenListeners) {
      await listener(newToken);
    }
  }

  emitDisconnect(reason: string = 'session_ended'): void {
    for (const listener of this.disconnectListeners) {
      listener(reason);
    }
  }

  emitLog(type: string, data: unknown): void {
    for (const listener of this.logListeners) {
      listener({ type, data });
    }
  }

  async fetchOps(revision: number, count?: number): Promise<LineOperation[]> {
    this.fetchOpsCalls.push({ revision, count });
    if (this.fetchOpsHandler) {
      return this.fetchOpsHandler(revision, count);
    }
    const next = this.opQueue.shift();
    return next ?? [];
  }

  async sendMessage(to: string, text: string): Promise<SendMessageResult> {
    this.msgSeq++;
    this.sentMessages.push({ to, text });
    return { id: `sent_${this.msgSeq}` };
  }

  async sendTextFile(to: string, filename: string, content: string): Promise<SendMessageResult> {
    this.msgSeq++;
    this.sentTextFiles.push({ to, filename, content });
    return { id: `file_${this.msgSeq}` };
  }

  async acceptChatInvitation(chatMid: string): Promise<void> {
    this.acceptedChats.push(chatMid);
  }

  async requestEasyTransferQr(): Promise<EasyTransferQrResult> {
    this.easyTransferQrCount++;
    if (this.easyTransferHandler) {
      return this.easyTransferHandler();
    }
    return {
      url: `line://nv/migration/qr?sessionId=mig_${this.easyTransferQrCount}`,
      sessionId: `mig_${this.easyTransferQrCount}`,
      expiresInMs: 15_000,
    };
  }

  async disconnect(): Promise<void> {
    this.disconnectCount++;
  }

  onAuthTokenUpdate(listener: (newToken: string) => void | Promise<void>): () => void {
    this.authTokenListeners.add(listener);
    return () => {
      this.authTokenListeners.delete(listener);
    };
  }

  onDisconnect(listener: (reason: string) => void): () => void {
    this.disconnectListeners.add(listener);
    return () => {
      this.disconnectListeners.delete(listener);
    };
  }

  onLog(listener: (entry: { type: string; data: unknown }) => void): () => void {
    this.logListeners.add(listener);
    return () => {
      this.logListeners.delete(listener);
    };
  }

  async sendChatChecked(chatMid: string, lastMessageId: string): Promise<void> {
    this.chatCheckedCalls.push({ chatMid, lastMessageId });
  }
}

export class MockLineClientFactory implements ILineClientFactory {
  tokenCalls: LoginWithTokenOptions[] = [];
  qrCalls: LoginWithQrOptions[] = [];
  emailCalls: LoginWithEmailOptions[] = [];
  private readonly clientsByToken = new Map<string, MockLineClient | Error>();
  private nextClientFactory?: (method: 'token' | 'qr' | 'email', options: unknown) => Promise<ILineClient> | ILineClient;

  setClientForToken(token: string, clientOrError: MockLineClient | Error): void {
    this.clientsByToken.set(token, clientOrError);
  }

  setNextClientFactory(
    fn: (method: 'token' | 'qr' | 'email', options: unknown) => Promise<ILineClient> | ILineClient
  ): void {
    this.nextClientFactory = fn;
  }

  async loginWithAuthToken(options: LoginWithTokenOptions): Promise<ILineClient> {
    this.tokenCalls.push(options);
    const preset = this.clientsByToken.get(options.authToken);
    if (preset instanceof Error) {
      throw preset;
    }
    if (preset) {
      return preset;
    }
    if (this.nextClientFactory) {
      return this.nextClientFactory('token', options);
    }
    return new MockLineClient({ authToken: options.authToken });
  }

  async loginWithQr(options: LoginWithQrOptions): Promise<ILineClient> {
    this.qrCalls.push(options);
    await options.onQrUrl('line://au/q/mock-qr');
    await options.onPincode?.('123456');
    if (this.nextClientFactory) {
      return this.nextClientFactory('qr', options);
    }
    return new MockLineClient({ authToken: 'qr-auth-token' });
  }

  async loginWithEmail(options: LoginWithEmailOptions): Promise<ILineClient> {
    this.emailCalls.push(options);
    await options.onPincode?.('654321');
    if (this.nextClientFactory) {
      return this.nextClientFactory('email', options);
    }
    return new MockLineClient({ authToken: 'email-auth-token' });
  }
}

export interface TestContext {
  db: SqliteDatabase;
  masterKey: Buffer;
  sessionsRepo: SessionsRepository;
  groupsRepo: GroupsRepository;
  ordersRepo: OrdersRepository;
  productsRepo: ProductsRepository;
  auditLogsRepo: AuditLogsRepository;
}

export function createTestContext(): TestContext {
  const db = openDatabase(':memory:');
  const masterKey = randomBytes(32);
  return {
    db,
    masterKey,
    sessionsRepo: new SessionsRepository(db),
    groupsRepo: new GroupsRepository(db),
    ordersRepo: new OrdersRepository(db),
    productsRepo: new ProductsRepository(db),
    auditLogsRepo: new AuditLogsRepository(db),
  };
}
