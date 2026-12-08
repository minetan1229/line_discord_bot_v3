import QRCode from 'qrcode';
import { decryptSecret } from '../crypto/index.js';
import {
  AuditLogsRepository,
  type OrderRecord,
  OrdersRepository,
  type SessionRecord,
  SessionsRepository,
  type SqliteDatabase,
} from '../db/index.js';
import {
  type ILineClient,
  type ILineClientFactory,
  type LineDebugLogger,
  classifyLineError,
  resolvePinnedDevice,
} from './types.js';

export interface TransferQrPayload {
  orderId: string;
  sessionUuid: string;
  mid: string | null;
  qrBuffer: Buffer;
  qrUrl: string;
  refreshCount: number;
}

export interface TransferCompletedResult {
  orderId: string;
  sessionUuid: string;
  order: OrderRecord | null;
}

export interface TransferRefundPendingResult {
  orderId: string;
  order: OrderRecord;
}

export interface StartTransferOptions {
  orderId: string;
  onQrUpdate: (payload: TransferQrPayload) => Promise<void> | void;
  onCompleted: (result: TransferCompletedResult) => Promise<void> | void;
  onRefundPending: (result: TransferRefundPendingResult) => Promise<void> | void;
  onError?: (error: unknown) => void;
  refreshIntervalMs?: number;
  maxDurationMs?: number;
  maxSwapAttempts?: number;
}

export interface TransferQrServiceDeps {
  db: SqliteDatabase;
  masterKey: Buffer;
  clientFactory: ILineClientFactory;
  ordersRepo?: OrdersRepository;
  sessionsRepo?: SessionsRepository;
  auditLogsRepo?: AuditLogsRepository;
  maxConcurrentTransfers?: number;
  defaultRefreshIntervalMs?: number;
  defaultMaxDurationMs?: number;
  proxyUrl?: string;
  debug?: boolean;
  onDebugLog?: LineDebugLogger;
  generateQrBuffer?: (url: string) => Promise<Buffer>;
  sleep?: (ms: number, signal: AbortSignal) => Promise<void>;
}

class AsyncSemaphore {
  private readonly max: number;
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(max: number) {
    this.max = Math.max(1, max);
  }

  get activeCount(): number {
    return this.active;
  }

  async acquire(): Promise<void> {
    if (this.active < this.max) {
      this.active++;
      return;
    }
    await new Promise<void>((resolve) => {
      this.waiters.push(() => {
        this.active++;
        resolve();
      });
    });
  }

  release(): void {
    if (this.active > 0) {
      this.active--;
    }
    const next = this.waiters.shift();
    if (next) {
      next();
    }
  }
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

async function defaultGenerateQrBuffer(url: string): Promise<Buffer> {
  return QRCode.toBuffer(url, {
    type: 'png',
    width: 320,
    margin: 2,
    errorCorrectionLevel: 'M',
  });
}

interface ActiveTransferHandle {
  abortController: AbortController;
  promise: Promise<void>;
}

export class TransferQrService {
  private readonly masterKey: Buffer;
  private readonly clientFactory: ILineClientFactory;
  private readonly ordersRepo: OrdersRepository;
  private readonly sessionsRepo: SessionsRepository;
  private readonly auditLogsRepo: AuditLogsRepository;
  private readonly semaphore: AsyncSemaphore;
  private readonly defaultRefreshIntervalMs: number;
  private readonly defaultMaxDurationMs: number;
  private readonly proxyUrl?: string;
  private readonly debug: boolean;
  private readonly onDebugLog?: LineDebugLogger;
  private readonly generateQrBuffer: (url: string) => Promise<Buffer>;
  private readonly sleepFn: (ms: number, signal: AbortSignal) => Promise<void>;
  private readonly activeTransfers = new Map<string, ActiveTransferHandle>();

  constructor(deps: TransferQrServiceDeps) {
    this.masterKey = deps.masterKey;
    this.clientFactory = deps.clientFactory;
    this.ordersRepo = deps.ordersRepo ?? new OrdersRepository(deps.db);
    this.sessionsRepo = deps.sessionsRepo ?? new SessionsRepository(deps.db);
    this.auditLogsRepo = deps.auditLogsRepo ?? new AuditLogsRepository(deps.db);
    this.semaphore = new AsyncSemaphore(deps.maxConcurrentTransfers ?? 3);
    this.defaultRefreshIntervalMs = Math.max(100, deps.defaultRefreshIntervalMs ?? 13_000);
    this.defaultMaxDurationMs = Math.max(1000, deps.defaultMaxDurationMs ?? 300_000);
    this.proxyUrl = deps.proxyUrl;
    this.debug = deps.debug ?? false;
    this.onDebugLog = deps.onDebugLog;
    this.generateQrBuffer = deps.generateQrBuffer ?? defaultGenerateQrBuffer;
    this.sleepFn = deps.sleep ?? defaultAbortableSleep;
  }

