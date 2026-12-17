import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The core DB's throwing writers for internal values and settings, against the
 * REAL addon (CASA 3.1.4, "a failed write answers false"). What breaks if this
 * file fails: accounts:setActivePointer, appSettings:set and appSettings:delete
 * answer success for a write the database refused — the writers they use do
 * not actually throw, or do not store — or the long-standing best-effort
 * writers (`setMeta`, `setAppSetting`, `deleteAppSetting`) start throwing at
 * the dozens of callers that expect them not to.
 */

const h = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));
vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: () => null }));

async function launch(): Promise<typeof import('../../../../electron/services/core-db')> {
  vi.resetModules();
  return import('../../../../electron/services/core-db');
}

beforeEach(() => { h.dir = mkdtempSync(join(tmpdir(), 'core-db-write-settings-')); });
afterEach(() => { rmSync(h.dir, { recursive: true, force: true }); });

describe('writeMeta / setMeta', () => {
  // Breaks: the throwing writer does not store, or null does not delete.
  it('writeMeta stores what getMeta reads back, and null deletes it', async () => {
    const db = await launch();
    db.writeMeta('active_account_id', 'acct-a');
    db.writeMeta('active_account_id', 'acct-b');
    expect(db.getMeta('active_account_id')).toBe('acct-b');
    db.writeMeta('active_account_id', null);
    expect(db.getMeta('active_account_id')).toBeNull();
    db.getCoreDb().close();
  });

  // THE difference. Breaks: a refused write is reported as stored, or setMeta
  // starts throwing at its callers.
  it('writeMeta throws on a failed write (and an empty key), where setMeta only logs', async () => {
    const db = await launch();
    db.getCoreDb().exec('DROP TABLE registry_meta');
    expect(() => db.writeMeta('k', 'v')).toThrow();
    expect(() => db.writeMeta('k', null)).toThrow();
    expect(() => db.setMeta('k', 'v')).not.toThrow();
    expect(() => db.setMeta('k', null)).not.toThrow();
    expect(() => db.writeMeta('', 'v')).toThrow();
    db.getCoreDb().close();
  });
});

describe('writeAppSetting / setAppSetting / deleteAppSetting', () => {
  // Breaks: the throwing writer does not store, or null does not delete.
  it('writeAppSetting stores what readAppSetting reads back, and null deletes it', async () => {
    const db = await launch();
    db.writeAppSetting('sarvinbox-view-mode', 'vertical');
    db.writeAppSetting('sarvinbox-view-mode', 'horizontal');
    expect(db.readAppSetting('sarvinbox-view-mode')).toBe('horizontal');
    expect(db.getAllAppSettings()).toEqual({ 'sarvinbox-view-mode': 'horizontal' });
    db.writeAppSetting('sarvinbox-view-mode', null);
    expect(db.readAppSetting('sarvinbox-view-mode')).toBeNull();
    db.getCoreDb().close();
  });

  // THE difference. Breaks: a refused write or delete is reported as done, or the
  // best-effort writers start throwing.
  it('writeAppSetting throws on a failed write or delete (and an empty key), where the others only log', async () => {
    const db = await launch();
    db.getCoreDb().exec('DROP TABLE app_settings');
    expect(() => db.writeAppSetting('k', 'v')).toThrow();
    expect(() => db.writeAppSetting('k', null)).toThrow();
    expect(() => db.setAppSetting('k', 'v')).not.toThrow();
    expect(() => db.deleteAppSetting('k')).not.toThrow();
    expect(() => db.writeAppSetting('', 'v')).toThrow();
    // The best-effort writers still ignore an empty key.
    expect(() => db.setAppSetting('', 'v')).not.toThrow();
    expect(() => db.deleteAppSetting('')).not.toThrow();
    db.getCoreDb().close();
  });
});
