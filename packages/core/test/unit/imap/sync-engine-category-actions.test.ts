import { describe, expect, it, vi } from 'vitest';

import { GMAIL_CATEGORIES_NEED_GOOGLE_MESSAGE, SyncEngine } from '../../../src/imap/sync-engine';
import type { IMAPConfig } from '../../../src/types/imap';
import { isUserFacingError } from '../../../src/utils/user-facing-error';

function fixture(config: Partial<IMAPConfig> | null, gmail = false) {
  const engine = new SyncEngine({} as never);
  const queue = { setCategorySelection: vi.fn(async () => 'queued' as const),
    applyCategoryLabels: vi.fn(async () => 'success' as const), removeCategoryLabels: vi.fn(async () => 'success' as const),
    markImportant: vi.fn(async () => 'queued' as const) };
  Object.assign(engine, { connectionManager: { imapConfig: config, client: { supportsGmailLabels: () => gmail } }, operationQueue: queue });
  return { engine, queue };
}
const finance = { slug: 'finance', name: 'Finance' };
const promotions = { slug: 'promotions', name: 'Promotions' };
/** The refusal on Gmail with an app password. Changed deliberately: a sentence for the user, who saw only "Could not change the category". */
const needsGoogle = expect.objectContaining({ message: GMAIL_CATEGORIES_NEED_GOOGLE_MESSAGE, code: 'GMAIL_CATEGORY_OAUTH_REQUIRED' });
const oauth = { host: 'imap.gmail.com', authMethod: 'oauth2' as const, resolveBearer: async () => 'unused' };

describe('manual category synchronization capability preflight', () => {
  // Important uses IMAP's native flag and does not depend on Gmail's REST category permission.
  it('allows the independent importance flag without category OAuth requirements', () => {
    expect(() => fixture(null).engine.assertManualCategorySync('important')).not.toThrow();
    expect(() => fixture({ host: 'imap.gmail.com', authMethod: 'password' }).engine.assertManualCategorySync('important')).not.toThrow();
  });

  // A complete manual category snapshot can touch native tabs even for a custom category click.
  it('requires account-bound OAuth for every Gmail manual category edit', () => {
    for (const config of [{ host: 'imap.gmail.com', authMethod: 'password' as const }, { host: 'imap.gmail.com', authMethod: 'oauth2' as const }]) {
      for (const slug of ['finance', 'promotions']) expect(() => fixture(config).engine.assertManualCategorySync(slug)).toThrow(needsGoogle);
    }
    // Breaks: the window shows its general sentence, and the user never learns why.
    let refusal: unknown;
    try { fixture({ host: 'imap.gmail.com', authMethod: 'password' }).engine.assertManualCategorySync('finance'); } catch (error) { refusal = error; }
    expect(isUserFacingError(refusal)).toBe(true);
    expect(() => fixture(oauth).engine.assertManualCategorySync('finance')).not.toThrow();
    expect(() => fixture({ ...oauth, host: 'tenant.example.test' }, true).engine.assertManualCategorySync('social')).not.toThrow();
  });

  // THE regression: an ordinary IMAP account refused every category chosen by hand.
  // The caller asks this first and keeps the choice on this computer when it is false.
  it('knows which servers keep a category on the message', () => {
    expect(fixture({ host: 'imap.example.test' }).engine.serverKeepsCategories()).toBe(false);
    for (const [config, gmail] of [[{ host: 'imap.sarv.com' }, false], [oauth, false], [{ host: 'tenant.example.test' }, true]] as const) {
      expect(fixture(config, gmail).engine.serverKeepsCategories()).toBe(true);
    }
    // Not connected, and no server saved: not known to be an ordinary one, so the refusal below still applies.
    for (const saved of [undefined, null, { host: '' }]) expect(fixture(null).engine.serverKeepsCategories(saved)).toBe(true);
  });

  // Breaks: the mailbox takes an ordinary server's silence for "no categories" and drops the ones set here.
  it('tells the mailbox which kind of server it is, as it is at that moment', () => {
    const storage = { setServerKeepsCategories: vi.fn() };
    const engine = new SyncEngine(storage as never);
    const [keeps] = storage.setServerKeepsCategories.mock.calls[0];
    expect(keeps()).toBe(true); // not connected yet: not known to be an ordinary one
    Object.assign(engine, { connectionManager: { imapConfig: { host: 'imap.example.test' }, client: { supportsGmailLabels: () => false } } });
    expect(keeps()).toBe(false);
  });

  // Breaks: offline at start-up (or with a sign-in that waits) every category chosen by hand is
  // refused, on an ordinary account that keeps it here and on one whose change could wait in the queue.
  it('goes by the saved server until there was a connection, and by the connection from then on', async () => {
    expect(fixture(null).engine.serverKeepsCategories({ host: 'imap.example.test' })).toBe(false);
    for (const saved of [{ host: 'imap.sarv.com', authMethod: 'password' }, { host: 'imap.gmail.com', authMethod: 'oauth2' }]) {
      const { engine, queue } = fixture(null);
      expect(engine.serverKeepsCategories(saved)).toBe(true);
      expect(await engine.setCategorySelection('INBOX', 1, { apply: [finance], remove: [], host: '', mode: 'none' }, saved)).toBe('queued');
      expect(queue.setCategorySelection).toHaveBeenCalledOnce();
    }
    expect(() => fixture(null).engine.assertManualCategorySync('finance', { host: 'imap.gmail.com', authMethod: 'password' })).toThrow(needsGoogle);
    expect(() => fixture(null).engine.assertManualCategorySync('finance', { host: 'imap.gmail.com' })).toThrow(needsGoogle);
    expect(fixture({ host: 'imap.example.test' }).engine.serverKeepsCategories({ host: 'imap.sarv.com' })).toBe(false);
  });

  // Folder-copy fallback cannot claim an in-place category removal on an ordinary IMAP account.
  it('requires a connected account and rejects generic folder-based category correction', () => {
    expect(() => fixture(null).engine.assertManualCategorySync('finance')).toThrow(/Connect/);
    expect(() => fixture({ host: 'imap.example.test' }).engine.assertManualCategorySync('finance')).toThrow(/cannot sync/);
    expect(() => fixture({ host: 'imap.sarv.com' }).engine.assertManualCategorySync('finance')).not.toThrow();
  });
});

