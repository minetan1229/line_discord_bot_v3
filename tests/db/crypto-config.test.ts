import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createAppLogger, loadConfig } from '../../src/config/index.js';
import { decryptSecret, encryptSecret, validateMasterKey } from '../../src/crypto/index.js';
import { openDatabase, SettingsRepository, type SqliteDatabase } from '../../src/db/index.js';

describe('crypto and config', () => {
  const tempDirs: string[] = [];
  const openDbs: SqliteDatabase[] = [];

  afterEach(() => {
    while (openDbs.length > 0) {
      const db = openDbs.pop();
      if (db && db.open) {
        db.close();
      }
    }
    while (tempDirs.length > 0) {
      const dir = tempDirs.pop();
      if (dir) {
        fs.rmSync(dir, { recursive: true, force: true });
      }
    }
  });

  function makeTempDir(): string {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldb-v3-cfg-'));
    tempDirs.push(dir);
    return dir;
  }

  it('validates MASTER_ENCRYPTION_KEY in hex, base64, and 32-byte UTF-8 formats', () => {
    const hexKey = '0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef';
    const parsedHex = validateMasterKey(hexKey);
    expect(parsedHex).toHaveLength(32);
    expect(parsedHex.toString('hex')).toBe(hexKey);

    const b64Key = parsedHex.toString('base64');
    const parsedB64 = validateMasterKey(b64Key);
    expect(parsedB64.equals(parsedHex)).toBe(true);

    const b64UrlKey = parsedHex.toString('base64url');
    const parsedB64Url = validateMasterKey(b64UrlKey);
    expect(parsedB64Url.equals(parsedHex)).toBe(true);

    const utf8Key = '12345678901234567890123456789012';
    const parsedUtf8 = validateMasterKey(utf8Key);
    expect(parsedUtf8).toHaveLength(32);
    expect(parsedUtf8.toString('utf8')).toBe(utf8Key);
  });

  it('rejects missing or invalid MASTER_ENCRYPTION_KEY immediately', () => {
    expect(() => validateMasterKey(undefined)).toThrow(/required/i);
    expect(() => validateMasterKey('')).toThrow(/required/i);
    expect(() => validateMasterKey('   ')).toThrow(/required/i);
    expect(() => validateMasterKey('short-key')).toThrow(/32 bytes/i);
    expect(() => validateMasterKey('0123456789abcdef')).toThrow(/32 bytes/i);
    expect(() => validateMasterKey('123456789012345678901234567890123')).toThrow(/32 bytes/i);
    expect(() => validateMasterKey(Buffer.alloc(31, 1).toString('base64'))).toThrow(/32 bytes/i);
  });

  it('encrypts and decrypts secrets in iv:tag:cipher format and detects tampering', () => {
    const key = validateMasterKey('a'.repeat(64));
    const wrongKey = validateMasterKey('b'.repeat(64));
    const secret = JSON.stringify({ token: 'line-auth-秘密', count: 42 });

    const payload1 = encryptSecret(secret, key);
    const payload2 = encryptSecret(secret, key);

    expect(payload1).not.toBe(payload2);
    expect(payload1.split(':')).toHaveLength(3);
    expect(decryptSecret(payload1, key)).toBe(secret);
    expect(decryptSecret(payload2, key)).toBe(secret);

    const emptyEncrypted = encryptSecret('', key);
    expect(decryptSecret(emptyEncrypted, key)).toBe('');

    const [ivHex, tagHex, cipherHex] = payload1.split(':');
    const flippedChar = cipherHex[0] === '0' ? '1' : '0';
    const tamperedCipher = `${ivHex}:${tagHex}:${flippedChar}${cipherHex.slice(1)}`;
    expect(() => decryptSecret(tamperedCipher, key)).toThrow();

    const flippedTagChar = tagHex[0] === '0' ? '1' : '0';
    const tamperedTag = `${ivHex}:${flippedTagChar}${tagHex.slice(1)}:${cipherHex}`;
    expect(() => decryptSecret(tamperedTag, key)).toThrow();

    expect(() => decryptSecret(payload1, wrongKey)).toThrow();
    expect(() => decryptSecret('malformed', key)).toThrow();
    expect(() => decryptSecret('abcd:ef01:2345', key)).toThrow();
  });

  it('loads .env read-only and resolves settings with DB > .env priority', () => {
    const dir = makeTempDir();
    const envPath = path.join(dir, '.env');
    const keyHex = '0f1e2d3c4b5a69788796a5b4c3d2e1f00f1e2d3c4b5a69788796a5b4c3d2e1f0';
    const envContent = [
      'DISCORD_TOKEN=env-discord-token',
      'DISCORD_CLIENT_ID=env-client-id',
      'INITIAL_ADMIN_ID=env-admin-1',
      `MASTER_ENCRYPTION_KEY=${keyHex}`,
      'DB_PATH=./custom/bot.sqlite',
      'BACKUP_DIR=./custom/backups',
      'FIVESIM_API_KEY=env-5sim-key',
      'DEFAULT_LINE_PASSWORD=CustomPass123',
      'LINE_REGISTER_PROXY_URL=http://proxy.example:8080',
      'GUILD_ID=env-guild',
      'AUDIT_CHANNEL_ID=env-audit',
      '',
    ].join('\n');
    fs.writeFileSync(envPath, envContent, 'utf8');

    const db = openDatabase(':memory:');
    openDbs.push(db);

    const initialConfig = loadConfig({
      db,
      env: {},
      envPath,
      loadDotenv: false,
    });

    expect(initialConfig.discordToken).toBe('env-discord-token');
    expect(initialConfig.discordClientId).toBe('env-client-id');
    expect(initialConfig.initialAdminId).toBe('env-admin-1');
    expect(initialConfig.dbPath).toBe('./custom/bot.sqlite');
    expect(initialConfig.backupDir).toBe('./custom/backups');
    expect(initialConfig.fivesimApiKey).toBe('env-5sim-key');
    expect(initialConfig.defaultLinePassword).toBe('CustomPass123');
    expect(initialConfig.lineRegisterProxyUrl).toBe('http://proxy.example:8080');
    expect(initialConfig.guildId).toBe('env-guild');
    expect(initialConfig.auditChannelId).toBe('env-audit');
    expect(initialConfig.paypaySessionJson).toBeNull();

    const settings = new SettingsRepository(db, initialConfig.masterKey);
    settings.setEncrypted('fivesim_api_key_enc', 'db-5sim-secret');
    settings.setEncrypted('paypay_session_enc', '{"accessToken":"pp-tok"}');
    settings.set('guild_id', 'db-guild');
    settings.set('audit_channel_id', 'db-audit');
    settings.set('shop_channel_id', 'db-shop');
    settings.set('delivery_channel_id', 'db-delivery');

    const overriddenConfig = loadConfig({
      db,
      env: {},
      envPath,
      loadDotenv: false,
    });

    expect(overriddenConfig.fivesimApiKey).toBe('db-5sim-secret');
    expect(overriddenConfig.paypaySessionJson).toBe('{"accessToken":"pp-tok"}');
    expect(overriddenConfig.guildId).toBe('db-guild');
    expect(overriddenConfig.auditChannelId).toBe('db-audit');
    expect(overriddenConfig.shopChannelId).toBe('db-shop');
    expect(overriddenConfig.deliveryChannelId).toBe('db-delivery');
    expect(overriddenConfig.logKeepAll).toBe(true);
    expect(overriddenConfig.auditMaxAgeDays).toBe(0);
    expect(overriddenConfig.lineDebug).toBe(true);
    expect(fs.readFileSync(envPath, 'utf8')).toBe(envContent);
  });

  it('writes daily log files via AppLogger and redacts sensitive fields', () => {
    const tmpDir = makeTempDir();
    const logDir = path.join(tmpDir, 'logs');
    const fixedNow = Date.UTC(2026, 11, 8, 1, 2, 3);
    const logger = createAppLogger({
      logDir,
      fileEnabled: true,
      consoleEnabled: false,
      debugEnabled: true,
      now: () => fixedNow,
    });

    logger.debug('linejs', 'loginWithAuthToken', {
      mid: 'u1234',
      authToken: 'raw-line-token-should-redact',
      password: 'raw-password-should-redact',
    });
    logger.info('audit:startup', 'app_started', { ok: true });

    const logFile = path.join(logDir, 'bot-2026-12-08.log');
    expect(fs.existsSync(logFile)).toBe(true);
    const content = fs.readFileSync(logFile, 'utf8');
    expect(content).toContain('[DEBUG] [linejs] loginWithAuthToken');
    expect(content).toContain('[INFO] [audit:startup] app_started');
    expect(content).toContain('[REDACTED]');
    expect(content).not.toContain('raw-line-token-should-redact');
    expect(content).not.toContain('raw-password-should-redact');
  });
});
