import { encryptSecret } from '../crypto/index.js';
import type {
  AuditLogsRepository,
  GroupsRepository,
  SessionRecord,
  SessionsRepository,
  SqliteDatabase,
} from '../db/index.js';
import type { LineCommandHandler } from './commands.js';
import { SendThrottler, TokenBucketLimiter } from './rateLimit.js';
import type { ResponderCache } from './responder.js';
import {
  type ILineClient,
  type LineDebugLogger,
  type LineMessage,
  type LineOperation,
  LineOpType,
  type RunnerMetrics,
  classifyLineError,
  normalizeOpType,
} from './types.js';

export interface SessionRunnerConfig {
  minSendIntervalMs?: number;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
  selfMessageTtlMs?: number;
  fetchOpsCount?: number;
  debug?: boolean;
  onDebugLog?: LineDebugLogger;
  now?: () => number;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

export interface SessionRunnerDeps {
  db: SqliteDatabase;
  sessionsRepo: SessionsRepository;
  groupsRepo: GroupsRepository;
  auditLogsRepo?: AuditLogsRepository;
  masterKey: Buffer;
  responderCache: ResponderCache;
  commandHandler: LineCommandHandler;
  floodLimiter?: TokenBucketLimiter;
  config?: SessionRunnerConfig;
  onFatalState?: (uuid: string, state: 'ban' | 'expired', error: unknown) => void;
  onStopped?: (uuid: string) => void;
}

function defaultAbortableSleep(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted || ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function resolveChatMid(opType: number, message: LineMessage): string {
  const to = message.to ?? '';
  const from = message.from ?? '';
  const isGroupOrRoom =
    to.startsWith('c') ||
    to.startsWith('r') ||
    message.toType === 1 ||
    message.toType === 2 ||
    message.toType === 'ROOM' ||
    message.toType === 'GROUP';
  if (isGroupOrRoom) {
    return to;
  }
  if (opType === LineOpType.SEND_MESSAGE) {
    return to;
  }
  return from || to;
}

function isUniqueConstraintError(err: unknown): boolean {
  if (!err || typeof err !== 'object') {
    return false;
  }
  const code = (err as { code?: unknown }).code;
  const message = (err as { message?: unknown }).message;
  return (
    code === 'SQLITE_CONSTRAINT_UNIQUE' ||
    (typeof message === 'string' && message.includes('UNIQUE constraint failed'))
  );
}

export class SessionRunner {
  private session: SessionRecord;
  private readonly client: ILineClient;
  private readonly deps: SessionRunnerDeps;
  private readonly floodLimiter: TokenBucketLimiter;
  private readonly sendThrottler: SendThrottler;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly selfMessageTtlMs: number;
  private readonly fetchOpsCount: number;
  private readonly now: () => number;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly sentMessageIds = new Map<string, number>();

  private abortController: AbortController | null = null;
  private loopPromise: Promise<void> | null = null;
  private unsubTokenUpdate: (() => void) | null = null;
  private unsubDisconnect: (() => void) | null = null;
  private unsubClientLog: (() => void) | null = null;
  private readonly debug: boolean;
  private readonly onDebugLog?: LineDebugLogger;
  private stopped = true;
  private inLoop = false;

  private lastOpRevision: number;
  private consecutiveErrors = 0;
  private opsProcessed = 0;
  private commandsHandled = 0;
  private floodDropped = 0;
  private errorsCount = 0;

  constructor(session: SessionRecord, client: ILineClient, deps: SessionRunnerDeps) {
    this.session = session;
    this.client = client;
    this.deps = deps;
    this.lastOpRevision = session.last_op_revision;
    this.now = deps.config?.now ?? (() => Date.now());
    this.sleepFn = deps.config?.sleep ?? defaultAbortableSleep;
    this.initialBackoffMs = Math.max(50, deps.config?.initialBackoffMs ?? 1000);
    this.maxBackoffMs = Math.max(this.initialBackoffMs, deps.config?.maxBackoffMs ?? 60_000);
    this.selfMessageTtlMs = Math.max(1000, deps.config?.selfMessageTtlMs ?? 300_000);
    this.fetchOpsCount = Math.max(1, deps.config?.fetchOpsCount ?? 100);
    this.debug = deps.config?.debug ?? false;
    this.onDebugLog = deps.config?.onDebugLog;
    this.floodLimiter =
      deps.floodLimiter ??
      new TokenBucketLimiter({
        capacity: 5,
        refillPerSec: 1,
        entryTtlMs: 60_000,
        now: this.now,
      });
    this.sendThrottler = new SendThrottler(deps.config?.minSendIntervalMs ?? 250, this.now);
  }

  get uuid(): string {
    return this.session.uuid;
  }

  get groupId(): string | null {
    return this.session.group_id;
  }

  get isRunning(): boolean {
    return !this.stopped;
  }

  computeBackoffMs(attempt: number): number {
    if (attempt <= 0) {
      return 0;
    }
    const exponent = Math.min(attempt - 1, 30);
    return Math.min(this.initialBackoffMs * 2 ** exponent, this.maxBackoffMs);
  }

  recordSentMessageId(messageId: string): void {
    if (!messageId) {
      return;
    }
    const current = this.now();
    this.pruneSentMessageIds(current);
    this.sentMessageIds.set(messageId, current + this.selfMessageTtlMs);
  }

  isRecentlySentMessage(messageId: string): boolean {
    const expiresAt = this.sentMessageIds.get(messageId);
    if (expiresAt === undefined) {
      return false;
    }
    if (this.now() >= expiresAt) {
      this.sentMessageIds.delete(messageId);
      return false;
    }
    return true;
  }

  private pruneSentMessageIds(current: number): void {
    if (this.sentMessageIds.size < 256) {
      return;
    }
    for (const [id, expiresAt] of this.sentMessageIds) {
      if (current >= expiresAt) {
        this.sentMessageIds.delete(id);
      }
    }
  }

  start(): void {
    if (!this.stopped) {
      return;
    }
    this.stopped = false;
    this.abortController = new AbortController();

    this.unsubTokenUpdate = this.client.onAuthTokenUpdate((newToken) => {
      this.persistUpdatedAuthToken(newToken);
    });

    if (this.client.onDisconnect) {
      this.unsubDisconnect = this.client.onDisconnect((reason) => {
        if (!this.stopped) {
          this.emitDebug('runner_disconnect', { reason });
          this.handleFatalFailure('expired', new Error(`Disconnected: ${reason}`));
        }
      });
    }

    if (this.debug && this.client.onLog) {
      this.unsubClientLog = this.client.onLog((entry) => {
        this.emitDebug(`linejs:${entry.type}`, { data: entry.data });
      });
    }

    this.emitDebug('runner_started', {
      groupId: this.session.group_id,
      type: this.session.type,
      device: this.session.device,
      lastOpRevision: this.lastOpRevision,
    });

    this.loopPromise = this.runLoop().catch((err) => {
      this.errorsCount++;
      this.deps.auditLogsRepo?.record({
        category: 'session',
        event: 'runner_loop_error',
        targetId: this.session.uuid,
        summary: `Unexpected runner loop termination for ${this.session.uuid}`,
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    });
  }

  async stop(): Promise<void> {
    if (this.stopped && !this.loopPromise) {
      return;
    }
    const pendingLoop = this.loopPromise;
    await this.teardown(true);
    if (pendingLoop && !this.inLoop) {
      await pendingLoop;
    }
  }

  private emitDebug(event: string, meta?: Record<string, unknown>): void {
    if (!this.debug) {
      return;
    }
    this.onDebugLog?.('line-runner', `${event} (${this.session.uuid.slice(0, 8)})`, {
      sessionUuid: this.session.uuid,
      ...meta,
    });
  }

  private async teardown(notifyStopped: boolean): Promise<void> {
    this.emitDebug('runner_stopping', { notifyStopped });
    this.stopped = true;
    this.abortController?.abort();
    this.unsubTokenUpdate?.();
    this.unsubTokenUpdate = null;
    this.unsubDisconnect?.();
    this.unsubDisconnect = null;
    this.unsubClientLog?.();
    this.unsubClientLog = null;
    try {
      await this.client.disconnect();
    } catch (err) {
      this.deps.auditLogsRepo?.record({
        category: 'session',
        event: 'runner_disconnect_error',
        targetId: this.session.uuid,
        summary: `Error disconnecting client for ${this.session.uuid}`,
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
    }
    if (notifyStopped) {
      this.deps.onStopped?.(this.session.uuid);
    }
  }

  private persistUpdatedAuthToken(newToken: string): void {
    if (!newToken) {
      return;
    }
    const encrypted = encryptSecret(newToken, this.deps.masterKey);
    this.deps.db
      .prepare('UPDATE sessions SET auth_token_enc = ? WHERE uuid = ?')
      .run(encrypted, this.session.uuid);
    this.session = {
      ...this.session,
      auth_token_enc: encrypted,
    };
  }

  private handleFatalFailure(kind: 'ban' | 'expired', err: unknown): void {
    this.deps.sessionsRepo.markSessionFailedState(this.session.uuid, kind);
    this.session = {
      ...this.session,
      status: kind,
      paused_reason: null,
      reserved_until: null,
    };
    this.deps.responderCache.invalidateGroup(this.session.group_id);
    this.deps.auditLogsRepo?.record({
      category: 'session',
      event: `session_${kind}`,
      targetId: this.session.uuid,
      summary: `Session ${this.session.uuid} marked ${kind} and stopped`,
      meta: {
        groupId: this.session.group_id,
        error: err instanceof Error ? err.message : String(err),
      },
    });
    this.deps.onFatalState?.(this.session.uuid, kind, err);
    void this.teardown(true);
  }

  private async runLoop(): Promise<void> {
    this.inLoop = true;
    try {
      while (!this.stopped) {
        try {
          await this.pollOnce();
          this.consecutiveErrors = 0;
        } catch (err) {
          if (this.stopped) {
            break;
          }
          this.errorsCount++;
          this.consecutiveErrors++;

          const errorKind = classifyLineError(err);
          if (errorKind === 'ban' || errorKind === 'expired') {
            this.handleFatalFailure(errorKind, err);
            break;
          }

          const delayMs = this.computeBackoffMs(this.consecutiveErrors);
          this.emitDebug('poll_transient_error', {
            consecutiveErrors: this.consecutiveErrors,
            delayMs,
            error: err instanceof Error ? err.message : String(err),
          });
          const signal = this.abortController?.signal;
          if (!signal || signal.aborted) {
            break;
          }
          await this.sleepFn(delayMs, signal);
        }
      }
    } finally {
      this.inLoop = false;
      this.loopPromise = null;
    }
  }

  async pollOnce(): Promise<number> {
    const ops = await this.client.fetchOps(this.lastOpRevision, this.fetchOpsCount);
    let maxRevision = this.lastOpRevision;

    for (const op of ops) {
      if (op.revision <= this.lastOpRevision) {
        continue;
      }
      if (op.revision > maxRevision) {
        maxRevision = op.revision;
      }
      try {
        await this.handleOperation(op);
      } catch (err) {
        this.errorsCount++;
        this.deps.auditLogsRepo?.record({
          category: 'session',
          event: 'op_handle_error',
          targetId: this.session.uuid,
          summary: `Operation ${op.revision} handling error on ${this.session.uuid}`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
    }

    if (maxRevision > this.lastOpRevision) {
      this.emitDebug('poll_revision_advanced', {
        previousRevision: this.lastOpRevision,
        nextRevision: maxRevision,
        opsCount: ops.length,
      });
      this.lastOpRevision = maxRevision;
      this.deps.sessionsRepo.updateLastOpRevision(this.session.uuid, maxRevision);
      this.session = {
        ...this.session,
        last_op_revision: maxRevision,
      };
    }

    return ops.length;
  }

  async handleOperation(op: LineOperation): Promise<boolean> {
    const opType = normalizeOpType(op.type);
    if (opType === null) {
      return false;
    }
    this.opsProcessed++;

    if (this.session.type === 'bot') {
      if (
        opType === LineOpType.NOTIFIED_INVITE_INTO_CHAT ||
        opType === LineOpType.NOTIFIED_INVITE_INTO_GROUP
      ) {
        await this.handleGroupInvite(op);
        return true;
      }
      if (opType !== LineOpType.RECEIVE_MESSAGE) {
        return false;
      }
    } else {
      if (
        opType === LineOpType.SEND_MESSAGE_RECEIPT ||
        opType === LineOpType.RECEIVE_MESSAGE_RECEIPT ||
        opType === LineOpType.SEND_CONTENT_RECEIPT
      ) {
        return true;
      }
      if (opType !== LineOpType.RECEIVE_MESSAGE && opType !== LineOpType.SEND_MESSAGE) {
        return false;
      }
    }

    const msg = op.message;
    if (!msg) {
      return false;
    }

    if (msg.id && this.isRecentlySentMessage(msg.id)) {
      return false;
    }

    if (typeof msg.text !== 'string' || !msg.text.startsWith('/')) {
      return false;
    }

    const chatMid = resolveChatMid(opType, msg);
    if (!chatMid) {
      return false;
    }
    const senderMid = msg.from ?? '';

    const groupAllowed = this.floodLimiter.consume(`g:${chatMid}`);
    const senderAllowed = senderMid ? this.floodLimiter.consume(`s:${senderMid}`) : true;
    if (!groupAllowed || !senderAllowed) {
      this.floodDropped++;
      return false;
    }

    const latestSession = this.deps.sessionsRepo.getSession(this.session.uuid) ?? this.session;
    this.session = latestSession;
    if (latestSession.status !== 'active') {
      return false;
    }

    const handled = await this.deps.commandHandler.handleCommand({
      client: this.client,
      session: latestSession,
      chatMid,
      senderMid,
      text: msg.text,
      throttler: this.sendThrottler,
      recordSentMessageId: (id) => this.recordSentMessageId(id),
    });

    if (this.debug) {
      this.emitDebug(handled ? 'command_handled' : 'command_ignored', {
        revision: op.revision,
        opType,
        chatMid,
        senderMid,
        command: msg.text.split(/\s+/)[0],
      });
    }

    if (handled) {
      this.commandsHandled++;
    }
    return handled;
  }

  private async handleGroupInvite(op: LineOperation): Promise<void> {
    const chatMid = op.param1;
    if (!chatMid) {
      return;
    }

    await this.client.acceptChatInvitation(chatMid);

    const latestSession = this.deps.sessionsRepo.getSession(this.session.uuid) ?? this.session;
    this.session = latestSession;
    const groupId = latestSession.group_id;
    if (!groupId) {
      return;
    }

    const existingByLine = this.deps.groupsRepo.getGroupByLineGid(chatMid);
    if (existingByLine && existingByLine.group_id !== groupId) {
      this.deps.auditLogsRepo?.record({
        category: 'session',
        event: 'group_bind_conflict',
        targetId: groupId,
        summary: `Auto-bind skipped: LINE room ${chatMid} already belongs to group ${existingByLine.group_id}`,
        meta: {
          groupId,
          existingGroupId: existingByLine.group_id,
          lineGid: chatMid,
          sessionUuid: latestSession.uuid,
        },
      });
      return;
    }

    const group = this.deps.groupsRepo.getGroup(groupId);
    if (!group || group.line_gid !== null) {
      return;
    }

    try {
      this.deps.groupsRepo.bindLineGid(groupId, chatMid);
      this.deps.responderCache.invalidateGroup(groupId);
      this.deps.auditLogsRepo?.record({
        category: 'session',
        event: 'group_auto_bound',
        targetId: groupId,
        summary: `Auto-bound group ${groupId} to LINE room ${chatMid} on invite`,
        meta: {
          groupId,
          lineGid: chatMid,
          sessionUuid: latestSession.uuid,
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        this.deps.auditLogsRepo?.record({
          category: 'session',
          event: 'group_bind_conflict',
          targetId: groupId,
          summary: `UNIQUE constraint conflict auto-binding ${chatMid} to ${groupId}`,
        });
        return;
      }
      throw err;
    }
  }

  getMetrics(): RunnerMetrics {
    return {
      uuid: this.session.uuid,
      groupId: this.session.group_id,
      type: this.session.type,
      running: !this.stopped,
      lastOpRevision: this.lastOpRevision,
      consecutiveErrors: this.consecutiveErrors,
      opsProcessed: this.opsProcessed,
      commandsHandled: this.commandsHandled,
      floodDropped: this.floodDropped,
      errorsCount: this.errorsCount,
    };
  }
}
