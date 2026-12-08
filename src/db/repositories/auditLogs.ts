import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../database.js';
import type { AuditCategory, AuditLogRecord } from '../types.js';
import { DAY_MS } from './shared.js';

export interface RecordAuditLogInput {
  auditId?: string;
  category: AuditCategory;
  event: string;
  actorDiscordId?: string | null;
  targetId?: string | null;
  summary: string;
  metaJson?: string | null;
  meta?: Record<string, unknown>;
  createdAt?: number;
}

export interface QueryAuditLogsFilter {
  category?: AuditCategory;
  event?: string;
  actorDiscordId?: string;
  targetId?: string;
  limit?: number;
  offset?: number;
}

export interface PurgeAuditLogsOptions {
  maxAgeDays?: number;
  maxRows?: number;
  now?: number;
}

export interface DeleteAuditLogsFilter {
  beforeDays?: number;
  category?: AuditCategory;
  now?: number;
}

const AUDIT_COLUMNS = `
  audit_id, category, event, actor_discord_id,
  target_id, summary, meta_json, created_at
`;

export interface AuditLogsRepositoryOptions {
  onRecord?: (record: AuditLogRecord) => void;
}

export class AuditLogsRepository {
  private readonly db: SqliteDatabase;
  private readonly onRecord?: (record: AuditLogRecord) => void;

  constructor(db: SqliteDatabase, options: AuditLogsRepositoryOptions = {}) {
    this.db = db;
    this.onRecord = options.onRecord;
  }

  record(input: RecordAuditLogInput): AuditLogRecord {
    const auditId = input.auditId ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();
    const metaJson =
      input.metaJson !== undefined
        ? input.metaJson
        : input.meta !== undefined
          ? JSON.stringify(input.meta)
          : null;

    this.db
      .prepare(
        `INSERT INTO audit_logs (
           audit_id, category, event, actor_discord_id,
           target_id, summary, meta_json, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        auditId,
        input.category,
        input.event,
        input.actorDiscordId ?? null,
        input.targetId ?? null,
        input.summary,
        metaJson,
        createdAt
      );

    const created = this.db
      .prepare(`SELECT ${AUDIT_COLUMNS} FROM audit_logs WHERE audit_id = ?`)
      .get(auditId) as AuditLogRecord | undefined;

    if (!created) {
      throw new Error(`Failed to load created audit_log ${auditId}`);
    }
    this.onRecord?.(created);
    return created;
  }

  query(filter: QueryAuditLogsFilter = {}): AuditLogRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.category !== undefined) {
      clauses.push('category = ?');
      params.push(filter.category);
    }
    if (filter.event !== undefined) {
      clauses.push('event = ?');
      params.push(filter.event);
    }
    if (filter.actorDiscordId !== undefined) {
      clauses.push('actor_discord_id = ?');
      params.push(filter.actorDiscordId);
    }
    if (filter.targetId !== undefined) {
      clauses.push('target_id = ?');
      params.push(filter.targetId);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter.limit ?? 50;
    const offset = filter.offset ?? 0;
    params.push(limit, offset);

    return this.db
      .prepare(
        `SELECT ${AUDIT_COLUMNS}
         FROM audit_logs
         ${whereClause}
         ORDER BY created_at DESC, rowid DESC
         LIMIT ? OFFSET ?`
      )
      .all(...params) as AuditLogRecord[];
  }

  purgeOlderThan(options: PurgeAuditLogsOptions = {}): number {
    const maxAgeDays = options.maxAgeDays ?? 90;
    const now = options.now ?? Date.now();
    const cutoff = now - maxAgeDays * DAY_MS;

    const purgeTx = this.db.transaction((): number => {
      let deleted = 0;

      const ageInfo = this.db
        .prepare('DELETE FROM audit_logs WHERE created_at < ?')
        .run(cutoff);
      deleted += ageInfo.changes;

      if (options.maxRows !== undefined && options.maxRows >= 0) {
        const overflowInfo = this.db
          .prepare(
            `DELETE FROM audit_logs
             WHERE audit_id NOT IN (
               SELECT audit_id
               FROM audit_logs
               ORDER BY created_at DESC, rowid DESC
               LIMIT ?
             )`
          )
          .run(options.maxRows);
        deleted += overflowInfo.changes;
      }

      return deleted;
    }).immediate;

    return purgeTx();
  }

  deleteLogs(filter: DeleteAuditLogsFilter = {}): number {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.beforeDays !== undefined) {
      const now = filter.now ?? Date.now();
      const cutoff = now - filter.beforeDays * DAY_MS;
      clauses.push('created_at < ?');
      params.push(cutoff);
    }
    if (filter.category !== undefined) {
      clauses.push('category = ?');
      params.push(filter.category);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const info = this.db
      .prepare(`DELETE FROM audit_logs ${whereClause}`)
      .run(...params);
    return info.changes;
  }
}
