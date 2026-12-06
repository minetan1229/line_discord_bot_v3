import { randomUUID } from 'node:crypto';
import type { SqliteDatabase } from '../database.js';
import type { SubscriptionRecord, SubscriptionStatus } from '../types.js';
import { AUTOCOMPLETE_LIMIT, buildContainsLikePattern, DAY_MS, THIRTY_DAYS_MS } from './shared.js';

export interface AssignSubscriptionInput {
  subId?: string;
  discordUserId: string;
  groupId?: string | null;
  monthlyPriceJpy: number;
  days?: number;
  status?: SubscriptionStatus;
  now?: number;
}

export interface CreditPaymentResult {
  subscription: SubscriptionRecord;
  blocksAdded: number;
  resumedSessionCount: number;
}

export interface SuspendOverdueResult {
  suspendedSubIds: string[];
  pausedSessionCount: number;
}

const SUB_COLUMNS = `
  sub_id, discord_user_id, group_id, monthly_price_jpy,
  paid_total_jpy, credit_jpy, current_period_end, status,
  created_at, updated_at
`;

export class SubscriptionsRepository {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  assignSubscription(input: AssignSubscriptionInput): SubscriptionRecord {
    const now = input.now ?? Date.now();
    const subId = input.subId ?? randomUUID();
    const days = input.days ?? 30;
    const status = input.status ?? 'active';
    const currentPeriodEnd = now + days * DAY_MS;

    if (input.monthlyPriceJpy <= 0) {
      throw new Error('monthlyPriceJpy must be greater than 0');
    }

    this.db
      .prepare(
        `INSERT INTO subscriptions (
           sub_id, discord_user_id, group_id, monthly_price_jpy,
           paid_total_jpy, credit_jpy, current_period_end, status,
           created_at, updated_at
         ) VALUES (?, ?, ?, ?, 0, 0, ?, ?, ?, ?)`
      )
      .run(
        subId,
        input.discordUserId,
        input.groupId ?? null,
        input.monthlyPriceJpy,
        currentPeriodEnd,
        status,
        now,
        now
      );

    const created = this.getSubscription(subId);
    if (!created) {
      throw new Error(`Failed to load created subscription ${subId}`);
    }
    return created;
  }

  creditPayment(subId: string, amountJpy: number, now: number = Date.now()): CreditPaymentResult {
    if (!Number.isFinite(amountJpy) || amountJpy <= 0) {
      throw new Error('Payment amount must be a positive number');
    }

    const creditTx = this.db.transaction((): CreditPaymentResult => {
      const sub = this.getSubscription(subId);
      if (!sub) {
        throw new Error(`Subscription not found: ${subId}`);
      }
      if (sub.status === 'canceled') {
        throw new Error(`Cannot credit canceled subscription: ${subId}`);
      }

      const newPaidTotal = sub.paid_total_jpy + amountJpy;
      const accumulatedCredit = sub.credit_jpy + amountJpy;
      const blocksAdded = Math.floor(accumulatedCredit / sub.monthly_price_jpy);
      const remainingCredit = accumulatedCredit % sub.monthly_price_jpy;

      let newPeriodEnd = sub.current_period_end;
      let newStatus: SubscriptionStatus = sub.status;
      let resumedSessionCount = 0;

      if (blocksAdded > 0) {
        const extensionMs = blocksAdded * THIRTY_DAYS_MS;
        if (sub.status === 'active') {
          newPeriodEnd = sub.current_period_end + extensionMs;
        } else if (sub.status === 'suspended') {
          newPeriodEnd = now + extensionMs;
          newStatus = 'active';
          if (sub.group_id) {
            const resumeInfo = this.db
              .prepare(
                `UPDATE sessions
                 SET status = 'active', paused_reason = NULL
                 WHERE group_id = ? AND status = 'sleep' AND paused_reason = 'billing'`
              )
              .run(sub.group_id);
            resumedSessionCount = resumeInfo.changes;
          }
        }
      }

      this.db
        .prepare(
          `UPDATE subscriptions
           SET paid_total_jpy = ?,
               credit_jpy = ?,
               current_period_end = ?,
               status = ?,
               updated_at = ?
           WHERE sub_id = ?`
        )
        .run(newPaidTotal, remainingCredit, newPeriodEnd, newStatus, now, subId);

      const updated = this.getSubscription(subId);
      if (!updated) {
        throw new Error(`Failed to reload subscription ${subId}`);
      }

      return {
        subscription: updated,
        blocksAdded,
        resumedSessionCount,
      };
    }).immediate;

    return creditTx();
  }

