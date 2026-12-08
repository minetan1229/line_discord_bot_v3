import { randomUUID } from 'node:crypto';
import { loadConfig } from '../config/index.js';
import { encryptSecret } from '../crypto/index.js';
import type { SqliteDatabase } from '../db/database.js';
import { AuditLogsRepository } from '../db/repositories/auditLogs.js';
import { SessionsRepository } from '../db/repositories/sessions.js';
import { FivesimClient, extractSmsCode } from './client.js';
import { generateHexDisplayName } from './password.js';
import {
  ANDROID_REGISTRATION_PROFILES,
  buildIpRotationHeaders,
  LineJsRegistrar,
} from './registrar.js';
import {
  FIVESIM_DEFAULT_OPERATOR,
  FIVESIM_DEFAULT_PRODUCT,
  FivesimCooldownError,
  FivesimError,
  FivesimTimeoutError,
  LineRegistrationError,
  type AndroidHeaderProfile,
  type FivesimCombinedStatus,
  type FivesimOrder,
  type IFivesimClient,
  type ILineRegistrar,
  type LineRegistrationResult,
  type LineRegistrationSession,
  type RegisterLineAccountOptions,
  type RegisterLineAccountResult,
} from './types.js';

export interface LineRegistrationResolvedConfig {
  masterKey: Buffer;
  fivesimApiKey: string | null;
  defaultLinePassword: string;
  lineRegisterProxyUrl: string | null;
}

export interface LineRegistrationServiceOptions {
  db: SqliteDatabase;
  env?: NodeJS.ProcessEnv;
  loadDotenv?: boolean;
  configResolver?: () => LineRegistrationResolvedConfig;
  fivesimClientFactory?: (apiKey: string) => IFivesimClient;
  registrar?: ILineRegistrar;
  sessionsRepo?: SessionsRepository;
  auditLogsRepo?: AuditLogsRepository;
  cooldownMs?: number;
  maxConcurrent?: number;
  defaultTimeoutMs?: number;
  defaultPollIntervalMs?: number;
  defaultMaxRetries?: number;
  now?: () => number;
  sleep?: (ms: number) => Promise<void>;
}

const DEFAULT_COOLDOWN_MS = 30_000;
const DEFAULT_MAX_CONCURRENT = 1;
const DEFAULT_TIMEOUT_MS = 120_000;
const DEFAULT_POLL_INTERVAL_MS = 3_000;
const DEFAULT_MAX_RETRIES = 2;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function isRetryableNumberError(error: unknown): boolean {
  return error instanceof LineRegistrationError && error.isRetryableNumber;
}

export function parseProxyPool(proxySpec: string | null | undefined): string[] {
  if (!proxySpec) {
    return [];
  }
  return proxySpec
    .split(/[,\n;\s]+/)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
}

export class LineRegistrationService {
  private readonly db: SqliteDatabase;
  private readonly env?: NodeJS.ProcessEnv;
  private readonly loadDotenv: boolean;
  private readonly configResolver?: () => LineRegistrationResolvedConfig;
  private readonly fivesimClientFactory: (apiKey: string) => IFivesimClient;
  private readonly registrar: ILineRegistrar;
  private readonly sessionsRepo: SessionsRepository;
  private readonly auditLogsRepo: AuditLogsRepository;
  private readonly cooldownMs: number;
  private readonly maxConcurrent: number;
  private readonly defaultTimeoutMs: number;
  private readonly defaultPollIntervalMs: number;
  private readonly defaultMaxRetries: number;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;

  private inFlightCount = 0;
  private lastAttemptStartedAt: number | null = null;
  private rotationCursor = 0;

  constructor(options: LineRegistrationServiceOptions) {
    this.db = options.db;
    this.env = options.env;
    this.loadDotenv = options.loadDotenv ?? false;
    this.configResolver = options.configResolver;
    this.fivesimClientFactory =
      options.fivesimClientFactory ?? ((apiKey: string) => new FivesimClient({ apiKey }));
    this.registrar = options.registrar ?? new LineJsRegistrar();
    this.sessionsRepo = options.sessionsRepo ?? new SessionsRepository(this.db);
    this.auditLogsRepo = options.auditLogsRepo ?? new AuditLogsRepository(this.db);
    this.cooldownMs = options.cooldownMs ?? DEFAULT_COOLDOWN_MS;
    this.maxConcurrent = options.maxConcurrent ?? DEFAULT_MAX_CONCURRENT;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultPollIntervalMs = options.defaultPollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS;
    this.defaultMaxRetries = options.defaultMaxRetries ?? DEFAULT_MAX_RETRIES;
    this.now = options.now ?? (() => Date.now());
    this.sleep = options.sleep ?? defaultSleep;
  }

