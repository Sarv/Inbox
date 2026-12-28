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
  getCurrentAccountId: () => null,
  requireStorage: () => h.storage,
  getSyncEngine: () => h.syncEngine,
}));
vi.mock('../../../../electron/services/filter-matching', () => ({
  pagesMatchingRule: async function* () {
    yield [
      { id: 'row-a', folderId: 'f-inbox', uid: 7, tags: '|INBOX|', subject: 'newsletter', fromAddress: 'news@example.test' },
      { id: 'row-b', folderId: 'f-inbox', uid: 8, tags: '|INBOX|', subject: 'newsletter', fromAddress: 'news@example.test' },
    ];
  },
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
      bulkMarkAsRead: vi.fn(async () => 'success'),
      bulkArchive: vi.fn(async () => 'success'),
      bulkMoveToSpam: vi.fn(async () => 'success'),
      bulkMoveToTrash: vi.fn(async () => 'success'),
      bulkMove: vi.fn(async () => 'success'),
    };
    h.syncEngine = engine;
    registerFilterHandlers();
  });

  const apply = async (actions: unknown[]) => {
    h.storage = {
      getFolders: async () => FOLDERS,
      getFilterRules: async () => [rule(actions)],
      updateEmail: vi.fn(async () => {}),
      bulkUpdateTags: vi.fn(async () => {}),
      recalculateFolderCounts: vi.fn(async () => {}),
    };
    return h.handlers.get('filters:applyToExisting')!({}, 'r1') as Promise<{ success: boolean }>;
  };

  it.each([
    // CHANGED (workflow-tools-13): one bulk move per folder instead of one move per email.
    { action: { type: 'archive' }, method: 'bulkArchive', args: ['INBOX', [7, 8], ['row-a', 'row-b']] },
    { action: { type: 'moveToSpam' }, method: 'bulkMoveToSpam', args: ['INBOX', [7, 8], ['row-a', 'row-b']] },
    { action: { type: 'delete' }, method: 'bulkMoveToTrash', args: ['INBOX', [7, 8], ['row-a', 'row-b']] },
    { action: { type: 'moveToFolder', value: 'Work' }, method: 'bulkMove', args: ['INBOX', [7, 8], 'Work', ['row-a', 'row-b']] },
  ])('$method sends each row id with its source UID', async ({ action, method, args }) => {
    expect(await apply([action])).toMatchObject({ success: true });
    // CHANGED: with the change made here (the queue runs it once the moves are on disk), and nothing left in the Outbox when it is refused.
    expect(engine[method].mock.calls).toEqual([[...args, { file: expect.any(Function), takesBack: true }]]);
  });

  // Breaks: a flag for mail whose number is not known here (the row id finds it) is never sent.
  it('flag actions send each row id too', async () => {
    await apply([{ type: 'markRead' }]);
    expect(engine.bulkMarkAsRead.mock.calls).toEqual([['INBOX', [7, 8], ['row-a', 'row-b'], { takesBack: true }]]);
  });
});
