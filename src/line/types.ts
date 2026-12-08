import type { BotType, PausedReason, SessionDevice, SessionPurpose } from '../db/index.js';

export const LineOpType = {
  NOTIFIED_INVITE_INTO_GROUP: 13,
  SEND_MESSAGE: 25,
  RECEIVE_MESSAGE: 26,
  SEND_MESSAGE_RECEIPT: 27,
  RECEIVE_MESSAGE_RECEIPT: 28,
  SEND_CONTENT_RECEIPT: 29,
  NOTIFIED_INVITE_INTO_CHAT: 124,
} as const;

const OP_TYPE_BY_NAME: Record<string, number> = {
  NOTIFIED_INVITE_INTO_GROUP: LineOpType.NOTIFIED_INVITE_INTO_GROUP,
  SEND_MESSAGE: LineOpType.SEND_MESSAGE,
  RECEIVE_MESSAGE: LineOpType.RECEIVE_MESSAGE,
  SEND_MESSAGE_RECEIPT: LineOpType.SEND_MESSAGE_RECEIPT,
  RECEIVE_MESSAGE_RECEIPT: LineOpType.RECEIVE_MESSAGE_RECEIPT,
  SEND_CONTENT_RECEIPT: LineOpType.SEND_CONTENT_RECEIPT,
  NOTIFIED_INVITE_INTO_CHAT: LineOpType.NOTIFIED_INVITE_INTO_CHAT,
};