  resolveConfig(): LineRegistrationResolvedConfig {
    if (this.configResolver) {
      return this.configResolver();
    }
    const cfg = loadConfig({
      db: this.db,
      env: this.env,
      loadDotenv: this.loadDotenv,
    });
    return {
      masterKey: cfg.masterKey,
      fivesimApiKey: cfg.fivesimApiKey,
      defaultLinePassword: cfg.defaultLinePassword,
      lineRegisterProxyUrl: cfg.lineRegisterProxyUrl,
    };
  }

  private createClient(apiKey: string | null): IFivesimClient {
    if (!apiKey || apiKey.trim().length === 0) {
      throw new FivesimError('5sim API key is not configured in DB settings or environment', {
        code: 'MISSING_API_KEY',
        isTransient: false,
      });
    }
    return this.fivesimClientFactory(apiKey.trim());
  }

  async getStatus(
    operator: string = FIVESIM_DEFAULT_OPERATOR,
    product: string = FIVESIM_DEFAULT_PRODUCT,
  ): Promise<FivesimCombinedStatus> {
    const resolved = this.resolveConfig();
    const client = this.createClient(resolved.fivesimApiKey);
    const [balance, hongKong] = await Promise.all([
      client.getBalance(),
      client.getHongKongStatus(operator, product),
    ]);
    return { balance, hongKong };
  }

  private acquireSlot(): void {
    if (this.inFlightCount >= this.maxConcurrent) {
      throw new FivesimCooldownError(
        `Registration concurrency limit (${this.maxConcurrent}) reached`,
        this.cooldownMs,
      );
    }

    const currentTime = this.now();
    if (this.lastAttemptStartedAt !== null && this.cooldownMs > 0) {
      const elapsed = currentTime - this.lastAttemptStartedAt;
      if (elapsed < this.cooldownMs) {
        const retryAfterMs = this.cooldownMs - elapsed;
        throw new FivesimCooldownError(
          `Registration cooldown active; retry in ${retryAfterMs}ms`,
          retryAfterMs,
        );
      }
    }

    this.inFlightCount += 1;
    this.lastAttemptStartedAt = currentTime;
  }

  private async refundBadOrder(
    client: IFivesimClient,
    orderId: number,
    preferBan: boolean,
  ): Promise<boolean> {
    if (preferBan) {
      try {
        await client.banOrder(orderId);
        return true;
      } catch (banErr) {
        this.auditLogsRepo.record({
          category: 'fivesim',
          event: 'ban_order_fallback',
          targetId: String(orderId),
          summary: `5sim banOrder failed for order ${orderId}; falling back to cancelOrder`,
          meta: {
            reason: banErr instanceof Error ? banErr.message : String(banErr),
          },
        });
      }
    }

    try {
      await client.cancelOrder(orderId);
      return true;
    } catch (cancelErr) {
      this.auditLogsRepo.record({
        category: 'fivesim',
        event: 'cancel_order_failed',
        targetId: String(orderId),
        summary: `5sim cancelOrder failed for order ${orderId}`,
        meta: {
          reason: cancelErr instanceof Error ? cancelErr.message : String(cancelErr),
        },
      });
      return false;
    }
  }

  private async waitForSmsCode(
    client: IFivesimClient,
    initialOrder: FivesimOrder,
    timeoutMs: number,
    pollIntervalMs: number,
  ): Promise<{ order: FivesimOrder; smsCode: string }> {
    const initialCode = extractSmsCode(initialOrder);
    if (initialCode) {
      return { order: initialOrder, smsCode: initialCode };
    }

    const startedAt = this.now();
    let latestOrder = initialOrder;

    while (true) {
      const elapsed = this.now() - startedAt;
      if (elapsed >= timeoutMs) {
        const refunded = await this.refundBadOrder(client, latestOrder.id, false);
        this.auditLogsRepo.record({
          category: 'fivesim',
          event: 'sms_timeout',
          targetId: String(latestOrder.id),
          summary: `SMS timeout after ${elapsed}ms for order ${latestOrder.id} (refunded=${refunded})`,
          meta: {
            orderId: latestOrder.id,
            operator: latestOrder.operator,
            refunded,
          },
        });
        throw new FivesimTimeoutError(latestOrder.id, refunded);
      }

      const remaining = timeoutMs - elapsed;
      const waitMs = Math.min(pollIntervalMs, remaining);
      if (waitMs > 0) {
        await this.sleep(waitMs);
      }

      latestOrder = await client.checkOrder(latestOrder.id);
      const status = latestOrder.status.toUpperCase();
      if (status === 'BANNED') {
        throw new LineRegistrationError(
          'checkOrder',
          'FIVESIM_ORDER_BANNED',
          `5sim order ${latestOrder.id} reported status BANNED`,
          { isRetryableNumber: true, raw: latestOrder },
        );
      }
      if (status === 'CANCELED' || status === 'TIMEOUT') {
        throw new FivesimTimeoutError(
          latestOrder.id,
          true,
          `5sim order ${latestOrder.id} ended with status ${status}`,
        );
      }

      const code = extractSmsCode(latestOrder);
      if (code) {
        return { order: latestOrder, smsCode: code };
      }
    }
  }

