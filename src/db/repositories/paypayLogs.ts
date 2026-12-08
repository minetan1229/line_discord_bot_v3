import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../database.js';
import type { PayPayLogAction, PayPayLogRecord, PayPayLogStatus } from '../types.js';
import { AUTOCOMPLETE_LIMIT, buildContainsLikePattern, DAY_MS } from './shared.js';

export interface RecordPayPayLogInput {
  logId?: string;
  orderId?: string | null;
  action: PayPayLogAction;
  amountJpy: number;
  paypayLink: string;
  targetDiscordId?: string | null;
  actorDiscordId: string;
  status: PayPayLogStatus;
  detail?: string | null;
  createdAt?: number;
}

export interface ListPayPayLogsFilter {
  action?: PayPayLogAction;
  status?: PayPayLogStatus;
  actorDiscordId?: string;
  targetDiscordId?: string;
  orderId?: string;
  limit?: number;
}

export interface DeletePayPayLogsFilter {
  beforeDays?: number;
  now?: number;
}

const LOG_COLUMNS = `
  log_id, order_id, action, amount_jpy, paypay_link,
  target_discord_id, actor_discord_id, status, detail, created_at
`;

export interface PayPayLogsRepositoryOptions {
  onRecord?: (record: PayPayLogRecord) => void;
}

export class PayPayLogsRepository {
  private readonly db: SqliteDatabase;
  private readonly onRecord?: (record: PayPayLogRecord) => void;

  constructor(db: SqliteDatabase, options: PayPayLogsRepositoryOptions = {}) {
    this.db = db;
    this.onRecord = options.onRecord;
  }

  recordLog(input: RecordPayPayLogInput): PayPayLogRecord {
    const logId = input.logId ?? randomUUID();
    const createdAt = input.createdAt ?? Date.now();

    this.db
      .prepare(
        `INSERT INTO paypay_logs (
           log_id, order_id, action, amount_jpy, paypay_link,
           target_discord_id, actor_discord_id, status, detail, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        logId,
        input.orderId ?? null,
        input.action,
        input.amountJpy,
        input.paypayLink,
        input.targetDiscordId ?? null,
        input.actorDiscordId,
        input.status,
        input.detail ?? null,
        createdAt
      );

    const created = this.getLog(logId);
    if (!created) {
      throw new Error(`Failed to load created paypay_log ${logId}`);
    }
    this.onRecord?.(created);
    return created;
  }

  getLog(logId: string): PayPayLogRecord | null {
    const row = this.db
      .prepare(`SELECT ${LOG_COLUMNS} FROM paypay_logs WHERE log_id = ?`)
      .get(logId) as PayPayLogRecord | undefined;
    return row ?? null;
  }

  listLogs(filter: ListPayPayLogsFilter = {}): PayPayLogRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (filter.action !== undefined) {
      clauses.push('action = ?');
      params.push(filter.action);
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.actorDiscordId !== undefined) {
      clauses.push('actor_discord_id = ?');
      params.push(filter.actorDiscordId);
    }
    if (filter.targetDiscordId !== undefined) {
      clauses.push('target_discord_id = ?');
      params.push(filter.targetDiscordId);
    }
    if (filter.orderId !== undefined) {
      clauses.push('order_id = ?');
      params.push(filter.orderId);
    }

    const whereClause = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = filter.limit ?? 50;
    params.push(limit);

    return this.db
      .prepare(`SELECT ${LOG_COLUMNS} FROM paypay_logs ${whereClause} ORDER BY created_at DESC LIMIT ?`)
      .all(...params) as PayPayLogRecord[];
  }

  deleteLogs(filter: DeletePayPayLogsFilter = {}): number {
    if (filter.beforeDays !== undefined) {
      const now = filter.now ?? Date.now();
      const cutoff = now - filter.beforeDays * DAY_MS;
      const info = this.db
        .prepare('DELETE FROM paypay_logs WHERE created_at < ?')
        .run(cutoff);
      return info.changes;
    }

    const info = this.db.prepare('DELETE FROM paypay_logs').run();
    return info.changes;
  }

  autocompleteLogs(query: string): PayPayLogRecord[] {
    const pattern = buildContainsLikePattern(query);
    return this.db
      .prepare(
        `SELECT ${LOG_COLUMNS}
         FROM paypay_logs
         WHERE log_id LIKE ? ESCAPE '\\'
            OR COALESCE(order_id, '') LIKE ? ESCAPE '\\'
            OR paypay_link LIKE ? ESCAPE '\\'
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(pattern, pattern, pattern, AUTOCOMPLETE_LIMIT) as PayPayLogRecord[];
  }
}
