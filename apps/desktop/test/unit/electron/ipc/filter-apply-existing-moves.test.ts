import { beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this fails: a filter applied to existing mail moves a
// DIFFERENT message on the server when the folder was renumbered (UIDVALIDITY)
// before its queued move ran — or, with the queue's check, the move is dropped.
// "Apply to existing" re-files each local row before queuing the server move,
// which clears the row's UID, so the row's id is the only way the queue can
// know which message the move is for.

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  storage: null as unknown,
  syncEngine: null as unknown,
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (name: string, fn: (...a: unknown[]) => unknown) => h.handlers.set(name, fn) },
}));
vi.mock('../../../../electron/shared', () => ({
  requireStorage: () => h.storage,
  getSyncEngine: () => h.syncEngine,
}));
vi.mock('../../../../electron/services/filter-matching', () => ({
  emailsMatchingRule: () => [],
  scanEmailsForFilter: () => [
    { id: 'row-a', folderId: 'f-inbox', uid: 7, tags: '|INBOX|', subject: 'newsletter', fromAddress: 'news@example.test' },
    { id: 'row-b', folderId: 'f-inbox', uid: 8, tags: '|INBOX|', subject: 'newsletter', fromAddress: 'news@example.test' },
  ],
}));

import { registerFilterHandlers } from '../../../../electron/ipc/filter-handlers';

const FOLDERS = [
  { id: 'f-inbox', path: 'INBOX', specialUse: '\\Inbox' },
  { id: 'f-archive', path: 'Archive', specialUse: '\\Archive' },
  { id: 'f-spam', path: 'Spam', specialUse: '\\Junk' },
  { id: 'f-trash', path: 'Trash', specialUse: '\\Trash' },
  { id: 'f-work', path: 'Work' },
];

const rule = (actions: unknown[]) => ({
  id: 'r1', name: 'r', enabled: true, priority: 1, matchType: 'all',
  conditions: [{ field: 'subject', operator: 'contains', value: 'newsletter' }],
  actions, stopProcessing: false, createdAt: 0, updatedAt: 0,
});

describe('filters:applyToExisting — server moves carry the row they are for', () => {
  let engine: Record<string, ReturnType<typeof vi.fn>>;

  beforeEach(() => {
    h.handlers.clear();
    engine = {
      isConnected: vi.fn(() => true),
      markAsRead: vi.fn(async () => 'success'),
      star: vi.fn(async () => 'success'),
      archive: vi.fn(async () => 'success'),
      moveToSpam: vi.fn(async () => 'success'),
      moveToTrash: vi.fn(async () => 'success'),
      move: vi.fn(async () => 'success'),
    };
    h.syncEngine = engine;
    registerFilterHandlers();
  });

  const apply = async (actions: unknown[]) => {
    h.storage = {
      getFolders: async () => FOLDERS,
      getFilterRules: async () => [rule(actions)],
      updateEmail: vi.fn(async () => {}),
    };
    return h.handlers.get('filters:applyToExisting')!({}, 'r1') as Promise<{ success: boolean }>;
  };

  it.each([
    { action: { type: 'archive' }, method: 'archive', args: (uid: number, id: string) => ['INBOX', uid, id] },
    { action: { type: 'moveToSpam' }, method: 'moveToSpam', args: (uid: number, id: string) => ['INBOX', uid, id] },
    { action: { type: 'delete' }, method: 'moveToTrash', args: (uid: number, id: string) => ['INBOX', uid, id] },
    { action: { type: 'moveToFolder', value: 'Work' }, method: 'move', args: (uid: number, id: string) => ['INBOX', uid, 'Work', id] },
  ])('$method sends each row id with its source UID', async ({ action, method, args }) => {
    expect(await apply([action])).toMatchObject({ success: true });
    expect(engine[method].mock.calls).toEqual([args(7, 'row-a'), args(8, 'row-b')]);
  });

  // Flag actions keep the row where it is, so its UID still names it: no id needed.
  it('flag actions send the UID alone', async () => {
    await apply([{ type: 'markRead' }]);
    expect(engine.markAsRead.mock.calls).toEqual([['INBOX', 7], ['INBOX', 8]]);
  });
});
