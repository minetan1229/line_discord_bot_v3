import QRCode from 'qrcode';
import type { PermissionRole } from '../../db/index.js';
import type { DeliveryController } from '../delivery.js';
import type { AsyncSemaphore, CooldownGuard, InFlightLock } from '../guards.js';
import type { PendingLogsDelete } from '../modals.js';
import type { DiscordBotDeps } from '../types.js';

export interface HandlerContext {
  getDeps: () => DiscordBotDeps;
  getDelivery: () => DeliveryController;
  cooldownGuard: CooldownGuard;
  inFlightLock: InFlightLock;
  externalApiSemaphore: AsyncSemaphore;
  pendingLogsDeletes: Map<string, PendingLogsDelete>;
  resolveUserRole: (userId: string) => PermissionRole;
  isAdmin: (userId: string) => boolean;
  generateQrBuffer: (url: string) => Promise<Buffer>;
  assignDiscordRole: (userId: string, roleId: string, action: 'add' | 'remove') => Promise<void>;
  now: () => number;
}

export async function defaultGenerateQrBuffer(url: string): Promise<Buffer> {
  return QRCode.toBuffer(url, {
    type: 'png',
    width: 320,
    margin: 2,
    errorCorrectionLevel: 'M',
  });
}

export function truncateReply(text: string, maxLength: number = 1950): string {
  if (text.length <= maxLength) {
    return text;
  }
  return `${text.slice(0, maxLength - 18)}\n...(省略されました)`;
}

export function formatIso(epochMs: number | null | undefined): string {
  if (epochMs === null || epochMs === undefined) {
    return '無期限';
  }
  return new Date(epochMs).toISOString();
}

export function formatError(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}
