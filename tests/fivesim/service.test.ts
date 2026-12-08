import { randomBytes } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { decryptSecret } from '../../src/crypto/index.js';
import {
  AuditLogsRepository,
  GroupsRepository,
  SessionsRepository,
  SettingsRepository,
  openDatabase,
  type SqliteDatabase,
} from '../../src/db/index.js';
import {
  FivesimCooldownError,
  FivesimTimeoutError,
  LineRegistrationError,
  LineRegistrationService,
  type FivesimBalance,
  type FivesimHongKongStatus,
  type FivesimOrder,
  type IFivesimClient,
  type ILineRegistrar,
  type LineRegistrationResult,
  type LineRegistrationSession,
  type StartLineRegistrationInput,
} from '../../src/fivesim/index.js';

const MASTER_KEY_HEX = randomBytes(32).toString('hex');

const openDbs: SqliteDatabase[] = [];

function createTestDb(): SqliteDatabase {
  const db = openDatabase(':memory:');
  openDbs.push(db);
  return db;
}

afterEach(() => {
  while (openDbs.length > 0) {
    const db = openDbs.pop();
    db?.close();
  }
});

function makeOrder(overrides: Partial<FivesimOrder> = {}): FivesimOrder {
  return {
    id: overrides.id ?? 5001,
    phone: overrides.phone ?? '+85291234567',
    operator: overrides.operator ?? 'virtual21',
    product: overrides.product ?? 'line',
    price: overrides.price ?? 14.5,
    status: overrides.status ?? 'PENDING',
    expires: overrides.expires ?? '2026-12-07T02:00:00Z',
    sms: overrides.sms ?? [],
    createdAt: overrides.createdAt ?? '2026-12-07T01:00:00Z',
    country: 'hongkong',
    raw: {},
  };
}

