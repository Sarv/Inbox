import { afterEach, beforeEach, expect, it, vi } from 'vitest';

// A folder the user called "All Mail", with the real rule for what Gmail's is.
// What breaks if this file goes red: the older mail of every other folder is not
// downloaded, search does not find it and the folders show no counts.

const h = vi.hoisted(() => ({ storage: null as unknown, engine: null as unknown }));
vi.mock('../../../../electron/shared', () => ({
  getStorage: () => h.storage,
  getSyncEngine: () => h.engine,
  getAllAccountRuntimes: () => [],
  getCurrentAccountId: () => 'work',
  sendToWindow: () => undefined,
}));
vi.mock('../../../../electron/services/bulk-backfill', () => ({ maybeBackfillBulk: async () => undefined }));
vi.mock('../../../../electron/services/core-db', () => ({ getMeta: () => null, setMeta: () => undefined }));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

const downloaded = async (allMail: { path: string; specialUse?: string }) => {
  const folders = [{ path: 'INBOX' }, allMail, { path: 'Many' }]
    .map((folder) => ({ subscribed: true, backfillComplete: false, serverMessageCount: 100, ...folder }));
  const paths: string[] = [];
  h.storage = { getFolders: async () => folders };
  h.engine = {
    isConnected: () => true,
    drainFolderChunk: async () => ({ done: true, remaining: 0 }),
    backfillOlderChunk: async (path: string) => {
      paths.push(path);
      folders.find((folder) => folder.path === path)!.backfillComplete = true;
      return { done: true };
    },
  };
  vi.resetModules();
  const scheduler = await import('../../../../electron/services/backfill-scheduler');
  scheduler.startBackfillScheduler();
  await vi.advanceTimersByTimeAsync(300_000);
  scheduler.stopBackfillScheduler();
  return paths.sort();
};

it('downloads every folder beside one of the user called "All Mail"', async () => {
  expect(await downloaded({ path: 'Reports/All Mail' })).toEqual(['INBOX', 'Many', 'Reports/All Mail']);
});

// Breaks: every Gmail message is downloaded once per label it carries.
it("downloads Gmail's All Mail alone, which holds it all", async () => {
  expect(await downloaded({ path: '[Gmail]/All Mail' })).toEqual(['[Gmail]/All Mail']);
  expect(await downloaded({ path: '[Gmail]/Alle Nachrichten', specialUse: '\\All' })).toEqual(['[Gmail]/Alle Nachrichten']);
});

// Breaks: the folder check downloads every Gmail label, Spam, or a folder the user switched off;
// or it leaves out one whose mail All Email and search should have.
it('keeps complete the folders whose mail is wanted', async () => {
  const { foldersKeptComplete } = await import('../../../../electron/services/backfill-scheduler');
  const kept = (...folders: object[]) => foldersKeptComplete(folders).map((folder) => folder.path).sort();
  const own = [{ path: 'INBOX' }, { path: 'Projects' }, { path: 'Trash', specialUse: '\\Trash' }, { path: 'Junk', specialUse: '\\Junk' }, { path: 'Off', syncEnabled: false }, { path: 'Gone', subscribed: false }];
  expect(kept(...own)).toEqual(['INBOX', 'Projects', 'Trash']);
  expect(kept(...own, { path: '[Gmail]/All Mail', specialUse: '\\All' })).toEqual(['Trash', '[Gmail]/All Mail']);
  expect(kept()).toEqual([]);
});