  getActiveTransferCount(): number {
    return this.activeTransfers.size;
  }

  getOccupiedSlotCount(): number {
    return this.semaphore.activeCount;
  }

  startTransfer(options: StartTransferOptions): Promise<void> {
    const existing = this.activeTransfers.get(options.orderId);
    if (existing) {
      return existing.promise;
    }

    const abortController = new AbortController();
    const promise = this.runWithSemaphore(options, abortController).finally(() => {
      if (this.activeTransfers.get(options.orderId)?.abortController === abortController) {
        this.activeTransfers.delete(options.orderId);
      }
    });

    this.activeTransfers.set(options.orderId, {
      abortController,
      promise,
    });
    return promise;
  }

  async stopTransfer(orderId: string): Promise<boolean> {
    const handle = this.activeTransfers.get(orderId);
    if (!handle) {
      return false;
    }
    handle.abortController.abort();
    await handle.promise;
    return true;
  }

  async stopAll(): Promise<void> {
    const handles = Array.from(this.activeTransfers.values());
    for (const handle of handles) {
      handle.abortController.abort();
    }
    await Promise.allSettled(handles.map((handle) => handle.promise));
  }

  private async runWithSemaphore(
    options: StartTransferOptions,
    abortController: AbortController
  ): Promise<void> {
    await this.semaphore.acquire();
    try {
      if (abortController.signal.aborted) {
        return;
      }
      await this.executeTransfer(options, abortController.signal);
    } finally {
      this.semaphore.release();
    }
  }

  private async connectAndIssueInitialQr(
    session: SessionRecord
  ): Promise<{ client: ILineClient; url: string }> {
    if (!session.auth_token_enc) {
      throw new Error(`NOT_AVAILABLE_SESSION: missing auth_token for stock ${session.uuid}`);
    }
    const authToken = decryptSecret(session.auth_token_enc, this.masterKey);
    const device = resolvePinnedDevice('stock', session.type);
    const client = await this.clientFactory.loginWithAuthToken({
      authToken,
      device,
      proxyUrl: this.proxyUrl,
      debug: this.debug,
    });
    try {
      const qr = await client.requestEasyTransferQr();
      if (this.debug) {
        this.onDebugLog?.('line-transfer-qr', 'initial_qr_issued', {
          sessionUuid: session.uuid,
          sessionId: qr.sessionId ?? null,
        });
      }
      return { client, url: qr.url };
    } catch (err) {
      await client.disconnect().catch((disconnectErr) => {
        this.auditLogsRepo.record({
          category: 'purchase',
          event: 'transfer_disconnect_error',
          targetId: session.uuid,
          summary: `Disconnect error during transfer start for ${session.uuid}`,
          meta: { error: disconnectErr instanceof Error ? disconnectErr.message : String(disconnectErr) },
        });
      });
      throw err;
    }
  }

  private async acquireHealthyStockSession(
    options: StartTransferOptions,
    stopSignal: AbortSignal
  ): Promise<{ client: ILineClient; session: SessionRecord; initialUrl: string } | null> {
    const order = this.ordersRepo.getOrder(options.orderId);
    if (!order) {
      throw new Error(`Order not found: ${options.orderId}`);
    }

    const maxSwapAttempts = Math.max(1, options.maxSwapAttempts ?? 20);
    let currentSession: SessionRecord | null = order.session_uuid
      ? this.sessionsRepo.getSession(order.session_uuid)
      : null;

    for (let attempt = 0; attempt < maxSwapAttempts; attempt++) {
      if (stopSignal.aborted) {
        return null;
      }

      if (!currentSession) {
        const swap = this.ordersRepo.swapBrokenStockForOrder(options.orderId, 'expired');
        if (!swap.newSession) {
          this.auditLogsRepo.record({
            category: 'purchase',
            event: 'transfer_refund_pending',
            targetId: options.orderId,
            summary: `No replacement stock available for order ${options.orderId}; marked refund_pending`,
          });
          await options.onRefundPending({ orderId: options.orderId, order: swap.order });
          return null;
        }
        currentSession = swap.newSession;
      }

      try {
        const { client, url } = await this.connectAndIssueInitialQr(currentSession);
        return { client, session: currentSession, initialUrl: url };
      } catch (err) {
        const errorKind = classifyLineError(err);
        const failedState: 'ban' | 'expired' = errorKind === 'ban' ? 'ban' : 'expired';
        const previousUuid = currentSession.uuid;
        const swap = this.ordersRepo.swapBrokenStockForOrder(options.orderId, failedState);

        this.auditLogsRepo.record({
          category: 'purchase',
          event: 'transfer_stock_swapped',
          targetId: options.orderId,
          summary: `Stock ${previousUuid} failed (${failedState}); swapped to ${swap.newSession?.uuid ?? 'none'}`,
          meta: {
            previousSessionUuid: previousUuid,
            failedState,
            nextSessionUuid: swap.newSession?.uuid ?? null,
            error: err instanceof Error ? err.message : String(err),
          },
        });

        if (!swap.newSession) {
          this.auditLogsRepo.record({
            category: 'purchase',
            event: 'transfer_refund_pending',
            targetId: options.orderId,
            summary: `Stock exhausted for order ${options.orderId}; marked refund_pending`,
          });
          await options.onRefundPending({ orderId: options.orderId, order: swap.order });
          return null;
        }
        currentSession = swap.newSession;
      }
    }

    const exhaustedSwap = this.ordersRepo.swapBrokenStockForOrder(options.orderId, 'expired');
    if (!exhaustedSwap.newSession) {
      await options.onRefundPending({ orderId: options.orderId, order: exhaustedSwap.order });
    }
    return null;
  }