describe('manual category and importance public durable actions', () => {
  // Preflight both desired and undesired categories before accepting one durable full snapshot.
  it('submits one complete selection and blocks unsupported accounts before enqueue', async () => {
    const data = { apply: [finance], remove: [promotions], host: 'imap.sarv.com', mode: 'copy' as const };
    const f = fixture({ host: 'imap.sarv.com' });
    expect(await f.engine.setCategorySelection('INBOX', 1413, data)).toBe('queued');
    expect(f.queue.setCategorySelection).toHaveBeenCalledWith('INBOX', 1413, data);
    const denied = fixture({ host: 'imap.gmail.com', authMethod: 'password' });
    await expect(denied.engine.setCategorySelection('INBOX', 1413, data)).rejects.toThrow(needsGoogle);
    expect(denied.queue.setCategorySelection).not.toHaveBeenCalled();
  });

  // Existing AI mirror operations retain their public wrappers and exact UID/payload scope.
  it('forwards legacy apply/remove and independent importance through the queue', async () => {
    const f = fixture({ host: 'imap.sarv.com' });
    const data = { categories: [finance], host: 'imap.sarv.com', mode: 'copy' as const };
    expect(await f.engine.applyCategoryLabels('INBOX', 1413, data)).toBe('success');
    expect(await f.engine.removeCategoryLabels('INBOX', 1413, data)).toBe('success');
    expect(f.queue.applyCategoryLabels).toHaveBeenCalledWith('INBOX', 1413, data);
    expect(f.queue.removeCategoryLabels).toHaveBeenCalledWith('INBOX', 1413, data);
    expect(await f.engine.markImportant('INBOX', 1413)).toBe('queued');
    expect(await f.engine.markImportant('INBOX', 1413, false)).toBe('queued');
    expect(f.queue.markImportant.mock.calls).toEqual([['INBOX', 1413, true], ['INBOX', 1413, false]]);
  });
});
