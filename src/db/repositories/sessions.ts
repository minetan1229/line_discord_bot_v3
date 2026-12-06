import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../database.js';
import type {
  BotType,
  PausedReason,
  SessionDevice,
  SessionPurpose,
  SessionRecord,
  SessionStatus,
} from '../types.js';
import { AUTOCOMPLETE_LIMIT, buildContainsLikePattern } from './shared.js';

export interface CreateSessionInput {
  uuid?: string;
  mid?: string | null;
  displayName: string;
  authTokenEnc?: string | null;
  passwordEnc?: string | null;
  purpose: SessionPurpose;
  type: BotType;
  device: SessionDevice;
  status: SessionStatus;
  pausedReason?: PausedReason | null;
  reservedUntil?: number | null;
  ownerDiscordId?: string | null;
  groupId?: string | null;
  priority?: number;
  lastOpRevision?: number;
  loginCount?: number;
  lastLoginAt?: number | null;
  createdAt?: number;
}

export type SessionListOptions = (
  | { isAdmin: true; ownerDiscordId?: string }
  | { isAdmin: false; ownerDiscordId: string }
) & {
  groupId?: string | null;
  botPoolOnly?: boolean;
  purpose?: SessionPurpose;
  status?: SessionStatus;
};

export interface MoveSessionExtra {
  purpose?: SessionPurpose;
  device?: SessionDevice;
  status?: SessionStatus;
  ownerDiscordId?: string | null;
}

export type SessionAutocompleteScope =
  | { isAdmin: true }
  | { isAdmin: false; ownerDiscordId: string };

const SESSION_COLUMNS = `
  uuid, mid, display_name, auth_token_enc, password_enc,
  purpose, type, device, status, paused_reason, reserved_until,
  owner_discord_id, group_id, priority, last_op_revision,
  login_count, last_login_at, created_at
`;

export class SessionsRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  createSession(input: CreateSessionInput): SessionRecord {
    const uuid = input.uuid ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();

