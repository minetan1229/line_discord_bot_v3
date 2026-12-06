import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { validateMasterKey } from '../../src/crypto/index.js';
import {
  GroupsRepository,
  openDatabase,
  PermissionsRepository,
  SessionsRepository,
  SettingsRepository,
  SubscriptionsRepository,
  type SqliteDatabase,
} from '../../src/db/index.js';

describe('schema, permissions, groups, and sessions repositories', () => {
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

  function createFileDb(): SqliteDatabase {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ldb-v3-db-'));
    tempDirs.push(dir);
    const db = openDatabase(path.join(dir, 'test.sqlite'));
    openDbs.push(db);
    return db;
  }

  it('enables WAL mode, foreign keys, busy timeout, and creates all tables and indexes', () => {
    const db = createFileDb();
    expect(db.pragma('journal_mode', { simple: true })).toBe('wal');
    expect(db.pragma('foreign_keys', { simple: true })).toBe(1);
    expect(db.pragma('busy_timeout', { simple: true })).toBe(5000);

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all()
      .map((r) => (r as { name: string }).name);
    for (const expectedTable of [
      'settings',
      'user_permissions',
      'groups',
      'sessions',
      'products',
      'orders',
      'paypay_logs',
      'subscriptions',
      'audit_logs',
    ]) {
      expect(tables).toContain(expectedTable);
    }

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all()
      .map((r) => (r as { name: string }).name);
    for (const expectedIndex of [
      'idx_sessions_group_active',
      'idx_sessions_pool_stock',
      'idx_sessions_owner',
      'idx_sessions_reserved_until',
      'idx_orders_status',
      'idx_subscriptions_due',
      'idx_subscriptions_user',
      'idx_audit_logs_cat_created',
      'idx_audit_logs_created',
    ]) {
      expect(indexes).toContain(expectedIndex);
    }
  });

  it('supports SettingsRepository plain and encrypted CRUD', () => {
    const db = createFileDb();
    const key = validateMasterKey('c'.repeat(64));
    const settings = new SettingsRepository(db, key);

    settings.set('guild_id', 'g-123', 1000);
    expect(settings.get('guild_id')).toBe('g-123');
    expect(settings.getRecord('guild_id')?.updated_at).toBe(1000);

    settings.setEncrypted('fivesim_api_key_enc', 'secret-5sim', undefined, 2000);
    const rawStored = settings.get('fivesim_api_key_enc');
    expect(rawStored).not.toBeNull();
    expect(rawStored).not.toContain('secret-5sim');
    expect(settings.getEncrypted('fivesim_api_key_enc')).toBe('secret-5sim');
    expect(settings.listAll()).toHaveLength(2);
    expect(settings.delete('guild_id')).toBe(true);
    expect(settings.get('guild_id')).toBeNull();
  });

  it('enforces atomic initial admin claim and group management permissions', () => {
    const db = createFileDb();
    const perms = new PermissionsRepository(db);
    const groups = new GroupsRepository(db);
    const subs = new SubscriptionsRepository(db);

    expect(perms.hasAdmin()).toBe(false);
    expect(perms.claimInitialAdmin('admin-1', 1000)).toBe(true);
    expect(perms.hasAdmin()).toBe(true);
    expect(perms.isAdmin('admin-1')).toBe(true);
    expect(perms.claimInitialAdmin('admin-2', 2000)).toBe(false);
    expect(perms.seedInitialAdmin('admin-3', 3000)).toBe(false);
    expect(perms.isAdmin('admin-2')).toBe(false);

    const g1 = groups.createGroup({
      groupId: 'grp-1',
      name: 'Group 1',
      botType: 'bot',
      obMid: 'u-ob-1',
      ownerDiscordId: 'owner-1',
      createdAt: 1000,
    });

    expect(perms.canManageGroup('admin-1', g1.group_id, 5000)).toBe(true);
    expect(perms.canManageGroup('owner-1', g1.group_id, 5000)).toBe(false);

    perms.grantPermission({
      discordUserId: 'owner-1',
      role: 'bot_ob',
      maxGroups: 2,
      expiresAt: 6000,
      grantedBy: 'admin-1',
      now: 1000,
    });
    expect(perms.canManageGroup('owner-1', g1.group_id, 5000)).toBe(true);
    expect(perms.canManageGroup('owner-1', g1.group_id, 7000)).toBe(false);
    expect(perms.canManageGroup('other-user', g1.group_id, 5000)).toBe(false);

    subs.assignSubscription({
      subId: 'sub-1',
      discordUserId: 'owner-1',
      groupId: g1.group_id,
      monthlyPriceJpy: 1000,
      days: 30,
      now: 7000,
    });
    expect(perms.canManageGroup('owner-1', g1.group_id, 7500)).toBe(true);

    expect(perms.revokePermission('owner-1')).toBe(true);
    expect(perms.getPermission('owner-1')).toBeNull();
  });

  it('enforces group owner isolation, unique line_gid bind, autocomplete limit 25, and ON DELETE SET NULL pool fallback', () => {
    const db = createFileDb();
    const groups = new GroupsRepository(db);
    const sessions = new SessionsRepository(db);

    const g1 = groups.createGroup({
      groupId: 'grp-a',
      name: 'Alpha Group',
      botType: 'bot',
      obMid: 'mid-1',
      ownerDiscordId: 'user-a',
      createdAt: 100,
    });
    const g2 = groups.createGroup({
      groupId: 'grp-b',
      name: 'Beta Group',
      botType: 'self',
      obMid: 'mid-2',
      ownerDiscordId: 'user-b',
      createdAt: 200,
    });

    const bound = groups.bindLineGid(g1.group_id, 'c-line-1');
    expect(bound?.line_gid).toBe('c-line-1');
    expect(groups.getGroupByLineGid('c-line-1')?.group_id).toBe(g1.group_id);
    expect(() => groups.bindLineGid(g2.group_id, 'c-line-1')).toThrow();

    expect(groups.listGroups({ isAdmin: false, ownerDiscordId: 'user-a' })).toHaveLength(1);
    expect(groups.listGroups({ isAdmin: true })).toHaveLength(2);
    expect(groups.countOwnedGroups('user-a')).toBe(1);

    const s1 = sessions.createSession({
      uuid: 'sess-1',
      mid: 'same-mid',
      displayName: 'hex_one',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      ownerDiscordId: 'user-a',
      groupId: g1.group_id,
      createdAt: 100,
    });
    const s2 = sessions.createSession({
      uuid: 'sess-2',
      mid: 'same-mid',
      displayName: 'hex_two',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      ownerDiscordId: 'user-a',
      groupId: g1.group_id,
      createdAt: 200,
    });
    expect(s1.mid).toBe(s2.mid);

    expect(groups.deleteGroup(g1.group_id)).toBe(true);
    const reloadedS1 = sessions.getSession('sess-1');
    const reloadedS2 = sessions.getSession('sess-2');
    expect(reloadedS1?.group_id).toBeNull();
    expect(reloadedS2?.group_id).toBeNull();

    for (let i = 0; i < 30; i++) {
      groups.createGroup({
        name: `Bulk Group ${i}`,
        botType: 'bot',
        obMid: `mid-${i}`,
        ownerDiscordId: 'user-a',
        createdAt: 1000 + i,
      });
    }
    expect(groups.autocompleteGroups('Bulk', { isAdmin: false, ownerDiscordId: 'user-a' })).toHaveLength(25);
    expect(groups.autocompleteGroups('Bulk', { isAdmin: false, ownerDiscordId: 'user-b' })).toHaveLength(0);
  });

  it('orders responders by priority ASC then created_at ASC and manages stock/billing pauses', () => {
    const db = createFileDb();
    const groups = new GroupsRepository(db);
    const sessions = new SessionsRepository(db);

    const grp = groups.createGroup({
      groupId: 'grp-resp',
      name: 'Responder Group',
      botType: 'bot',
      obMid: 'ob-1',
      ownerDiscordId: 'owner-1',
      createdAt: 100,
    });

    sessions.createSession({
      uuid: 'bot-low-prio',
      displayName: 'hex_low',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      ownerDiscordId: 'owner-1',
      groupId: grp.group_id,
      priority: 200,
      createdAt: 50,
    });
    sessions.createSession({
      uuid: 'bot-high-newer',
      displayName: 'hex_high_new',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      ownerDiscordId: 'owner-1',
      groupId: grp.group_id,
      priority: 10,
      createdAt: 300,
    });
    sessions.createSession({
      uuid: 'bot-high-older',
      displayName: 'hex_high_old',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'active',
      ownerDiscordId: 'owner-1',
      groupId: grp.group_id,
      priority: 10,
      createdAt: 200,
    });
    sessions.createSession({
      uuid: 'bot-manual-sleep',
      displayName: 'hex_sleep',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'sleep',
      pausedReason: 'manual',
      ownerDiscordId: 'owner-1',
      groupId: grp.group_id,
      priority: 1,
      createdAt: 10,
    });

    expect(sessions.findActiveResponder(grp.group_id)?.uuid).toBe('bot-high-older');
    expect(sessions.countActiveInGroup(grp.group_id)).toBe(3);

    sessions.updateSessionStatus('bot-high-older', 'sleep', 'manual');
    expect(sessions.findActiveResponder(grp.group_id)?.uuid).toBe('bot-high-newer');

    expect(sessions.pauseActiveByGroupForBilling(grp.group_id)).toBe(2);
    expect(sessions.findActiveResponder(grp.group_id)).toBeNull();

    expect(sessions.resumeBillingPausedByGroup(grp.group_id)).toBe(2);
    expect(sessions.getSession('bot-manual-sleep')?.status).toBe('sleep');
    expect(sessions.getSession('bot-high-older')?.status).toBe('sleep');
    expect(sessions.findActiveResponder(grp.group_id)?.uuid).toBe('bot-high-newer');

    sessions.createSession({
      uuid: 'stock-1',
      displayName: 'hex_stock_1',
      purpose: 'stock',
      type: 'bot',
      device: 'ANDROID',
      status: 'stock',
      ownerDiscordId: null,
      groupId: null,
      createdAt: 100,
    });
    sessions.createSession({
      uuid: 'owned-pool',
      displayName: 'hex_owned',
      purpose: 'managed',
      type: 'bot',
      device: 'DESKTOPWIN',
      status: 'sleep',
      ownerDiscordId: 'owner-1',
      groupId: null,
      createdAt: 100,
    });

    expect(sessions.countAvailableStock()).toBe(1);
    const reserved = sessions.reserveStockSession(5000);
    expect(reserved?.uuid).toBe('stock-1');
    expect(reserved?.status).toBe('reserved');
    expect(sessions.countAvailableStock()).toBe(0);

    expect(sessions.releaseExpiredReservations(4999)).toBe(0);
    expect(sessions.releaseExpiredReservations(5000)).toBe(1);
    expect(sessions.countAvailableStock()).toBe(1);
    expect(sessions.getSession('stock-1')?.reserved_until).toBeNull();
  });
});
