import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../database.js';
import type { BotType, GroupRecord } from '../types.js';
import { AUTOCOMPLETE_LIMIT, buildContainsLikePattern } from './shared.js';

export interface CreateGroupInput {
  groupId?: string;
  lineGid?: string | null;
  name: string;
  botType: BotType;
  obMid: string;
  ownerDiscordId: string;
  createdAt?: number;
}

export type GroupVisibilityScope =
  | { isAdmin: true; ownerDiscordId?: string }
  | { isAdmin: false; ownerDiscordId: string };

export class GroupsRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  createGroup(input: CreateGroupInput): GroupRecord {
    const groupId = input.groupId ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const lineGid = input.lineGid ?? null;

    this.db
      .prepare(
        `INSERT INTO groups (group_id, line_gid, name, bot_type, ob_mid, owner_discord_id, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(groupId, lineGid, input.name, input.botType, input.obMid, input.ownerDiscordId, createdAt);

    const created = this.getGroup(groupId);
    if (!created) {
      throw new Error(`Failed to load created group ${groupId}`);
    }
    return created;
  }

  getGroup(groupId: string): GroupRecord | null {
    const row = this.db
      .prepare(
        `SELECT group_id, line_gid, name, bot_type, ob_mid, owner_discord_id, created_at
         FROM groups
         WHERE group_id = ?`
      )
      .get(groupId) as GroupRecord | undefined;
    return row ?? null;
  }

  getGroupByLineGid(lineGid: string): GroupRecord | null {
    const row = this.db
      .prepare(
        `SELECT group_id, line_gid, name, bot_type, ob_mid, owner_discord_id, created_at
         FROM groups
         WHERE line_gid = ?`
      )
      .get(lineGid) as GroupRecord | undefined;
    return row ?? null;
  }

  bindLineGid(groupId: string, lineGid: string): GroupRecord | null {
    const info = this.db
      .prepare('UPDATE groups SET line_gid = ? WHERE group_id = ?')
      .run(lineGid, groupId);
    if (info.changes === 0) {
      return null;
    }
    return this.getGroup(groupId);
  }

  listGroups(scope: GroupVisibilityScope): GroupRecord[] {
    if (scope.isAdmin && !scope.ownerDiscordId) {
      return this.db
        .prepare(
          `SELECT group_id, line_gid, name, bot_type, ob_mid, owner_discord_id, created_at
           FROM groups
           ORDER BY created_at ASC`
        )
        .all() as GroupRecord[];
    }
    const ownerId = scope.ownerDiscordId;
    if (!ownerId) {
      return [];
    }
    return this.db
      .prepare(
        `SELECT group_id, line_gid, name, bot_type, ob_mid, owner_discord_id, created_at
         FROM groups
         WHERE owner_discord_id = ?
         ORDER BY created_at ASC`
      )
      .all(ownerId) as GroupRecord[];
  }

  countOwnedGroups(ownerDiscordId: string): number {
    const row = this.db
      .prepare('SELECT COUNT(*) AS cnt FROM groups WHERE owner_discord_id = ?')
      .get(ownerDiscordId) as { cnt: number };
    return row.cnt;
  }

  deleteGroup(groupId: string): boolean {
    const info = this.db.prepare('DELETE FROM groups WHERE group_id = ?').run(groupId);
    return info.changes > 0;
  }

  autocompleteGroups(query: string, scope: GroupVisibilityScope): GroupRecord[] {
    const pattern = buildContainsLikePattern(query);
    if (scope.isAdmin) {
      return this.db
        .prepare(
          `SELECT group_id, line_gid, name, bot_type, ob_mid, owner_discord_id, created_at
           FROM groups
           WHERE (name LIKE ? ESCAPE '\\' OR group_id LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .all(pattern, pattern, AUTOCOMPLETE_LIMIT) as GroupRecord[];
    }

    return this.db
      .prepare(
        `SELECT group_id, line_gid, name, bot_type, ob_mid, owner_discord_id, created_at
         FROM groups
         WHERE owner_discord_id = ?
           AND (name LIKE ? ESCAPE '\\' OR group_id LIKE ? ESCAPE '\\')
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(scope.ownerDiscordId, pattern, pattern, AUTOCOMPLETE_LIMIT) as GroupRecord[];
  }
}
