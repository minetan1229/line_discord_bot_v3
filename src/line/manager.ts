import { randomBytes } from 'node:crypto';
import { decryptSecret, encryptSecret } from '../crypto/index.js';
import {
  AuditLogsRepository,
  GroupsRepository,
  type PausedReason,
  type SessionRecord,
  SessionsRepository,
  type SqliteDatabase,
} from '../db/index.js';
import { LineCommandHandler } from './commands.js';
import { TokenBucketLimiter } from './rateLimit.js';
import { ResponderCache } from './responder.js';
import { SessionRunner, type SessionRunnerConfig } from './runner.js';
import {
  type ILineClient,
  type ILineClientFactory,
  type LineDebugLogger,
  type LoginWithEmailSessionOptions,
  type LoginWithQrSessionOptions,
  type LoginWithTokenSessionOptions,
  type SessionManagerMetrics,
  classifyLineError,
  resolvePinnedDevice,
} from './types.js';

export interface SessionManagerDeps {
  db: SqliteDatabase;
  masterKey: Buffer;
  clientFactory: ILineClientFactory;
  sessionsRepo?: SessionsRepository;
  groupsRepo?: GroupsRepository;
  auditLogsRepo?: AuditLogsRepository;
  responderCache?: ResponderCache;
  commandHandler?: LineCommandHandler;
  floodLimiter?: TokenBucketLimiter;
  proxyUrl?: string;
  runnerConfig?: SessionRunnerConfig;
  debug?: boolean;
  onDebugLog?: LineDebugLogger;
}

export class SessionManager {
  private readonly db: SqliteDatabase;
  private readonly masterKey: Buffer;
  private readonly clientFactory: ILineClientFactory;
  private readonly sessionsRepo: SessionsRepository;
  private readonly groupsRepo: GroupsRepository;
  private readonly auditLogsRepo: AuditLogsRepository;
  private readonly responderCache: ResponderCache;
  private readonly commandHandler: LineCommandHandler;
  private readonly floodLimiter: TokenBucketLimiter;
  private readonly proxyUrl?: string;
  private readonly runnerConfig?: SessionRunnerConfig;
  private readonly debug: boolean;
  private readonly onDebugLog?: LineDebugLogger;
  private readonly runners = new Map<string, SessionRunner>();

  constructor(deps: SessionManagerDeps) {
    this.db = deps.db;
    this.masterKey = deps.masterKey;
    this.clientFactory = deps.clientFactory;
    this.sessionsRepo = deps.sessionsRepo ?? new SessionsRepository(deps.db);
    this.groupsRepo = deps.groupsRepo ?? new GroupsRepository(deps.db);
    this.auditLogsRepo = deps.auditLogsRepo ?? new AuditLogsRepository(deps.db);
    this.responderCache = deps.responderCache ?? new ResponderCache(this.sessionsRepo);
    this.commandHandler =
      deps.commandHandler ??
      new LineCommandHandler({
        groupsRepo: this.groupsRepo,
        sessionsRepo: this.sessionsRepo,
        responderCache: this.responderCache,
        auditLogsRepo: this.auditLogsRepo,
      });
    this.floodLimiter =
      deps.floodLimiter ??
      new TokenBucketLimiter({
        capacity: 5,
        refillPerSec: 1,
        entryTtlMs: 60_000,
      });
    this.proxyUrl = deps.proxyUrl;
    this.debug = deps.debug ?? deps.runnerConfig?.debug ?? false;
    this.onDebugLog = deps.onDebugLog ?? deps.runnerConfig?.onDebugLog;
    this.runnerConfig = {
      ...deps.runnerConfig,
      debug: this.debug,
      onDebugLog: this.onDebugLog,
    };
  }

  getResponderCache(): ResponderCache {
    return this.responderCache;
  }

  invalidateResponderCache(groupId?: string | null): void {
    if (groupId) {
      this.responderCache.invalidateGroup(groupId);
    } else {
      this.responderCache.invalidateAll();
    }
  }

