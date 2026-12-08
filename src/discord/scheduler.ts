import type {
  AuditLogsRepository,
  SessionsRepository,
  SubscriptionsRepository,
} from '../db/index.js';
import type { SessionManager } from '../line/index.js';

export interface BackgroundSchedulerDeps {
  sessionsRepo: SessionsRepository;
  subscriptionsRepo: SubscriptionsRepository;
  auditLogsRepo: AuditLogsRepository;
  sessionManager: SessionManager;
  reservationSweepIntervalMs?: number;
  subscriptionCheckIntervalMs?: number;
  auditPurgeIntervalMs?: number;
  auditMaxAgeDays?: number;
  now?: () => number;
  onError?: (taskName: string, error: unknown) => void;
}

export class BackgroundScheduler {
  private readonly sessionsRepo: SessionsRepository;
  private readonly subscriptionsRepo: SubscriptionsRepository;
  private readonly auditLogsRepo: AuditLogsRepository;
  private readonly sessionManager: SessionManager;
  private readonly reservationSweepIntervalMs: number;
  private readonly subscriptionCheckIntervalMs: number;
  private readonly auditPurgeIntervalMs: number;
  private readonly auditMaxAgeDays: number;
  private readonly now: () => number;
  private readonly onError?: (taskName: string, error: unknown) => void;
  private timers: Array<ReturnType<typeof setInterval>> = [];

  constructor(deps: BackgroundSchedulerDeps) {
    this.sessionsRepo = deps.sessionsRepo;
    this.subscriptionsRepo = deps.subscriptionsRepo;
    this.auditLogsRepo = deps.auditLogsRepo;
    this.sessionManager = deps.sessionManager;
    this.reservationSweepIntervalMs = deps.reservationSweepIntervalMs ?? 60_000;
    this.subscriptionCheckIntervalMs = deps.subscriptionCheckIntervalMs ?? 300_000;
    this.auditPurgeIntervalMs = deps.auditPurgeIntervalMs ?? 86_400_000;
    this.auditMaxAgeDays = deps.auditMaxAgeDays ?? 90;
    this.now = deps.now ?? (() => Date.now());
    this.onError = deps.onError;
  }

  start(): void {
    if (this.timers.length > 0) {
      return;
    }

    const reservationTimer = setInterval(() => {
      try {
        this.sweepExpiredReservations();
      } catch (err) {
        this.onError?.('sweepExpiredReservations', err);
      }
    }, this.reservationSweepIntervalMs);
    reservationTimer.unref();

    const subscriptionTimer = setInterval(() => {
      void this.checkOverdueSubscriptions().catch((err) => {
        this.onError?.('checkOverdueSubscriptions', err);
      });
    }, this.subscriptionCheckIntervalMs);
    subscriptionTimer.unref();

    if (this.auditMaxAgeDays > 0) {
      const purgeTimer = setInterval(() => {
        try {
          this.purgeOldAuditLogs();
        } catch (err) {
          this.onError?.('purgeOldAuditLogs', err);
        }
      }, this.auditPurgeIntervalMs);
      purgeTimer.unref();
      this.timers = [reservationTimer, subscriptionTimer, purgeTimer];
      return;
    }

    this.timers = [reservationTimer, subscriptionTimer];
  }

  stop(): void {
    for (const timer of this.timers) {
      clearInterval(timer);
    }
    this.timers = [];
  }

  sweepExpiredReservations(): number {
    const released = this.sessionsRepo.releaseExpiredReservations(this.now());
    if (released > 0) {
      this.auditLogsRepo.record({
        category: 'session',
        event: 'expired_reservations_released',
        summary: `Released ${released} expired stock session reservations`,
        meta: { releasedCount: released },
      });
    }
    return released;
  }

  async checkOverdueSubscriptions(): Promise<{
    suspendedSubIds: string[];
    pausedSessionCount: number;
  }> {
    const result = this.subscriptionsRepo.suspendOverdueSubscriptions(this.now());
    if (result.suspendedSubIds.length === 0) {
      return result;
    }

    const pausedGroups = new Set<string>();
    for (const subId of result.suspendedSubIds) {
      const sub = this.subscriptionsRepo.getSubscription(subId);
      if (sub?.group_id && !pausedGroups.has(sub.group_id)) {
        pausedGroups.add(sub.group_id);
        await this.sessionManager.pauseGroupForBilling(sub.group_id);
      }
    }

    this.auditLogsRepo.record({
      category: 'subscription',
      event: 'overdue_subscriptions_suspended',
      summary: `Suspended ${result.suspendedSubIds.length} overdue subscriptions (paused ${result.pausedSessionCount} sessions)`,
      meta: {
        suspendedSubIds: result.suspendedSubIds,
        pausedSessionCount: result.pausedSessionCount,
      },
    });

    return result;
  }

  purgeOldAuditLogs(): number {
    if (this.auditMaxAgeDays <= 0) {
      return 0;
    }
    const deleted = this.auditLogsRepo.purgeOlderThan({
      maxAgeDays: this.auditMaxAgeDays,
      now: this.now(),
    });
    if (deleted > 0) {
      this.auditLogsRepo.record({
        category: 'startup',
        event: 'audit_logs_purged',
        summary: `Purged ${deleted} audit logs older than ${this.auditMaxAgeDays} days`,
        meta: { deletedCount: deleted, maxAgeDays: this.auditMaxAgeDays },
      });
    }
    return deleted;
  }
}
