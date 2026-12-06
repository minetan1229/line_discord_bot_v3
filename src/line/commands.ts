import type {
  AuditLogsRepository,
  GroupRecord,
  GroupsRepository,
  SessionRecord,
  SessionsRepository,
} from '../db/index.js';
import type { SendThrottler } from './rateLimit.js';
import {
  type OverflowStrategy,
  type ResponderCache,
  sendFormattedLineResponse,
} from './responder.js';
import type { ILineClient } from './types.js';

export interface CommandContext {
  client: ILineClient;
  session: SessionRecord;
  chatMid: string;
  senderMid: string;
  text: string;
  throttler?: SendThrottler;
  recordSentMessageId?: (messageId: string) => void;
}

export interface LineCommandHandlerDeps {
  groupsRepo: GroupsRepository;
  sessionsRepo: SessionsRepository;
  responderCache: ResponderCache;
  auditLogsRepo?: AuditLogsRepository;
  overflowStrategy?: OverflowStrategy;
  maxSplitChunks?: number;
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

export class LineCommandHandler {
  private readonly groupsRepo: GroupsRepository;
  private readonly sessionsRepo: SessionsRepository;
  private readonly responderCache: ResponderCache;
  private readonly auditLogsRepo?: AuditLogsRepository;
  private readonly overflowStrategy?: OverflowStrategy;
  private readonly maxSplitChunks?: number;

  constructor(deps: LineCommandHandlerDeps) {
    this.groupsRepo = deps.groupsRepo;
    this.sessionsRepo = deps.sessionsRepo;
    this.responderCache = deps.responderCache;
    this.auditLogsRepo = deps.auditLogsRepo;
    this.overflowStrategy = deps.overflowStrategy;
    this.maxSplitChunks = deps.maxSplitChunks;
  }

  async handleCommand(ctx: CommandContext): Promise<boolean> {
    const trimmed = ctx.text.trim();
    if (!trimmed.startsWith('/')) {
      return false;
    }

    const parts = trimmed.split(/\s+/);
    const command = parts[0].toLowerCase();
    const args = parts.slice(1);

    if (command === '/hi') {
      return this.handleHi(ctx);
    }
    if (command === '/bot_number') {
      return this.handleBotNumber(ctx);
    }
    if (command === '/bind') {
      return this.handleBind(ctx, args);
    }
    return false;
  }

  private resolveTargetGroup(chatMid: string, session: SessionRecord): GroupRecord | null {
    const byLineGid = this.groupsRepo.getGroupByLineGid(chatMid);
    if (byLineGid) {
      if (session.group_id !== byLineGid.group_id) {
        return null;
      }
      return byLineGid;
    }

    if (!session.group_id) {
      return null;
    }

    const ownedGroup = this.groupsRepo.getGroup(session.group_id);
    if (!ownedGroup) {
      return null;
    }
    if (ownedGroup.line_gid !== null && ownedGroup.line_gid !== chatMid) {
      return null;
    }
    return ownedGroup;
  }

  private async reply(ctx: CommandContext, body: string): Promise<void> {
    await sendFormattedLineResponse({
      client: ctx.client,
      to: ctx.chatMid,
      body,
      throttler: ctx.throttler,
      recordSentMessageId: ctx.recordSentMessageId,
      overflowStrategy: this.overflowStrategy,
      maxSplitChunks: this.maxSplitChunks,
    });
  }

  private async handleHi(ctx: CommandContext): Promise<boolean> {
    const byLineGid = this.groupsRepo.getGroupByLineGid(ctx.chatMid);
    if (byLineGid) {
      if (ctx.session.group_id !== byLineGid.group_id) {
        return false;
      }
      if (!this.responderCache.isActiveResponder(byLineGid.group_id, ctx.session.uuid)) {
        return false;
      }
    } else if (ctx.session.group_id) {
      const assignedGroup = this.groupsRepo.getGroup(ctx.session.group_id);
      if (assignedGroup && assignedGroup.line_gid !== null && assignedGroup.line_gid !== ctx.chatMid) {
        return false;
      }
      if (!this.responderCache.isActiveResponder(ctx.session.group_id, ctx.session.uuid)) {
        return false;
      }
    }

    await this.reply(ctx, `pong (${ctx.session.type}:${ctx.session.uuid.slice(0, 8)})`);
    return true;
  }

