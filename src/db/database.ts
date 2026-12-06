import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { SCHEMA_SQL } from './schema.js';

export type SqliteDatabase = Database.Database;

export function initializeSchema(db: SqliteDatabase): void {
  db.exec(SCHEMA_SQL);
}

export function openDatabase(dbPath: string): SqliteDatabase {
  if (dbPath !== ':memory:' && !dbPath.startsWith('file:')) {
    const dir = path.dirname(path.resolve(dbPath));
    fs.mkdirSync(dir, { recursive: true });
  }

  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');
  db.pragma('busy_timeout = 5000');
  initializeSchema(db);
  return db;
}
