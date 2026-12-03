import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The core DB's two blob writers, against the REAL addon. What breaks if this
 * file fails: a caller that tells the user something was saved — an approved
 * mail-server certificate (CASA 4.1.2) — uses a write that swallows failure,
 * so "trusted" is reported for a certificate that was never stored; or the
 * ordinary write starts throwing where every other store expects it not to.
 */

const h = vi.hoisted(() => ({ dir: '' }));
vi.mock('electron', () => ({ app: { getPath: () => h.dir } }));
vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: () => null }));

async function launch(): Promise<typeof import('../../../../electron/services/core-db')> {
  vi.resetModules();
  return import('../../../../electron/services/core-db');
}

beforeEach(() => { h.dir = mkdtempSync(join(tmpdir(), 'core-db-write-blob-')); });
afterEach(() => { rmSync(h.dir, { recursive: true, force: true }); });

describe('writeBlob / setBlob', () => {
  // Breaks: the throwing writer does not actually store, or reads back differently.
  it('writeBlob stores what readBlob reads back', async () => {
    const db = await launch();
    db.writeBlob('k', Buffer.from('v1'));
    db.writeBlob('k', Buffer.from('v2'));
    expect(db.readBlob('k')?.toString()).toBe('v2');
    db.getCoreDb().close();
  });

  // THE difference. Breaks: a failed write is reported as stored (writeBlob),
  // or the long-standing best-effort setBlob starts throwing at its callers.
  it('writeBlob throws on a failed write, where setBlob only logs it', async () => {
    const db = await launch();
    db.getCoreDb().exec('DROP TABLE core_blobs');
    expect(() => db.writeBlob('k', Buffer.from('v'))).toThrow();
    expect(() => db.setBlob('k', Buffer.from('v'))).not.toThrow();
    expect(() => db.writeBlob('', Buffer.from('v'))).toThrow();
    db.getCoreDb().close();
  });
});