describe('LineRegistrationService', () => {
  it('persists encrypted credentials, hex_<random> name, ANDROID device, and bot_pool placement', async () => {
    const db = createTestDb();
    const sessionsRepo = new SessionsRepository(db);
    const auditLogsRepo = new AuditLogsRepository(db);
    const finishedOrderIds: number[] = [];
    const seenStartInputs: StartLineRegistrationInput[] = [];
    let checkCount = 0;

    const fakeClient: IFivesimClient = {
      async getBalance(): Promise<FivesimBalance> {
        return { id: 1, email: 'a@b.c', balance: 100, frozenBalance: 0, rating: 99, raw: {} };
      },
      async getHongKongStatus(): Promise<FivesimHongKongStatus> {
        return {
          country: 'hongkong',
          operator: 'any',
          product: 'line',
          totalCount: 5,
          minCost: 14,
          maxCost: 18,
          operators: [],
          raw: {},
        };
      },
      async buyActivationNumber() {
        return makeOrder({ id: 777, phone: '+85298887777' });
      },
      async checkOrder(orderId) {
        checkCount += 1;
        if (checkCount < 2) {
          return makeOrder({ id: orderId, status: 'PENDING', sms: [] });
        }
        return makeOrder({
          id: orderId,
          status: 'RECEIVED',
          sms: [
            {
              id: 10,
              createdAt: '',
              date: '',
              sender: 'LINE',
              text: 'Your code is 314159',
              code: '314159',
            },
          ],
        });
      },
      async finishOrder(orderId) {
        finishedOrderIds.push(orderId);
        return makeOrder({ id: orderId, status: 'FINISHED' });
      },
      async cancelOrder(orderId) {
        return makeOrder({ id: orderId, status: 'CANCELED' });
      },
      async banOrder(orderId) {
        return makeOrder({ id: orderId, status: 'BANNED' });
      },
    };

    const fakeRegistrar: ILineRegistrar = {
      async startRegistration(input) {
        seenStartInputs.push(input);
        return {
          authSessionId: 'sess-1',
          udid: 'udid-1',
          deviceModel: 'SM-N950F',
          device: 'ANDROID',
          countryCode: '852',
          regionCode: 'HK',
          phoneNumber: '98887777',
          formattedPhoneNumber: '+852 9888 7777',
          displayName: input.displayName ?? 'hex_deadbeef',
          password: input.password,
          proxyUrl: input.proxyUrl ?? null,
          availableMethods: [1],
          aesKeyHex: '00'.repeat(16),
          encryptedLegy: false,
          xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
          userAgent: 'Line/26.11.0',
        };
      },
      async submitSmsCode(session, pinCode): Promise<LineRegistrationResult> {
        expect(pinCode).toBe('314159');
        return {
          mid: 'u11112222333344445555666677778888',
          authToken: 'v3-secret-token-xyz',
          authKey: 'u11112222333344445555666677778888:a2V5',
          primaryToken: 'u11112222333344445555666677778888:iat.sig',
          accessTokenV3: 'v3-secret-token-xyz',
          refreshToken: 'refresh-xyz',
          durationUntilRefreshInSec: 259200,
          loginSessionId: 'ls-1',
          displayName: session.displayName,
          device: 'ANDROID',
        };
      },
    };

    const service = new LineRegistrationService({
      db,
      env: {
        MASTER_ENCRYPTION_KEY: MASTER_KEY_HEX,
        FIVESIM_API_KEY: 'env-api-key',
        DEFAULT_LINE_PASSWORD: 'CustomPass99!',
        LINE_REGISTER_PROXY_URL: 'http://127.0.0.1:10808',
      },
      fivesimClientFactory: () => fakeClient,
      registrar: fakeRegistrar,
      cooldownMs: 0,
      sleep: async () => undefined,
    });

    const res = await service.registerLineAccount({
      purpose: 'stock',
      actorDiscordId: 'admin-1',
    });

    expect(finishedOrderIds).toEqual([777]);
    expect(seenStartInputs[0].proxyUrl).toBe('http://127.0.0.1:10808');
    expect(seenStartInputs[0].countryCode).toBe('852');
    expect(res.session.purpose).toBe('stock');
    expect(res.session.status).toBe('stock');
    expect(res.session.device).toBe('ANDROID');
    expect(res.session.group_id).toBeNull();
    expect(res.session.owner_discord_id).toBeNull();
    expect(res.session.display_name).toMatch(/^hex_[0-9a-f]{8}$/);
    expect(res.session.auth_token_enc).not.toContain('v3-secret-token-xyz');
    expect(res.session.password_enc).not.toContain('CustomPass99!');
    expect(decryptSecret(res.session.auth_token_enc!, MASTER_KEY_HEX)).toBe(
      'v3-secret-token-xyz',
    );
    expect(decryptSecret(res.session.password_enc!, MASTER_KEY_HEX)).toBe('CustomPass99!');
    expect(sessionsRepo.countAvailableStock()).toBe(1);

    const logs = auditLogsRepo.query({ category: 'fivesim' });
    expect(logs).toHaveLength(1);
    expect(logs[0].event).toBe('line_registered');
    expect(logs[0].actor_discord_id).toBe('admin-1');
    expect(logs[0].summary).not.toContain('v3-secret-token-xyz');
    expect(logs[0].summary).not.toContain('CustomPass99!');
  });

  it('auto-cancels 5sim order on SMS timeout for refund', async () => {
    const db = createTestDb();
    const cancelledIds: number[] = [];
    let currentTime = 1_000_000;

    const fakeClient: IFivesimClient = {
      async getBalance() {
        return { id: 1, email: '', balance: 50, frozenBalance: 0, rating: 100, raw: {} };
      },
      async getHongKongStatus() {
        return {
          country: 'hongkong',
          operator: 'any',
          product: 'line',
          totalCount: 1,
          minCost: 10,
          maxCost: 10,
          operators: [],
          raw: {},
        };
      },
      async buyActivationNumber() {
        return makeOrder({ id: 888, status: 'PENDING', sms: [] });
      },
      async checkOrder(orderId) {
        return makeOrder({ id: orderId, status: 'PENDING', sms: [] });
      },
      async finishOrder(orderId) {
        return makeOrder({ id: orderId, status: 'FINISHED' });
      },
      async cancelOrder(orderId) {
        cancelledIds.push(orderId);
        return makeOrder({ id: orderId, status: 'CANCELED' });
      },
      async banOrder(orderId) {
        return makeOrder({ id: orderId, status: 'BANNED' });
      },
    };

    const fakeRegistrar: ILineRegistrar = {
      async startRegistration(input): Promise<LineRegistrationSession> {
        return {
          authSessionId: 's',
          udid: 'u',
          deviceModel: 'SM-N950F',
          device: 'ANDROID',
          countryCode: '852',
          regionCode: 'HK',
          phoneNumber: '91234567',
          formattedPhoneNumber: '+85291234567',
          displayName: input.displayName ?? 'hex_1234',
          password: input.password,
          proxyUrl: null,
          availableMethods: [1],
          aesKeyHex: '00'.repeat(16),
          encryptedLegy: false,
          xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
          userAgent: 'Line/26.11.0',
        };
      },
      async submitSmsCode() {
        throw new Error('should not be called');
      },
    };

    const service = new LineRegistrationService({
      db,
      env: {
        MASTER_ENCRYPTION_KEY: MASTER_KEY_HEX,
        FIVESIM_API_KEY: 'env-key',
      },
      fivesimClientFactory: () => fakeClient,
      registrar: fakeRegistrar,
      cooldownMs: 0,
      defaultTimeoutMs: 120_000,
      defaultPollIntervalMs: 30_000,
      now: () => currentTime,
      sleep: async (ms) => {
        currentTime += ms;
      },
    });

    await expect(service.registerLineAccount({ maxRetries: 0 })).rejects.toBeInstanceOf(
      FivesimTimeoutError,
    );
    expect(cancelledIds).toEqual([888]);
    expect(new SessionsRepository(db).countAvailableStock()).toBe(0);
    const logs = new AuditLogsRepository(db).query({ category: 'fivesim', event: 'sms_timeout' });
    expect(logs).toHaveLength(1);
  });

  it('retries with next phone number and rotates headers and proxies on SMS timeout', async () => {
    const db = createTestDb();
    const cancelledIds: number[] = [];
    const finishedIds: number[] = [];
    const disposedSessionIds: string[] = [];
    const seenInputs: Array<{
      phoneNumber: string;
      proxyUrl?: string | null;
      deviceModel?: string;
      xLineApplication?: string;
      userAgent?: string;
      xLal?: string;
      extraHeaders?: Record<string, string>;
      transportSessionId?: string;
    }> = [];
    let buyCount = 0;
    let currentTime = 2_000_000;

    const fakeClient: IFivesimClient = {
      async getBalance() {
        return { id: 1, email: '', balance: 50, frozenBalance: 0, rating: 100, raw: {} };
      },
      async getHongKongStatus() {
        return {
          country: 'hongkong',
          operator: 'any',
          product: 'line',
          totalCount: 10,
          minCost: 10,
          maxCost: 10,
          operators: [],
          raw: {},
        };
      },
      async buyActivationNumber() {
        buyCount += 1;
        return makeOrder({
          id: 887 + buyCount,
          phone: buyCount === 1 ? '+85291110001' : '+85291110002',
          status: 'PENDING',
          sms: [],
        });
      },
      async checkOrder(orderId) {
        if (orderId === 888) {
          return makeOrder({ id: orderId, status: 'PENDING', sms: [] });
        }
        return makeOrder({
          id: orderId,
          status: 'RECEIVED',
          sms: [{ id: 1, createdAt: '', date: '', sender: 'LINE', text: '654321', code: '654321' }],
        });
      },
      async finishOrder(orderId) {
        finishedIds.push(orderId);
        return makeOrder({ id: orderId, status: 'FINISHED' });
      },
      async cancelOrder(orderId) {
        cancelledIds.push(orderId);
        return makeOrder({ id: orderId, status: 'CANCELED' });
      },
      async banOrder(orderId) {
        return makeOrder({ id: orderId, status: 'BANNED' });
      },
    };

    const fakeRegistrar: ILineRegistrar = {
      async startRegistration(input): Promise<LineRegistrationSession> {
        seenInputs.push({
          phoneNumber: input.phoneNumber,
          proxyUrl: input.proxyUrl,
          deviceModel: input.deviceModel,
          xLineApplication: input.xLineApplication,
          userAgent: input.userAgent,
          xLal: input.xLal,
          extraHeaders: input.extraHeaders,
          transportSessionId: input.transportSessionId,
        });
        return {
          authSessionId: `s-${seenInputs.length}`,
          udid: `u-${seenInputs.length}`,
          deviceModel: input.deviceModel ?? 'SM-N950F',
          device: 'ANDROID',
          countryCode: '852',
          regionCode: 'HK',
          phoneNumber: input.phoneNumber,
          formattedPhoneNumber: input.phoneNumber,
          displayName: input.displayName ?? 'hex_retry',
          password: input.password,
          proxyUrl: input.proxyUrl ?? null,
          availableMethods: [1],
          aesKeyHex: '00'.repeat(16),
          encryptedLegy: false,
          xLineApplication: input.xLineApplication ?? 'ANDROID\t26.11.0\tAndroid OS\t16',
          userAgent: input.userAgent ?? 'Line/26.11.0',
          xLal: input.xLal,
          transportSessionId: input.transportSessionId,
        };
      },
      async submitSmsCode(session, pinCode): Promise<LineRegistrationResult> {
        expect(pinCode).toBe('654321');
        return {
          mid: 'ucccccccccccccccccccccccccccccccc',
          authToken: 'retry-token-ok',
          authKey: 'ucccccccccccccccccccccccccccccccc:a2V5',
          primaryToken: 'ucccccccccccccccccccccccccccccccc:iat.sig',
          accessTokenV3: 'retry-token-ok',
          refreshToken: null,
          durationUntilRefreshInSec: null,
          loginSessionId: null,
          displayName: session.displayName,
          device: 'ANDROID',
        };
      },
      async disposeRegistrationSession(sessionId) {
        disposedSessionIds.push(sessionId);
      },
    };

    const service = new LineRegistrationService({
      db,
      env: {
        MASTER_ENCRYPTION_KEY: MASTER_KEY_HEX,
        FIVESIM_API_KEY: 'env-key',
        LINE_REGISTER_PROXY_URL: 'http://proxy-a:8080, http://proxy-b:8080',
      },
      fivesimClientFactory: () => fakeClient,
      registrar: fakeRegistrar,
      cooldownMs: 0,
      defaultTimeoutMs: 60_000,
      defaultPollIntervalMs: 30_000,
      defaultMaxRetries: 2,
      now: () => currentTime,
      sleep: async (ms) => {
        currentTime += ms;
      },
    });

    const result = await service.registerLineAccount({ purpose: 'stock' });

    expect(result.attempts).toBe(2);
    expect(result.order.id).toBe(889);
    expect(result.proxyUsed).toBe('http://proxy-b:8080');
    expect(cancelledIds).toEqual([888]);
    expect(finishedIds).toEqual([889]);
    expect(seenInputs).toHaveLength(2);
    expect(seenInputs[0].proxyUrl).toBe('http://proxy-a:8080');
    expect(seenInputs[1].proxyUrl).toBe('http://proxy-b:8080');
    expect(seenInputs[0].deviceModel).not.toBe(seenInputs[1].deviceModel);
    expect(seenInputs[0].xLineApplication).toBe('ANDROID\t26.11.0\tAndroid OS\t16');
    expect(seenInputs[1].xLineApplication).toBe('ANDROID\t26.11.0\tAndroid OS\t16');
    expect(seenInputs[0].extraHeaders?.['x-forwarded-for']).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(seenInputs[1].extraHeaders?.['x-forwarded-for']).toMatch(/^\d+\.\d+\.\d+\.\d+$/);
    expect(seenInputs[0].extraHeaders?.['x-real-ip']).toBe(
      seenInputs[0].extraHeaders?.['x-forwarded-for'],
    );
    expect(seenInputs[1].extraHeaders?.['true-client-ip']).toBe(
      seenInputs[1].extraHeaders?.['x-forwarded-for'],
    );
    expect(seenInputs[0].extraHeaders?.['x-forwarded-for']).not.toBe(
      seenInputs[1].extraHeaders?.['x-forwarded-for'],
    );
    expect(seenInputs[0].transportSessionId).not.toBe(seenInputs[1].transportSessionId);
    expect(disposedSessionIds).toEqual([
      seenInputs[0].transportSessionId,
      seenInputs[1].transportSessionId,
    ]);
    const retryLogs = new AuditLogsRepository(db).query({
      category: 'fivesim',
      event: 'sms_timeout_retrying',
    });
    expect(retryLogs).toHaveLength(1);
  });

  it('caps retries at max 2 retries (3 total attempts) on banned or used numbers', async () => {
    const db = createTestDb();
    let buyCount = 0;
    const bannedIds: number[] = [];

    const fakeClient: IFivesimClient = {
      async getBalance() {
        return { id: 1, email: '', balance: 50, frozenBalance: 0, rating: 100, raw: {} };
      },
      async getHongKongStatus() {
        return {
          country: 'hongkong',
          operator: 'any',
          product: 'line',
          totalCount: 10,
          minCost: 10,
          maxCost: 10,
          operators: [],
          raw: {},
        };
      },
      async buyActivationNumber() {
        buyCount += 1;
        return makeOrder({
          id: 900 + buyCount,
          sms: [{ id: 1, createdAt: '', date: '', sender: 'LINE', text: '111222', code: '111222' }],
        });
      },
      async checkOrder(orderId) {
        return makeOrder({ id: orderId });
      },
      async finishOrder(orderId) {
        return makeOrder({ id: orderId, status: 'FINISHED' });
      },
      async cancelOrder(orderId) {
        return makeOrder({ id: orderId, status: 'CANCELED' });
      },
      async banOrder(orderId) {
        bannedIds.push(orderId);
        return makeOrder({ id: orderId, status: 'BANNED' });
      },
    };

    const alwaysUsedRegistrar: ILineRegistrar = {
      async startRegistration(input) {
        return {
          authSessionId: 's',
          udid: 'u',
          deviceModel: 'SM-N950F',
          device: 'ANDROID',
          countryCode: '852',
          regionCode: 'HK',
          phoneNumber: '91234567',
          formattedPhoneNumber: '+85291234567',
          displayName: input.displayName ?? 'hex_1234',
          password: input.password,
          proxyUrl: null,
          availableMethods: [1],
          aesKeyHex: '00'.repeat(16),
          encryptedLegy: false,
          xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
          userAgent: 'Line/26.11.0',
        };
      },
      async submitSmsCode() {
        throw new LineRegistrationError('verifyPhonePinCode', 'NUMBER_NOT_ALLOWED', 'Used number', {
          isRetryableNumber: true,
        });
      },
    };

    const service = new LineRegistrationService({
      db,
      env: {
        MASTER_ENCRYPTION_KEY: MASTER_KEY_HEX,
        FIVESIM_API_KEY: 'env-key',
      },
      fivesimClientFactory: () => fakeClient,
      registrar: alwaysUsedRegistrar,
      cooldownMs: 0,
      defaultMaxRetries: 2,
      sleep: async () => undefined,
    });

    await expect(service.registerLineAccount()).rejects.toMatchObject({
      code: 'NUMBER_NOT_ALLOWED',
    });
    expect(buyCount).toBe(3);
    expect(bannedIds).toEqual([901, 902, 903]);
  });

  it('prefers encrypted DB fivesim_api_key_enc over .env FIVESIM_API_KEY and enforces cooldown', async () => {
    const db = createTestDb();
    const settingsRepo = new SettingsRepository(db, MASTER_KEY_HEX);
    const groupsRepo = new GroupsRepository(db);
    const group = groupsRepo.createGroup({
      name: 'Managed Group',
      botType: 'bot',
      obMid: 'u00000000000000000000000000000001',
      ownerDiscordId: 'owner-discord-1',
    });

    settingsRepo.setEncrypted('fivesim_api_key_enc', 'db-encrypted-5sim-key');

    const seenKeys: string[] = [];
    let currentTime = 5_000_000;

    const service = new LineRegistrationService({
      db,
      env: {
        MASTER_ENCRYPTION_KEY: MASTER_KEY_HEX,
        FIVESIM_API_KEY: 'env-fallback-key',
      },
      fivesimClientFactory: (apiKey) => {
        seenKeys.push(apiKey);
        return {
          async getBalance() {
            return { id: 1, email: '', balance: 75, frozenBalance: 0, rating: 100, raw: {} };
          },
          async getHongKongStatus() {
            return {
              country: 'hongkong',
              operator: 'any',
              product: 'line',
              totalCount: 3,
              minCost: 12,
              maxCost: 15,
              operators: [],
              raw: {},
            };
          },
          async buyActivationNumber() {
            return makeOrder({
              id: 601,
              sms: [{ id: 1, createdAt: '', date: '', sender: 'LINE', text: '998877', code: '998877' }],
            });
          },
          async checkOrder(orderId) {
            return makeOrder({ id: orderId });
          },
          async finishOrder(orderId) {
            return makeOrder({ id: orderId, status: 'FINISHED' });
          },
          async cancelOrder(orderId) {
            return makeOrder({ id: orderId, status: 'CANCELED' });
          },
          async banOrder(orderId) {
            return makeOrder({ id: orderId, status: 'BANNED' });
          },
        };
      },
      registrar: {
        async startRegistration(input) {
          return {
            authSessionId: 's-db',
            udid: 'u-db',
            deviceModel: 'SM-N950F',
            device: 'ANDROID',
            countryCode: '852',
            regionCode: 'HK',
            phoneNumber: '91234567',
            formattedPhoneNumber: '+85291234567',
            displayName: input.displayName ?? 'hex_abcd',
            password: input.password,
            proxyUrl: input.proxyUrl ?? null,
            availableMethods: [1],
            aesKeyHex: '00'.repeat(16),
            encryptedLegy: false,
            xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
            userAgent: 'Line/26.11.0',
          };
        },
        async submitSmsCode(session) {
          return {
            mid: 'uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            authToken: 'managed-token',
            authKey: 'uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:a2V5',
            primaryToken: 'uaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa:iat.sig',
            accessTokenV3: 'managed-token',
            refreshToken: null,
            durationUntilRefreshInSec: null,
            loginSessionId: null,
            displayName: session.displayName,
            device: 'ANDROID',
          };
        },
      },
      cooldownMs: 30_000,
      now: () => currentTime,
      sleep: async () => undefined,
    });

    const status = await service.getStatus();
    expect(status.balance.balance).toBe(75);
    expect(seenKeys[0]).toBe('db-encrypted-5sim-key');

    const managedRes = await service.registerLineAccount({
      purpose: 'managed',
      groupId: group.group_id,
      ownerDiscordId: 'owner-discord-1',
    });
    expect(managedRes.session.purpose).toBe('managed');
    expect(managedRes.session.status).toBe('active');
    expect(managedRes.session.group_id).toBe(group.group_id);
    expect(managedRes.session.owner_discord_id).toBe('owner-discord-1');

    currentTime += 10_000;
    await expect(service.registerLineAccount()).rejects.toBeInstanceOf(FivesimCooldownError);

    currentTime += 25_000;
    settingsRepo.delete('fivesim_api_key_enc');
    await service.getStatus();
    expect(seenKeys[seenKeys.length - 1]).toBe('env-fallback-key');
  });

  it('enforces maxConcurrent limit and releases slot on completion', async () => {
    const db = createTestDb();
    let releaseFirstPoll: (() => void) | null = null;
    const firstPollGate = new Promise<void>((resolve) => {
      releaseFirstPoll = resolve;
    });

    const service = new LineRegistrationService({
      db,
      env: {
        MASTER_ENCRYPTION_KEY: MASTER_KEY_HEX,
        FIVESIM_API_KEY: 'env-key',
      },
      fivesimClientFactory: () => ({
        async getBalance() {
          return { id: 1, email: '', balance: 50, frozenBalance: 0, rating: 100, raw: {} };
        },
        async getHongKongStatus() {
          return {
            country: 'hongkong',
            operator: 'any',
            product: 'line',
            totalCount: 5,
            minCost: 12,
            maxCost: 15,
            operators: [],
            raw: {},
          };
        },
        async buyActivationNumber() {
          return makeOrder({ id: 700 });
        },
        async checkOrder(orderId) {
          await firstPollGate;
          return makeOrder({
            id: orderId,
            status: 'RECEIVED',
            sms: [{ id: 1, createdAt: '', date: '', sender: 'LINE', text: '554433', code: '554433' }],
          });
        },
        async finishOrder(orderId) {
          return makeOrder({ id: orderId, status: 'FINISHED' });
        },
        async cancelOrder(orderId) {
          return makeOrder({ id: orderId, status: 'CANCELED' });
        },
        async banOrder(orderId) {
          return makeOrder({ id: orderId, status: 'BANNED' });
        },
      }),
      registrar: {
        async startRegistration(input) {
          return {
            authSessionId: 's-conc',
            udid: 'u-conc',
            deviceModel: 'SM-N950F',
            device: 'ANDROID',
            countryCode: '852',
            regionCode: 'HK',
            phoneNumber: '91234567',
            formattedPhoneNumber: '+85291234567',
            displayName: input.displayName ?? 'hex_conc',
            password: input.password,
            proxyUrl: null,
            availableMethods: [1],
            aesKeyHex: '00'.repeat(16),
            encryptedLegy: false,
            xLineApplication: 'ANDROID\t26.11.0\tAndroid OS\t16',
            userAgent: 'Line/26.11.0',
          };
        },
        async submitSmsCode(session) {
          return {
            mid: 'ubbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
            authToken: 'conc-token',
            authKey: 'ubbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:a2V5',
            primaryToken: 'ubbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb:iat.sig',
            accessTokenV3: 'conc-token',
            refreshToken: null,
            durationUntilRefreshInSec: null,
            loginSessionId: null,
            displayName: session.displayName,
            device: 'ANDROID',
          };
        },
      },
      cooldownMs: 0,
      maxConcurrent: 1,
      sleep: async () => undefined,
    });

    const firstPromise = service.registerLineAccount();
    await new Promise((resolve) => setTimeout(resolve, 10));
    await expect(service.registerLineAccount()).rejects.toBeInstanceOf(FivesimCooldownError);

    releaseFirstPoll!();
    const firstResult = await firstPromise;
    expect(firstResult.session.mid).toBe('ubbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');

    const secondResult = await service.registerLineAccount();
    expect(secondResult.session.status).toBe('stock');
  });
});
