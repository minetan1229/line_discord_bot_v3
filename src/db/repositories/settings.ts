import { decryptSecret, encryptSecret } from '../../crypto/index.js';
import type { SqliteDatabase } from '../database.js';
import type { SettingRecord } from '../types.js';

export class SettingsRepository {
  private readonly db: SqliteDatabase;
  private readonly masterKey?: Buffer | string;

  constructor(db: SqliteDatabase, masterKey?: Buffer | string) {
    this.db = db;
    this.masterKey = masterKey;
  }

  get(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM settings WHERE key = ?')
      .get(key) as { value: string } | undefined;
    return row ? row.value : null;
  }

  getRecord(key: string): SettingRecord | null {
    const row = this.db
      .prepare('SELECT key, value, updated_at FROM settings WHERE key = ?')
      .get(key) as SettingRecord | undefined;
    return row ?? null;
  }

  set(key: string, value: string, now: number = Date.now()): void {
    this.db
      .prepare(
        `INSERT INTO settings (key, value, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(key) DO UPDATE SET
           value = excluded.value,
           updated_at = excluded.updated_at`
      )
      .run(key, value, now);
  }

  delete(key: string): boolean {
    const info = this.db.prepare('DELETE FROM settings WHERE key = ?').run(key);
    return info.changes > 0;
  }

  listAll(): SettingRecord[] {
    return this.db
      .prepare('SELECT key, value, updated_at FROM settings ORDER BY key ASC')
      .all() as SettingRecord[];
  }

  getEncrypted(key: string, overrideKey?: Buffer | string): string | null {
    const raw = this.get(key);
    if (raw === null) {
      return null;
    }
    const keyToUse = overrideKey ?? this.masterKey;
    if (!keyToUse) {
      throw new Error(`Master key is required to decrypt setting "${key}"`);
    }
    return decryptSecret(raw, keyToUse);
  }

  setEncrypted(
    key: string,
    plaintext: string,
    overrideKey?: Buffer | string,
    now: number = Date.now()
  ): void {
    const keyToUse = overrideKey ?? this.masterKey;
    if (!keyToUse) {
      throw new Error(`Master key is required to encrypt setting "${key}"`);
    }
    const encrypted = encryptSecret(plaintext, keyToUse);
    this.set(key, encrypted, now);
  }
}