  suspendOverdueSubscriptions(now: number = Date.now()): SuspendOverdueResult {
    const suspendTx = this.db.transaction((): SuspendOverdueResult => {
      const overdueRows = this.db
        .prepare(
          `SELECT sub_id, group_id
           FROM subscriptions
           WHERE status = 'active' AND current_period_end < ?`
        )
        .all(now) as Array<{ sub_id: string; group_id: string | null }>;

      if (overdueRows.length === 0) {
        return { suspendedSubIds: [], pausedSessionCount: 0 };
      }

      const suspendedSubIds: string[] = [];
      let pausedSessionCount = 0;

      const updateSubStmt = this.db.prepare(
        "UPDATE subscriptions SET status = 'suspended', updated_at = ? WHERE sub_id = ?"
      );
      const pauseSessionsStmt = this.db.prepare(
        `UPDATE sessions
         SET status = 'sleep', paused_reason = 'billing'
         WHERE group_id = ? AND status = 'active'`
      );

      for (const row of overdueRows) {
        updateSubStmt.run(now, row.sub_id);
        suspendedSubIds.push(row.sub_id);
        if (row.group_id) {
          const pauseInfo = pauseSessionsStmt.run(row.group_id);
          pausedSessionCount += pauseInfo.changes;
        }
      }

      return { suspendedSubIds, pausedSessionCount };
    }).immediate;

    return suspendTx();
  }

  setStatus(
    subId: string,
    status: SubscriptionStatus,
    now: number = Date.now(),
    currentPeriodEnd?: number,
  ): SubscriptionRecord | null {
    const info =
      currentPeriodEnd !== undefined
        ? this.db
            .prepare(
              'UPDATE subscriptions SET status = ?, current_period_end = ?, updated_at = ? WHERE sub_id = ?',
            )
            .run(status, currentPeriodEnd, now, subId)
        : this.db
            .prepare('UPDATE subscriptions SET status = ?, updated_at = ? WHERE sub_id = ?')
            .run(status, now, subId);
    if (info.changes === 0) {
      return null;
    }
    return this.getSubscription(subId);
  }

  getSubscription(subId: string): SubscriptionRecord | null {
    const row = this.db
      .prepare(`SELECT ${SUB_COLUMNS} FROM subscriptions WHERE sub_id = ?`)
      .get(subId) as SubscriptionRecord | undefined;
    return row ?? null;
  }

  listByUser(discordUserId: string): SubscriptionRecord[] {
    return this.db
      .prepare(`SELECT ${SUB_COLUMNS} FROM subscriptions WHERE discord_user_id = ? ORDER BY created_at DESC`)
      .all(discordUserId) as SubscriptionRecord[];
  }

  listAll(): SubscriptionRecord[] {
    return this.db
      .prepare(`SELECT ${SUB_COLUMNS} FROM subscriptions ORDER BY created_at DESC`)
      .all() as SubscriptionRecord[];
  }

  autocompleteSubscriptions(query: string, discordUserId?: string): SubscriptionRecord[] {
    const pattern = buildContainsLikePattern(query);
    if (discordUserId !== undefined) {
      return this.db
        .prepare(
          `SELECT ${SUB_COLUMNS}
           FROM subscriptions
           WHERE discord_user_id = ?
             AND (sub_id LIKE ? ESCAPE '\\' OR COALESCE(group_id, '') LIKE ? ESCAPE '\\')
           ORDER BY created_at DESC
           LIMIT ?`
        )
        .all(discordUserId, pattern, pattern, AUTOCOMPLETE_LIMIT) as SubscriptionRecord[];
    }

    return this.db
      .prepare(
        `SELECT ${SUB_COLUMNS}
         FROM subscriptions
         WHERE sub_id LIKE ? ESCAPE '\\'
            OR discord_user_id LIKE ? ESCAPE '\\'
            OR COALESCE(group_id, '') LIKE ? ESCAPE '\\'
         ORDER BY created_at DESC
         LIMIT ?`
      )
      .all(pattern, pattern, pattern, AUTOCOMPLETE_LIMIT) as SubscriptionRecord[];
  }
}