    this.db
      .prepare(
        `INSERT INTO sessions (
           uuid, mid, display_name, auth_token_enc, password_enc,
           purpose, type, device, status, paused_reason, reserved_until,
           owner_discord_id, group_id, priority, last_op_revision,
           login_count, last_login_at, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        uuid,
        input.mid ?? null,
        input.displayName,
        input.authTokenEnc ?? null,
        input.passwordEnc ?? null,
        input.purpose,
        input.type,
        input.device,
        input.status,
        input.pausedReason ?? null,
        input.reservedUntil ?? null,
        input.ownerDiscordId ?? null,
        input.groupId ?? null,
        input.priority ?? 100,
        input.lastOpRevision ?? 0,
        input.loginCount ?? 0,
        input.lastLoginAt ?? null,
        createdAt
      );

    const created = this.getSession(uuid);
    if (!created) {
      throw new Error(`Failed to load created session ${uuid}`);
    }
    return created;
  }

  getSession(uuid: string): SessionRecord | null {
    const row = this.db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions WHERE uuid = ?`)
      .get(uuid) as SessionRecord | undefined;
    return row ?? null;
  }

  listSessions(options: SessionListOptions): SessionRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (!options.isAdmin) {
      clauses.push('owner_discord_id = ?');
      params.push(options.ownerDiscordId);
    } else if (options.ownerDiscordId !== undefined) {
      clauses.push('owner_discord_id = ?');
      params.push(options.ownerDiscordId);
    }

    if (options.botPoolOnly) {
      clauses.push('group_id IS NULL');
    } else if (options.groupId !== undefined) {
      if (options.groupId === null) {
        clauses.push('group_id IS NULL');
      } else {
        clauses.push('group_id = ?');
        params.push(options.groupId);
      }
    }

    if (options.purpose !== undefined) {
      clauses.push('purpose = ?');
      params.push(options.purpose);
    }

    if (options.status !== undefined) {
      clauses.push('status = ?');
      params.push(options.status);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    return this.db
      .prepare(`SELECT ${SESSION_COLUMNS} FROM sessions ${whereClause} ORDER BY priority ASC, created_at ASC`)
      .all(...params) as SessionRecord[];
  }

  updateSessionStatus(
    uuid: string,
    status: SessionStatus,
    pausedReason: PausedReason | null = null
  ): boolean {
    const resolvedPause = status === 'sleep' ? pausedReason : null;
    const resolvedReserved = status === 'reserved' ? undefined : null;

    if (resolvedReserved === undefined) {
      const info = this.db
        .prepare('UPDATE sessions SET status = ?, paused_reason = ? WHERE uuid = ?')
        .run(status, resolvedPause, uuid);
      return info.changes > 0;
    }

    const info = this.db
      .prepare('UPDATE sessions SET status = ?, paused_reason = ?, reserved_until = NULL WHERE uuid = ?')
      .run(status, resolvedPause, uuid);
    return info.changes > 0;
  }

  updateLastOpRevision(uuid: string, revision: number): boolean {
    const info = this.db
      .prepare('UPDATE sessions SET last_op_revision = ? WHERE uuid = ?')
      .run(revision, uuid);
    return info.changes > 0;
  }

  moveSessionGroup(
    uuid: string,
    groupId: string | null,
    priority?: number,
    extra?: MoveSessionExtra
  ): boolean {
    const sets: string[] = ['group_id = ?'];
    const params: unknown[] = [groupId];

    if (priority !== undefined) {
      sets.push('priority = ?');
      params.push(priority);
    }
    if (extra?.purpose !== undefined) {
      sets.push('purpose = ?');
      params.push(extra.purpose);
    }
    if (extra?.device !== undefined) {
      sets.push('device = ?');
      params.push(extra.device);
    }
    if (extra?.status !== undefined) {
      sets.push('status = ?');
      params.push(extra.status);
    }
    if (extra && 'ownerDiscordId' in extra) {
      sets.push('owner_discord_id = ?');
      params.push(extra.ownerDiscordId ?? null);
    }

    params.push(uuid);
    const info = this.db
      .prepare(`UPDATE sessions SET ${sets.join(', ')} WHERE uuid = ?`)
      .run(...params);
    return info.changes > 0;
  }

  deleteSession(uuid: string): boolean {
    const info = this.db.prepare('DELETE FROM sessions WHERE uuid = ?').run(uuid);
    return info.changes > 0;
  }

  findActiveResponder(groupId: string): SessionRecord | null {
    const row = this.db
      .prepare(
        `SELECT ${SESSION_COLUMNS}
         FROM sessions
         WHERE group_id = ? AND status = 'active'
         ORDER BY priority ASC, created_at ASC
         LIMIT 1`
      )
      .get(groupId) as SessionRecord | undefined;
    return row ?? null;
  }

  countActiveInGroup(groupId: string): number {
    const row = this.db
      .prepare("SELECT COUNT(*) AS cnt FROM sessions WHERE group_id = ? AND status = 'active'")
      .get(groupId) as { cnt: number };
    return row.cnt;
  }

  countAvailableStock(): number {
    const row = this.db
      .prepare(
        `SELECT COUNT(*) AS cnt
         FROM sessions
         WHERE group_id IS NULL
           AND purpose = 'stock'
           AND status = 'stock'
           AND owner_discord_id IS NULL`
      )
      .get() as { cnt: number };
    return row.cnt;
  }

  reserveStockSession(reservedUntil: number): SessionRecord | null {
    const reserveTx = this.db.transaction((until: number): SessionRecord | null => {
      const candidate = this.db
        .prepare(
          `SELECT uuid
           FROM sessions
           WHERE group_id IS NULL
             AND purpose = 'stock'
             AND status = 'stock'
             AND owner_discord_id IS NULL
           ORDER BY created_at ASC
           LIMIT 1`
        )
        .get() as { uuid: string } | undefined;

      if (!candidate) {
        return null;
      }

      const info = this.db
        .prepare(
          `UPDATE sessions
           SET status = 'reserved', reserved_until = ?
           WHERE uuid = ? AND status = 'stock'`
        )
        .run(until, candidate.uuid);

      if (info.changes === 0) {
        return null;
      }
      return this.getSession(candidate.uuid);
    }).immediate;

    return reserveTx(reservedUntil);
  }

  releaseExpiredReservations(now: number = Date.now()): number {
    const info = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'stock', reserved_until = NULL
         WHERE status = 'reserved'
           AND reserved_until IS NOT NULL
           AND reserved_until <= ?`
      )
      .run(now);
    return info.changes;
  }

  markSessionSold(uuid: string): boolean {
    const info = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'sold', reserved_until = NULL, paused_reason = NULL
         WHERE uuid = ?`
      )
      .run(uuid);
    return info.changes > 0;
  }

  markSessionFailedState(uuid: string, state: 'ban' | 'expired'): boolean {
    const info = this.db
      .prepare(
        `UPDATE sessions
         SET status = ?, reserved_until = NULL, paused_reason = NULL
         WHERE uuid = ?`
      )
      .run(state, uuid);
    return info.changes > 0;
  }

  pauseActiveByGroupForBilling(groupId: string): number {
    const info = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'sleep', paused_reason = 'billing'
         WHERE group_id = ? AND status = 'active'`
      )
      .run(groupId);
    return info.changes;
  }

  resumeBillingPausedByGroup(groupId: string): number {
    const info = this.db
      .prepare(
        `UPDATE sessions
         SET status = 'active', paused_reason = NULL
         WHERE group_id = ? AND status = 'sleep' AND paused_reason = 'billing'`
      )
      .run(groupId);
    return info.changes;
  }

  autocompleteSessions(query: string, scope: SessionAutocompleteScope): SessionRecord[] {
    const pattern = buildContainsLikePattern(query);
    if (scope.isAdmin) {
      return this.db
        .prepare(
          `SELECT ${SESSION_COLUMNS}
           FROM sessions
           WHERE (uuid LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\' OR COALESCE(mid, '') LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .all(pattern, pattern, pattern, AUTOCOMPLETE_LIMIT) as SessionRecord[];
    }

    return this.db
      .prepare(
        `SELECT ${SESSION_COLUMNS}
         FROM sessions
         WHERE owner_discord_id = ?
           AND (uuid LIKE ? ESCAPE '\\' OR display_name LIKE ? ESCAPE '\\' OR COALESCE(mid, '') LIKE ? ESCAPE '\\')
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(scope.ownerDiscordId, pattern, pattern, pattern, AUTOCOMPLETE_LIMIT) as SessionRecord[];
  }
}