  private async handleBotNumber(ctx: CommandContext): Promise<boolean> {
    const group = this.resolveTargetGroup(ctx.chatMid, ctx.session);
    if (!group) {
      return false;
    }
    if (ctx.senderMid !== group.ob_mid) {
      return false;
    }
    if (!this.responderCache.isActiveResponder(group.group_id, ctx.session.uuid)) {
      return false;
    }

    const activeSessions = this.sessionsRepo.listSessions({
      isAdmin: true,
      groupId: group.group_id,
      status: 'active',
    });
    const rankIndex = activeSessions.findIndex((item) => item.uuid === ctx.session.uuid);
    const rank = rankIndex >= 0 ? rankIndex + 1 : 1;
    const total = activeSessions.length;

    await this.reply(
      ctx,
      `Responder #${rank}/${total} (uuid: ${ctx.session.uuid}, priority: ${ctx.session.priority})`
    );
    return true;
  }

  private async handleBind(ctx: CommandContext, args: string[]): Promise<boolean> {
    const targetGroupId = args[0];
    if (!targetGroupId) {
      return false;
    }

    const targetGroup = this.groupsRepo.getGroup(targetGroupId);
    if (!targetGroup) {
      return false;
    }
    if (ctx.senderMid !== targetGroup.ob_mid) {
      return false;
    }
    if (ctx.session.group_id !== targetGroup.group_id) {
      return false;
    }
    if (!this.responderCache.isActiveResponder(targetGroup.group_id, ctx.session.uuid)) {
      return false;
    }

    const existingByLine = this.groupsRepo.getGroupByLineGid(ctx.chatMid);
    if (existingByLine && existingByLine.group_id !== targetGroup.group_id) {
      this.auditLogsRepo?.record({
        category: 'session',
        event: 'group_bind_conflict',
        targetId: targetGroup.group_id,
        summary: `LINE room ${ctx.chatMid} is already bound to group ${existingByLine.group_id}`,
        meta: {
          requestedGroupId: targetGroup.group_id,
          existingGroupId: existingByLine.group_id,
          lineGid: ctx.chatMid,
        },
      });
      await this.reply(
        ctx,
        `Bind failed: chat ${ctx.chatMid} is already bound to group ${existingByLine.group_id}`
      );
      return true;
    }

    try {
      this.groupsRepo.bindLineGid(targetGroup.group_id, ctx.chatMid);
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        this.auditLogsRepo?.record({
          category: 'session',
          event: 'group_bind_conflict',
          targetId: targetGroup.group_id,
          summary: `UNIQUE constraint conflict binding ${ctx.chatMid} to ${targetGroup.group_id}`,
        });
        await this.reply(ctx, `Bind failed: chat ${ctx.chatMid} is already bound to another group`);
        return true;
      }
      throw err;
    }

    this.responderCache.invalidateGroup(targetGroup.group_id);
    this.auditLogsRepo?.record({
      category: 'session',
      event: 'group_manual_bound',
      targetId: targetGroup.group_id,
      summary: `Bound group ${targetGroup.group_id} to LINE chat ${ctx.chatMid}`,
      meta: {
        groupId: targetGroup.group_id,
        lineGid: ctx.chatMid,
        sessionUuid: ctx.session.uuid,
      },
    });

    await this.reply(
      ctx,
      `Bound group ${targetGroup.group_id} (${targetGroup.name}) to ${ctx.chatMid}`
    );
    return true;
  }
}