  private async executeTransfer(
    options: StartTransferOptions,
    stopSignal: AbortSignal
  ): Promise<void> {
    const acquired = await this.acquireHealthyStockSession(options, stopSignal);
    if (!acquired) {
      return;
    }

    const { client, session, initialUrl } = acquired;
    const refreshIntervalMs = options.refreshIntervalMs ?? this.defaultRefreshIntervalMs;
    const maxDurationMs = options.maxDurationMs ?? this.defaultMaxDurationMs;
    const startedAt = Date.now();

    const loopAbort = new AbortController();
    const onStop = () => loopAbort.abort();
    stopSignal.addEventListener('abort', onStop, { once: true });

    let serverDisconnected = false;
    const unsubDisconnect = client.onDisconnect
      ? client.onDisconnect(() => {
          serverDisconnected = true;
          loopAbort.abort();
        })
      : null;

    let refreshCount = 1;
    let completed = false;

    try {
      const initialBuffer = await this.generateQrBuffer(initialUrl);
      if (!stopSignal.aborted && !serverDisconnected) {
        await options.onQrUpdate({
          orderId: options.orderId,
          sessionUuid: session.uuid,
          mid: session.mid ?? client.mid,
          qrBuffer: initialBuffer,
          qrUrl: initialUrl,
          refreshCount,
        });
      }

      while (!stopSignal.aborted && !serverDisconnected) {
        if (Date.now() - startedAt >= maxDurationMs) {
          break;
        }

        await this.sleepFn(refreshIntervalMs, loopAbort.signal);
        if (stopSignal.aborted) {
          break;
        }
        if (serverDisconnected) {
          completed = true;
          break;
        }

        try {
          const nextQr = await client.requestEasyTransferQr();
          refreshCount++;
          const qrBuffer = await this.generateQrBuffer(nextQr.url);
          if (stopSignal.aborted || serverDisconnected) {
            if (serverDisconnected) {
              completed = true;
            }
            break;
          }
          await options.onQrUpdate({
            orderId: options.orderId,
            sessionUuid: session.uuid,
            mid: session.mid ?? client.mid,
            qrBuffer,
            qrUrl: nextQr.url,
            refreshCount,
          });
        } catch (err) {
          if (serverDisconnected) {
            completed = true;
            break;
          }
          const kind = classifyLineError(err);
          if (kind === 'expired' || kind === 'ban') {
            completed = true;
            break;
          }
          options.onError?.(err);
        }
      }

      if (serverDisconnected) {
        completed = true;
      }

      if (completed && !stopSignal.aborted) {
        const completedOrder = this.ordersRepo.completeOrder(options.orderId);
        this.auditLogsRepo.record({
          category: 'purchase',
          event: 'transfer_completed',
          targetId: options.orderId,
          summary: `Transfer completed for order ${options.orderId} (session ${session.uuid} marked sold)`,
          meta: {
            orderId: options.orderId,
            sessionUuid: session.uuid,
            refreshCount,
          },
        });
        await options.onCompleted({
          orderId: options.orderId,
          sessionUuid: session.uuid,
          order: completedOrder,
        });
      }
    } finally {
      stopSignal.removeEventListener('abort', onStop);
      unsubDisconnect?.();
      await client.disconnect().catch((disconnectErr) => {
        options.onError?.(disconnectErr);
      });
    }
  }
}