export function normalizeOpType(opType: number | string | undefined): number | null {
  if (typeof opType === 'number') {
    return Number.isFinite(opType) ? opType : null;
  }
  if (typeof opType === 'string') {
    if (opType in OP_TYPE_BY_NAME) {
      return OP_TYPE_BY_NAME[opType];
    }
    const parsed = Number(opType);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

export function resolvePinnedDevice(purpose: SessionPurpose, type: BotType): SessionDevice {
  if (purpose === 'stock') {
    return 'ANDROID';
  }
  return type === 'self' ? 'IOSIPAD' : 'DESKTOPWIN';
}

export interface LineMessage {
  id?: string;
  from?: string;
  to?: string;
  toType?: number | string;
  text?: string;
  contentType?: number | string;
  chunks?: unknown[];
}

export interface LineOperation {
  revision: number;
  type: number | string;
  createdTime?: number;
  param1?: string;
  param2?: string;
  param3?: string;
  message?: LineMessage;
}

export interface EasyTransferQrResult {
  url: string;
  sessionId?: string;
  expiresInMs?: number;
}

export interface SendMessageResult {
  id: string;
}

export interface LineDebugLogEntry {
  type: string;
  data: unknown;
}

export type LineDebugLogger = (scope: string, message: string, meta?: Record<string, unknown>) => void;

export interface LoginWithTokenOptions {
  authToken: string;
  device: SessionDevice;
  proxyUrl?: string;
  debug?: boolean;
  onLog?: (entry: LineDebugLogEntry) => void;
}

export interface LoginWithQrOptions {
  device: SessionDevice;
  onQrUrl: (url: string) => Promise<void> | void;
  onPincode?: (pin: string) => Promise<void> | void;
  proxyUrl?: string;
  debug?: boolean;
  onLog?: (entry: LineDebugLogEntry) => void;
}

export interface LoginWithEmailOptions {
  email: string;
  password: string;
  device: SessionDevice;
  pincode?: string;
  onPincode?: (pin: string) => Promise<void> | void;
  proxyUrl?: string;
  debug?: boolean;
  onLog?: (entry: LineDebugLogEntry) => void;
}

export interface ILineClient {
  readonly mid: string | null;
  readonly displayName: string | null;
  readonly authToken: string | null;
  fetchOps(revision: number, count?: number): Promise<LineOperation[]>;
  sendMessage(to: string, text: string): Promise<SendMessageResult>;
  sendTextFile(to: string, filename: string, content: string): Promise<SendMessageResult>;
  acceptChatInvitation(chatMid: string): Promise<void>;
  requestEasyTransferQr(): Promise<EasyTransferQrResult>;
  disconnect(): Promise<void>;
  onAuthTokenUpdate(listener: (newToken: string) => void | Promise<void>): () => void;
  onDisconnect?(listener: (reason: string) => void): () => void;
  onLog?(listener: (entry: LineDebugLogEntry) => void): () => void;
  sendChatChecked?(chatMid: string, lastMessageId: string): Promise<void>;
}

export interface ILineClientFactory {
  loginWithAuthToken(options: LoginWithTokenOptions): Promise<ILineClient>;
  loginWithQr(options: LoginWithQrOptions): Promise<ILineClient>;
  loginWithEmail(options: LoginWithEmailOptions): Promise<ILineClient>;
}

export type LineErrorKind = 'ban' | 'expired' | 'transient';

const BAN_ERROR_CODES = new Set<string | number>([
  'ABUSE_BLOCK',
  35,
  'NOT_AVAILABLE_USER',
  7,
  'DEACTIVATED_ACCOUNT_BOUND_TO_THIS_IDENTITY',
  22,
]);

const EXPIRED_ERROR_CODES = new Set<string | number>([
  'AUTHENTICATION_FAILED',
  1,
  16897,
  401,
  'NOT_AUTHORIZED_DEVICE',
  8,
  'NOT_AVAILABLE_SESSION',
  13,
  'NOT_AUTHORIZED_SESSION',
  14,
  'NOT_AUTHENTICATED',
  17,
  'INVALID_IDENTITY_CREDENTIAL',
  18,
  'ILLEGAL_IDENTITY_CREDENTIAL',
  23,
  'MUST_REFRESH_V3_TOKEN',
  'RefreshError',
  'NotAuthorized',
]);

const BAN_REASON_PATTERN = /\b(?:freeze|frozen|suspend(?:ed)?|banned|abuse_block|account.?locked|deactivated)\b/i;
const EXPIRED_REASON_PATTERN =
  /\b(?:authentication_failed|not_authorized_device|not_available_session|not_authorized_session|not_authenticated|token.?expired|auth.?revoked|invalid.?auth.?token)\b/i;

function extractErrorDetails(error: unknown): { codes: Array<string | number>; messages: string[] } {
  const codes: Array<string | number> = [];
  const messages: string[] = [];

  const visit = (value: unknown, depth: number): void => {
    if (depth > 4 || value === null || value === undefined) {
      return;
    }
    if (typeof value === 'string') {
      messages.push(value);
      return;
    }
    if (typeof value !== 'object') {
      return;
    }
    const record = value as Record<string, unknown>;
    if (typeof record.name === 'string') {
      codes.push(record.name);
    }
    if (typeof record.code === 'string' || typeof record.code === 'number') {
      codes.push(record.code);
    }
    if (typeof record.errorCode === 'string' || typeof record.errorCode === 'number') {
      codes.push(record.errorCode);
    }
    if (typeof record.reason === 'string') {
      messages.push(record.reason);
    }
    if (typeof record.message === 'string') {
      messages.push(record.message);
    }
    if (record.data !== undefined) {
      visit(record.data, depth + 1);
    }
    if (record.e !== undefined) {
      visit(record.e, depth + 1);
    }
    if (record.cause !== undefined) {
      visit(record.cause, depth + 1);
    }
  };

  visit(error, 0);
  return { codes, messages };
}

export function classifyLineError(error: unknown): LineErrorKind {
  const { codes, messages } = extractErrorDetails(error);
  for (const code of codes) {
    if (BAN_ERROR_CODES.has(code)) {
      return 'ban';
    }
    if (EXPIRED_ERROR_CODES.has(code)) {
      return 'expired';
    }
  }
  const combined = messages.join(' ');
  if (BAN_REASON_PATTERN.test(combined)) {
    return 'ban';
  }
  if (EXPIRED_REASON_PATTERN.test(combined)) {
    return 'expired';
  }
  return 'transient';
}

export interface RunnerMetrics {
  uuid: string;
  groupId: string | null;
  type: BotType;
  running: boolean;
  lastOpRevision: number;
  consecutiveErrors: number;
  opsProcessed: number;
  commandsHandled: number;
  floodDropped: number;
  errorsCount: number;
}

export interface SessionManagerMetrics {
  runningCount: number;
  sessions: RunnerMetrics[];
  totalOpsProcessed: number;
  totalCommandsHandled: number;
  totalFloodDropped: number;
  totalErrors: number;
}

export interface LoginSessionOptions {
  type: BotType;
  purpose?: SessionPurpose;
  ownerDiscordId?: string | null;
  groupId?: string | null;
  priority?: number;
  displayName?: string;
}

export interface LoginWithTokenSessionOptions extends LoginSessionOptions {
  authToken: string;
}

export interface LoginWithQrSessionOptions extends LoginSessionOptions {
  onQrUrl: (url: string) => Promise<void> | void;
  onPincode?: (pin: string) => Promise<void> | void;
}

export interface LoginWithEmailSessionOptions extends LoginSessionOptions {
  email: string;
  password: string;
  pincode?: string;
  onPincode?: (pin: string) => Promise<void> | void;
}

export interface PauseSessionOptions {
  reason?: PausedReason;
}
