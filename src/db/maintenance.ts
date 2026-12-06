import fs from 'node:fs';
import path from 'node:path';
import { openDatabase, type SqliteDatabase } from './database.js';

export interface FullResetOptions {
  db: SqliteDatabase;
  dbPath: string;
  backupPath: string;
  stopRunners: () => Promise<void> | void;
}

export interface FullResetResult {
  db: SqliteDatabase;
  backupPath: string;
}

export function backupDatabase(db: SqliteDatabase, targetPath: string): string {
  if (!targetPath || targetPath.trim().length === 0) {
    throw new Error('Backup targetPath is required');
  }
  const resolved = path.resolve(targetPath);
  fs.mkdirSync(path.dirname(resolved), { recursive: true });
  const escaped = resolved.replace(/'/g, "''");
  db.exec(`VACUUM INTO '${escaped}'`);
  return resolved;
}

export function resetDataOnly(db: SqliteDatabase): void {
  const resetTx = db.transaction((): void => {
    db.exec(`
      DELETE FROM paypay_logs;
      DELETE FROM orders;
      DELETE FROM audit_logs;
      DELETE FROM subscriptions;
      DELETE FROM sessions;
      DELETE FROM groups;
      DELETE FROM products;
      DELETE FROM user_permissions WHERE role != 'admin';
    `);
  }).immediate;

  resetTx();
}

export async function fullResetDatabase(options: FullResetOptions): Promise<FullResetResult> {
  const createdBackupPath = backupDatabase(options.db, options.backupPath);
  await options.stopRunners();

  if (options.db.open) {
    options.db.close();
  }

  if (options.dbPath !== ':memory:' && !options.dbPath.startsWith('file:')) {
    const resolvedDbPath = path.resolve(options.dbPath);
    for (const candidate of [resolvedDbPath, `${resolvedDbPath}-wal`, `${resolvedDbPath}-shm`]) {
      fs.rmSync(candidate, { force: true });
    }
  }

  const freshDb = openDatabase(options.dbPath);
  return {
    db: freshDb,
    backupPath: createdBackupPath,
  };
}
