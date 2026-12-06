import type { SqliteDatabase } from '../database.js';
import type { PermissionRole, UserPermissionRecord } from '../types.js';

export interface GrantPermissionInput {
  discordUserId: string;
  role: PermissionRole;
  maxGroups?: number;
  expiresAt?: number | null;
  grantedBy?: string | null;
  now?: number;
}

export class PermissionsRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  claimInitialAdmin(discordUserId: string, now: number = Date.now()): boolean {
    if (!discordUserId || discordUserId.trim().length === 0) {
      throw new Error('discordUserId is required to claim initial admin');
    }
    const claimTx = this.db.transaction((userId: string, ts: number): boolean => {
      const countRow = this.db
        .prepare("SELECT COUNT(*) AS cnt FROM user_permissions WHERE role = 'admin'")
        .get() as { cnt: number };
      if (countRow.cnt > 0) {
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO user_permissions (discord_user_id, role, max_groups, expires_at, granted_by, updated_at)
           VALUES (?, 'admin', 0, NULL, 'setup', ?)
           ON CONFLICT(discord_user_id) DO UPDATE SET
             role = 'admin',
             max_groups = 0,
             expires_at = NULL,
             granted_by = 'setup',
             updated_at = excluded.updated_at`
        )
        .run(userId, ts);
      return true;
    }).immediate;

    return claimTx(discordUserId.trim(), now);
  }

  seedInitialAdmin(discordUserId: string | null | undefined, now: number = Date.now()): boolean {
    if (!discordUserId || discordUserId.trim().length === 0) {
      return false;
    }
    return this.claimInitialAdmin(discordUserId.trim(), now);
  }

  grantPermission(input: GrantPermissionInput): UserPermissionRecord {
    const now = input.now ?? Date.now();
    const maxGroups = input.maxGroups ?? 0;
    const expiresAt = input.expiresAt ?? null;
    const grantedBy = input.grantedBy ?? null;

    this.db
      .prepare(
        `INSERT INTO user_permissions (discord_user_id, role, max_groups, expires_at, granted_by, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(discord_user_id) DO UPDATE SET
           role = excluded.role,
           max_groups = excluded.max_groups,
           expires_at = excluded.expires_at,
           granted_by = excluded.granted_by,
           updated_at = excluded.updated_at`
      )
      .run(input.discordUserId, input.role, maxGroups, expiresAt, grantedBy, now);

    const record = this.getPermission(input.discordUserId);
    if (!record) {
      throw new Error(`Failed to persist permission for ${input.discordUserId}`);
    }
    return record;
  }

  revokePermission(discordUserId: string): boolean {
    const info = this.db
      .prepare('DELETE FROM user_permissions WHERE discord_user_id = ?')
      .run(discordUserId);
    return info.changes > 0;
  }

  getPermission(discordUserId: string): UserPermissionRecord | null {
    const row = this.db
      .prepare(
        `SELECT discord_user_id, role, max_groups, expires_at, granted_by, updated_at
         FROM user_permissions
         WHERE discord_user_id = ?`
      )
      .get(discordUserId) as UserPermissionRecord | undefined;
    return row ?? null;
  }

  hasAdmin(): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM user_permissions WHERE role = 'admin' LIMIT 1")
      .get() as { found: number } | undefined;
    return row !== undefined;
  }

  isAdmin(discordUserId: string): boolean {
    const row = this.db
      .prepare("SELECT 1 AS found FROM user_permissions WHERE discord_user_id = ? AND role = 'admin' LIMIT 1")
      .get(discordUserId) as { found: number } | undefined;
    return row !== undefined;
  }

  canManageGroup(discordUserId: string, groupId: string, now: number = Date.now()): boolean {
    if (this.isAdmin(discordUserId)) {
      return true;
    }

    const groupRow = this.db
      .prepare('SELECT owner_discord_id FROM groups WHERE group_id = ?')
      .get(groupId) as { owner_discord_id: string } | undefined;
    if (!groupRow || groupRow.owner_discord_id !== discordUserId) {
      return false;
    }

    const perm = this.getPermission(discordUserId);
    if (perm && perm.role === 'bot_ob' && (perm.expires_at === null || perm.expires_at > now)) {
      return true;
    }

    const activeSub = this.db
      .prepare(
        `SELECT 1 AS found
         FROM subscriptions
         WHERE discord_user_id = ?
           AND group_id = ?
           AND status = 'active'
           AND current_period_end >= ?
         LIMIT 1`
      )
      .get(discordUserId, groupId, now) as { found: number } | undefined;

    return activeSub !== undefined;
  }
}