  async registerLineAccount(
    options: RegisterLineAccountOptions = {},
  ): Promise<RegisterLineAccountResult> {
    this.acquireSlot();

    try {
      const resolved = this.resolveConfig();
      const client = this.createClient(resolved.fivesimApiKey);
      const purpose = options.purpose ?? 'stock';
      const type = options.type ?? 'bot';
      const operator = options.operator ?? FIVESIM_DEFAULT_OPERATOR;
      const product = options.product ?? FIVESIM_DEFAULT_PRODUCT;
      const password = options.password ?? resolved.defaultLinePassword;
      const rawProxySpec =
        options.proxyUrl !== undefined ? options.proxyUrl : resolved.lineRegisterProxyUrl;
      const proxyPool = parseProxyPool(rawProxySpec);
      const headerProfiles =
        options.headerProfiles && options.headerProfiles.length > 0
          ? options.headerProfiles
          : ANDROID_REGISTRATION_PROFILES;
      const rotateHeaders = options.rotateHeaders !== false;
      const rotateIpHeaders = options.rotateIpHeaders !== false;
      const baseCursor = this.rotationCursor;
      this.rotationCursor = (this.rotationCursor + 1) % 1_000_000;
      const timeoutMs = options.timeoutMs ?? this.defaultTimeoutMs;
      const pollIntervalMs = options.pollIntervalMs ?? this.defaultPollIntervalMs;
      const maxRetries = options.maxRetries ?? this.defaultMaxRetries;
      const maxAttempts = maxRetries + 1;

      const groupId = purpose === 'stock' ? null : (options.groupId ?? null);
      const ownerDiscordId = purpose === 'stock' ? null : (options.ownerDiscordId ?? null);
      const sessionStatus = purpose === 'stock' ? 'stock' : 'active';
      let lastError: unknown = null;

      for (let attempt = 0; attempt < maxAttempts; attempt++) {
        const attemptIndex = baseCursor + attempt;
        const proxyUrl =
          proxyPool.length > 0 ? proxyPool[attemptIndex % proxyPool.length] : null;
        const headerProfile: AndroidHeaderProfile = rotateHeaders
          ? headerProfiles[attemptIndex % headerProfiles.length]
          : headerProfiles[0];
        const ipHeaders = rotateIpHeaders ? buildIpRotationHeaders() : undefined;
        const extraHeaders =
          ipHeaders || options.extraHeaders
            ? { ...ipHeaders, ...options.extraHeaders }
            : undefined;
        const forwardedIp = extraHeaders?.['x-forwarded-for'] ?? null;
        const transportSessionId = `reg-${attempt}-${randomUUID()}`;
        const displayName = options.displayName?.trim() || generateHexDisplayName();
        const order = await client.buyActivationNumber(operator, product);

        try {
          let regSession: LineRegistrationSession;
          try {
            regSession = await this.registrar.startRegistration({
              phoneNumber: order.phone,
              countryCode: '852',
              displayName,
              password,
              proxyUrl,
              deviceModel: headerProfile.deviceModel,
              xLineApplication: headerProfile.xLineApplication,
              userAgent: headerProfile.userAgent,
              xLal: headerProfile.xLal,
              extraHeaders,
              transportSessionId,
            });
          } catch (startErr) {
            lastError = startErr;
            const retryable = isRetryableNumberError(startErr);
            await this.refundBadOrder(client, order.id, retryable);
            if (retryable && attempt + 1 < maxAttempts) {
              continue;
            }
            this.auditLogsRepo.record({
              category: 'fivesim',
              event: 'registration_failed',
              actorDiscordId: options.actorDiscordId ?? null,
              targetId: String(order.id),
              summary: `LINE startRegistration failed for order ${order.id} (attempt ${attempt + 1}/${maxAttempts})`,
              meta: {
                orderId: order.id,
                attempts: attempt + 1,
                retryable,
                reason: startErr instanceof Error ? startErr.message : String(startErr),
              },
            });
            throw startErr;
          }

          let polledOrder: FivesimOrder;
          let smsCode: string;
          try {
            const polled = await this.waitForSmsCode(client, order, timeoutMs, pollIntervalMs);
            polledOrder = polled.order;
            smsCode = polled.smsCode;
          } catch (pollErr) {
            lastError = pollErr;
            if (pollErr instanceof FivesimTimeoutError) {
              if (attempt + 1 < maxAttempts) {
                this.auditLogsRepo.record({
                  category: 'fivesim',
                  event: 'sms_timeout_retrying',
                  actorDiscordId: options.actorDiscordId ?? null,
                  targetId: String(order.id),
                  summary: `SMS timeout on order ${order.id}; retrying next phone number (${attempt + 2}/${maxAttempts})`,
                  meta: {
                    orderId: order.id,
                    attempt: attempt + 1,
                    maxAttempts,
                    proxyUsed: proxyUrl,
                    forwardedIp,
                    deviceModel: headerProfile.deviceModel,
                  },
                });
                continue;
              }
              throw pollErr;
            }
            if (isRetryableNumberError(pollErr)) {
              await this.refundBadOrder(client, order.id, true);
              if (attempt + 1 < maxAttempts) {
                continue;
              }
            }
            throw pollErr;
          }

          let registration: LineRegistrationResult;
          try {
            registration = await this.registrar.submitSmsCode(regSession, smsCode);
          } catch (submitErr) {
            lastError = submitErr;
            const retryable = isRetryableNumberError(submitErr);
            await this.refundBadOrder(client, polledOrder.id, retryable);
            if (retryable && attempt + 1 < maxAttempts) {
              continue;
            }
            this.auditLogsRepo.record({
              category: 'fivesim',
              event: 'registration_failed',
              actorDiscordId: options.actorDiscordId ?? null,
              targetId: String(polledOrder.id),
              summary: `LINE submitSmsCode failed for order ${polledOrder.id} (attempt ${attempt + 1}/${maxAttempts})`,
              meta: {
                orderId: polledOrder.id,
                attempts: attempt + 1,
                retryable,
                reason: submitErr instanceof Error ? submitErr.message : String(submitErr),
              },
            });
            throw submitErr;
          }

          try {
            await client.finishOrder(polledOrder.id);
          } catch (finishErr) {
            this.auditLogsRepo.record({
              category: 'fivesim',
              event: 'finish_order_warning',
              actorDiscordId: options.actorDiscordId ?? null,
              targetId: String(polledOrder.id),
              summary: `5sim finishOrder warning for order ${polledOrder.id}`,
              meta: {
                reason: finishErr instanceof Error ? finishErr.message : String(finishErr),
              },
            });
          }

          const authTokenEnc = encryptSecret(registration.authToken, resolved.masterKey);
          const passwordEnc = encryptSecret(password, resolved.masterKey);
          const sessionDevice =
            purpose === 'stock' ? 'ANDROID' : type === 'self' ? 'IOSIPAD' : 'DESKTOPWIN';

          const createdSession = this.sessionsRepo.createSession({
            mid: registration.mid,
            displayName: registration.displayName,
            authTokenEnc,
            passwordEnc,
            purpose,
            type,
            device: sessionDevice,
            status: sessionStatus,
            ownerDiscordId,
            groupId,
          });

          this.auditLogsRepo.record({
            category: 'fivesim',
            event: 'line_registered',
            actorDiscordId: options.actorDiscordId ?? null,
            targetId: createdSession.uuid,
            summary: `Registered Hong Kong LINE account ${createdSession.display_name} (${purpose})`,
            meta: {
              orderId: polledOrder.id,
              operator: polledOrder.operator,
              price: polledOrder.price,
              purpose,
              type,
              device: sessionDevice,
              deviceModel: headerProfile.deviceModel,
              xLineApplication: headerProfile.xLineApplication,
              forwardedIp,
              mid: registration.mid,
              attempts: attempt + 1,
              proxyConfigured: Boolean(proxyUrl),
            },
          });

          return {
            session: createdSession,
            order: polledOrder,
            registration,
            attempts: attempt + 1,
            proxyUsed: proxyUrl ?? null,
          };
        } finally {
          await this.registrar.disposeRegistrationSession?.(transportSessionId);
        }
      }

      if (lastError !== null) {
        throw lastError;
      }

      throw new FivesimError('Exceeded maximum 5sim registration retry attempts', {
        code: 'MAX_RETRIES_EXCEEDED',
      });
    } finally {
      this.inFlightCount -= 1;
    }
  }
}