  async startAllActive(): Promise<{ started: string[]; failed: string[] }> {
    const activeManaged = this.sessionsRepo.listSessions({
      isAdmin: true,
      purpose: 'managed',
      status: 'active',
    });

    const started: string[] = [];
    const failed: string[] = [];

    for (const session of activeManaged) {
      const ok = await this.startSession(session.uuid);
      if (ok) {
        started.push(session.uuid);
      } else {
        failed.push(session.uuid);
      }
    }

    this.auditLogsRepo.record({
      category: 'startup',
      event: 'line_sessions_started',
      summary: `Started ${started.length} managed LINE sessions (${failed.length} failed)`,
      meta: { startedCount: started.length, failedCount: failed.length },
    });

    return { started, failed };
  }

  async startSession(uuid: string): Promise<boolean> {
    if (this.runners.has(uuid)) {
      return true;
    }
    const session = this.sessionsRepo.getSession(uuid);
    if (!session || session.purpose !== 'managed' || session.status !== 'active') {
      return false;
    }
    if (!session.auth_token_enc) {
      return false;
    }

    let authToken: string;
    try {
      authToken = decryptSecret(session.auth_token_enc, this.masterKey);
    } catch (err) {
      this.auditLogsRepo.record({
        category: 'session',
        event: 'session_decrypt_failed',
        targetId: uuid,
        summary: `Failed to decrypt auth token for session ${uuid}`,
        meta: { error: err instanceof Error ? err.message : String(err) },
      });
      return false;
    }

    const device = resolvePinnedDevice(session.purpose, session.type);
    try {
      const client = await this.clientFactory.loginWithAuthToken({
        authToken,
        device,
        proxyUrl: this.proxyUrl,
        debug: this.debug,
      });
      this.updateLoginTimestamps(uuid, client);
      const latestSession = this.sessionsRepo.getSession(uuid) ?? session;
      this.launchRunner(latestSession, client);
      this.responderCache.invalidateGroup(latestSession.group_id);
      return true;
    } catch (err) {
      const kind = classifyLineError(err);
      if (kind === 'ban' || kind === 'expired') {
        this.sessionsRepo.markSessionFailedState(uuid, kind);
        this.responderCache.invalidateGroup(session.group_id);
        this.auditLogsRepo.record({
          category: 'session',
          event: `session_${kind}`,
          targetId: uuid,
          summary: `Session ${uuid} failed startup login (${kind})`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      } else {
        this.auditLogsRepo.record({
          category: 'session',
          event: 'session_start_transient_error',
          targetId: uuid,
          summary: `Transient error starting session ${uuid}`,
          meta: { error: err instanceof Error ? err.message : String(err) },
        });
      }
      return false;
    }
  }

  async stopSession(uuid: string): Promise<boolean> {
    const runner = this.runners.get(uuid);
    if (!runner) {
      return false;
    }
    this.runners.delete(uuid);
    await runner.stop();
    this.responderCache.invalidateGroup(runner.groupId);
    return true;
  }

  async stopAll(): Promise<void> {
    const entries = Array.from(this.runners.entries());
    this.runners.clear();
    await Promise.allSettled(entries.map(([, runner]) => runner.stop()));
    this.responderCache.invalidateAll();
  }

  async pauseSession(uuid: string, reason: PausedReason = 'manual'): Promise<boolean> {
    const session = this.sessionsRepo.getSession(uuid);
    if (!session) {
      return false;
    }
    const updated = this.sessionsRepo.updateSessionStatus(uuid, 'sleep', reason);
    await this.stopSession(uuid);
    this.responderCache.invalidateGroup(session.group_id);
    if (updated) {
      this.auditLogsRepo.record({
        category: 'session',
        event: 'session_paused',
        targetId: uuid,
        summary: `Paused session ${uuid} (${reason})`,
        meta: { groupId: session.group_id, reason },
      });
    }
    return updated;
  }

  async resumeSession(uuid: string): Promise<boolean> {
    const session = this.sessionsRepo.getSession(uuid);
    if (!session) {
      return false;
    }
    const updated = this.sessionsRepo.updateSessionStatus(uuid, 'active', null);
    this.responderCache.invalidateGroup(session.group_id);
    if (!updated) {
      return false;
    }
    this.auditLogsRepo.record({
      category: 'session',
      event: 'session_resumed',
      targetId: uuid,
      summary: `Resumed session ${uuid}`,
      meta: { groupId: session.group_id },
    });
    if (session.purpose === 'managed') {
      await this.startSession(uuid);
    }
    return true;
  }

  async pauseGroupForBilling(groupId: string): Promise<number> {
    const changed = this.sessionsRepo.pauseActiveByGroupForBilling(groupId);
    const toStop = Array.from(this.runners.values()).filter((runner) => runner.groupId === groupId);
    await Promise.allSettled(toStop.map((runner) => this.stopSession(runner.uuid)));
    this.responderCache.invalidateGroup(groupId);
    this.auditLogsRepo.record({
      category: 'subscription',
      event: 'group_paused_billing',
      targetId: groupId,
      summary: `Paused ${changed} active sessions in group ${groupId} for billing`,
      meta: { groupId, pausedCount: changed },
    });
    return changed;
  }

  async resumeGroupBilling(groupId: string): Promise<number> {
    const resumed = this.sessionsRepo.resumeBillingPausedByGroup(groupId);
    this.responderCache.invalidateGroup(groupId);

    const activeSessions = this.sessionsRepo.listSessions({
      isAdmin: true,
      groupId,
      purpose: 'managed',
      status: 'active',
    });
    for (const session of activeSessions) {
      if (!this.runners.has(session.uuid)) {
        await this.startSession(session.uuid);
      }
    }

    this.auditLogsRepo.record({
      category: 'subscription',
      event: 'group_resumed_billing',
      targetId: groupId,
      summary: `Resumed ${resumed} billing-paused sessions in group ${groupId}`,
      meta: { groupId, resumedCount: resumed },
    });
    return resumed;
  }

  async loginWithToken(options: LoginWithTokenSessionOptions): Promise<SessionRecord> {
    const purpose = options.purpose ?? 'managed';
    const device = resolvePinnedDevice(purpose, options.type);
    const client = await this.clientFactory.loginWithAuthToken({
      authToken: options.authToken,
      device,
      proxyUrl: this.proxyUrl,
      debug: this.debug,
    });
    return this.finalizeNewLogin(client, options, options.authToken, null);
  }

  async loginWithQr(options: LoginWithQrSessionOptions): Promise<SessionRecord> {
    const purpose = options.purpose ?? 'managed';
    const device = resolvePinnedDevice(purpose, options.type);
    const client = await this.clientFactory.loginWithQr({
      device,
      onQrUrl: options.onQrUrl,
      onPincode: options.onPincode,
      proxyUrl: this.proxyUrl,
      debug: this.debug,
    });
    return this.finalizeNewLogin(client, options, client.authToken ?? '', null);
  }

  async loginWithEmail(options: LoginWithEmailSessionOptions): Promise<SessionRecord> {
    const purpose = options.purpose ?? 'managed';
    const device = resolvePinnedDevice(purpose, options.type);
    const client = await this.clientFactory.loginWithEmail({
      email: options.email,
      password: options.password,
      device,
      pincode: options.pincode,
      onPincode: options.onPincode,
      proxyUrl: this.proxyUrl,
      debug: this.debug,
    });
    const passwordEnc = encryptSecret(options.password, this.masterKey);
    return this.finalizeNewLogin(client, options, client.authToken ?? '', passwordEnc);
  }

  async logoutSession(uuid: string): Promise<boolean> {
    const session = this.sessionsRepo.getSession(uuid);
    await this.stopSession(uuid);
    const deleted = this.sessionsRepo.deleteSession(uuid);
    this.responderCache.invalidateGroup(session?.group_id);
    if (deleted) {
      this.auditLogsRepo.record({
        category: 'session',
        event: 'session_logged_out',
        targetId: uuid,
        summary: `Logged out and deleted session ${uuid}`,
        meta: { groupId: session?.group_id ?? null },
      });
    }
    return deleted;
  }

  getRunningCount(): number {
    return this.runners.size;
  }

  getRunner(uuid: string): SessionRunner | undefined {
    return this.runners.get(uuid);
  }

  getMetrics(): SessionManagerMetrics {
    const sessions = Array.from(this.runners.values()).map((runner) => runner.getMetrics());
    let totalOpsProcessed = 0;
    let totalCommandsHandled = 0;
    let totalFloodDropped = 0;
    let totalErrors = 0;

    for (const metric of sessions) {
      totalOpsProcessed += metric.opsProcessed;
      totalCommandsHandled += metric.commandsHandled;
      totalFloodDropped += metric.floodDropped;
      totalErrors += metric.errorsCount;
    }

    return {
      runningCount: sessions.length,
      sessions,
      totalOpsProcessed,
      totalCommandsHandled,
      totalFloodDropped,
      totalErrors,
    };
  }

  private async finalizeNewLogin(
    client: ILineClient,
    options: LoginWithTokenSessionOptions | LoginWithQrSessionOptions | LoginWithEmailSessionOptions,
    fallbackToken: string,
    passwordEnc: string | null
  ): Promise<SessionRecord> {
    const purpose = options.purpose ?? 'managed';
    const device = resolvePinnedDevice(purpose, options.type);
    const token = client.authToken ?? fallbackToken;
    const authTokenEnc = token ? encryptSecret(token, this.masterKey) : null;
    const now = Date.now();
    const displayName =
      options.displayName ??
      client.displayName ??
      `hex_${randomBytes(4).toString('hex')}`;

    const record = this.sessionsRepo.createSession({
      mid: client.mid,
      displayName,
      authTokenEnc,
      passwordEnc,
      purpose,
      type: options.type,
      device,
      status: purpose === 'stock' ? 'stock' : 'active',
      ownerDiscordId: purpose === 'stock' ? null : (options.ownerDiscordId ?? null),
      groupId: purpose === 'stock' ? null : (options.groupId ?? null),
      priority: options.priority ?? 100,
      loginCount: 1,
      lastLoginAt: now,
      createdAt: now,
    });

    this.auditLogsRepo.record({
      category: 'session',
      event: 'session_login',
      actorDiscordId: options.ownerDiscordId ?? null,
      targetId: record.uuid,
      summary: `Logged in ${purpose}/${options.type} session ${record.uuid} (${device})`,
      meta: { mid: record.mid, groupId: record.group_id, device },
    });

    if (purpose === 'managed') {
      this.launchRunner(record, client);
      this.responderCache.invalidateGroup(record.group_id);
    } else {
      await client.disconnect();
    }

    return record;
  }

  private updateLoginTimestamps(uuid: string, client: ILineClient): void {
    const now = Date.now();
    const tokenEnc = client.authToken ? encryptSecret(client.authToken, this.masterKey) : undefined;
    if (tokenEnc !== undefined) {
      this.db
        .prepare(
          `UPDATE sessions
           SET mid = COALESCE(?, mid),
               auth_token_enc = ?,
               login_count = login_count + 1,
               last_login_at = ?
           WHERE uuid = ?`
        )
        .run(client.mid, tokenEnc, now, uuid);
    } else {
      this.db
        .prepare(
          `UPDATE sessions
           SET mid = COALESCE(?, mid),
               login_count = login_count + 1,
               last_login_at = ?
           WHERE uuid = ?`
        )
        .run(client.mid, now, uuid);
    }
  }

  private launchRunner(session: SessionRecord, client: ILineClient): SessionRunner {
    const runner = new SessionRunner(session, client, {
      db: this.db,
      sessionsRepo: this.sessionsRepo,
      groupsRepo: this.groupsRepo,
      auditLogsRepo: this.auditLogsRepo,
      masterKey: this.masterKey,
      responderCache: this.responderCache,
      commandHandler: this.commandHandler,
      floodLimiter: this.floodLimiter,
      config: this.runnerConfig,
      onStopped: (stoppedUuid) => {
        if (this.runners.get(stoppedUuid) === runner) {
          this.runners.delete(stoppedUuid);
        }
      },
    });
    this.runners.set(session.uuid, runner);
    runner.start();
    return runner;
  }
}
