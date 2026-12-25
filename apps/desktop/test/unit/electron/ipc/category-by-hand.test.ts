import { GMAIL_CATEGORIES_NEED_GOOGLE_MESSAGE, SyncEngine } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * A category chosen by hand in an account that was not connected yet in this
 * run (offline, a sign-in that waits). The real handler, category change and
 * engine; the database and the registry are fakes.
 *
 * What breaks if this file goes red: the choice is refused with "Could not
 * change the category of this email", on an account that keeps it here anyway;
 * or Gmail with an app password refuses it without a word on why.
 */
type Saved = { host?: unknown; authMethod?: unknown } | null;
const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>(),
  saved: {} as Record<string, { host?: unknown; authMethod?: unknown } | null>,
  storage: { getEmail: vi.fn(), getFolder: vi.fn(), getCategoryDefinitions: () => [{ slug: 'finance', name: 'Finance' }], setEmailManualCategories: vi.fn() },
  engine: null as unknown,
}));
vi.mock('electron', () => ({ ipcMain: { handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(name, handler) }, dialog: {}, shell: {}, app: { getPath: () => '/tmp' } }));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.storage, requireSyncEngine: vi.fn(), getMainWindow: () => null, getAccountIdForStorage: () => 'acct-a',
  getSyncEngine: () => h.engine, getStorageFor: vi.fn(), getSyncEngineFor: vi.fn(), getCurrentAccountId: () => 'acct-a',
}));
vi.mock('../../../../electron/services/body-prefetch-scheduler', () => ({ deferBodyPrefetch: vi.fn() }));
vi.mock('../../../../electron/services/accounts-runtime', () => ({ ensureAccountRuntime: vi.fn() }));
vi.mock('../../../../electron/ipc/agent-handlers', () => ({ logUserAction: vi.fn() }));
vi.mock('../../../../electron/services/account-target', () => ({
  resolveNamedOrActiveAccountTarget: async (id?: string) => ({ storage: h.storage, syncEngine: h.engine, accountId: id ?? 'acct-a' }),
  requireTargetAccountId: (id: string) => id,
}));
vi.mock('../../../../electron/services/core-db', () => ({
  getCoreDb: () => ({ prepare: () => ({ all: () => Object.entries(h.saved).map(([id, config]) => ({ id, email: `${id}@example.test`, imap_config: JSON.stringify(config) })) }) }),
}));

import { registerEmailHandlers } from '../../../../electron/ipc/email-handlers';

let queued: ReturnType<typeof vi.fn>;
const choose = (accountId?: string) => h.handlers.get('emails:setCategory')!({}, 'mail', 'finance', true, accountId);
const saveServers = (saved: Record<string, Saved>) => { h.saved = saved; };

beforeEach(() => {
  h.handlers.clear();
  const engine = new SyncEngine({} as never); // never dialled
  queued = vi.fn(async () => 'queued' as const);
  Object.assign(engine, { operationQueue: { setCategorySelection: queued } });
  h.engine = engine;
  h.storage.getEmail.mockReset().mockResolvedValue({ id: 'mail', uid: 5, folderId: 'inbox', tags: '|INBOX|' });
  h.storage.getFolder.mockReset().mockResolvedValue({ path: 'INBOX' });
  h.storage.setEmailManualCategories.mockReset();
  registerEmailHandlers();
});

describe('a category chosen by hand before the first connection', () => {
  // THE regression: what an ordinary account keeps on this computer was refused while offline.
  it('is kept here on an ordinary account, the active one or a named one', async () => {
    saveServers({ 'acct-a': { host: 'imap.example.test' }, 'acct-b': { host: 'mail.example.test' }, 'acct-c': { host: 'imap.sarv.com' } });
    for (const account of [undefined, 'acct-b']) {
      expect(await choose(account)).toEqual({ success: true, data: ['finance'], syncStatus: 'local-only' });
    }
    expect(h.storage.setEmailManualCategories).toHaveBeenCalledTimes(2);
    expect(queued).not.toHaveBeenCalled();
  });

  // Breaks: a server that does keep it never hears of it, because it was not connected that moment.
  it.each([[{ host: 'imap.sarv.com' }], [{ host: 'imap.gmail.com', authMethod: 'oauth2' }]])('waits for the server that keeps it: %o', async (saved) => {
    saveServers({ 'acct-a': saved });
    expect(await choose()).toMatchObject({ success: true, syncStatus: 'queued' });
    expect(queued).toHaveBeenCalledOnce();
  });

  it('is refused on Gmail with an app password, in words that say why', async () => {
    saveServers({ 'acct-a': { host: 'imap.gmail.com', authMethod: 'password' } });
    expect(await choose()).toMatchObject({ success: false, error: GMAIL_CATEGORIES_NEED_GOOGLE_MESSAGE });
    expect(h.storage.setEmailManualCategories).not.toHaveBeenCalled();
  });

  // Not known is not "ordinary": a choice is not kept here silently for a server that may want it.
  it.each([[{}], [{ 'acct-a': null }], [{ 'acct-a': { host: 7 } }]])('is not guessed at when no server is saved: %o', async (saved) => {
    saveServers(saved as Record<string, Saved>);
    expect(await choose()).toMatchObject({ success: false, error: 'Could not change the category of this email.' });
    expect(h.storage.setEmailManualCategories).not.toHaveBeenCalled();
  });
});
