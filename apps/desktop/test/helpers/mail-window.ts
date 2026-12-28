import type { EmailRecord, ViewFilter } from '@sarvinbox/core';
import { isExcludedFolderCopy } from '@sarvinbox/core/conversation-membership';
import { belongsToSection, sectionMembership, unreadInList } from '@sarvinbox/core/thread-order';
import { vi } from 'vitest';

/**
 * A mailbox behind `window.electronAPI`, for suites that run the REAL store,
 * list, keys and reader against it. Folders are paths; a message is in the
 * folders its tags name. A list answers with whole conversations, as main does.
 */

export const MAILBOX_FOLDERS = ['INBOX', 'Sent', 'Drafts', 'Trash', 'Spam', 'Archive', 'Clients'].map((path) => ({
  id: `f-${path}`, path, name: path, totalCount: 0, unreadCount: 0, serverMessageCount: 0, lastSyncTime: 1,
  specialUse: { Sent: '\\Sent', Drafts: '\\Drafts', Trash: '\\Trash', Spam: '\\Junk', Archive: '\\Archive' }[path] ?? null,
}));

let clock = 0;
/** A message; later calls are newer. */
export const mail = (id: string, threadId: string, tags: string, more: Partial<EmailRecord> = {}): EmailRecord => ({
  id, threadId, tags, messageId: `<${id}@example.test>`, date: 1_700_000_000 + ++clock * 60, subject: `Subject ${threadId}`,
  fromAddress: 'ann@example.test', fromName: 'Ann', toAddress: 'me@example.test', ccAddress: null,
  rawBody: `<p>${id}</p>`, cleanBody: id, hasAttachments: false, ...more,
}) as unknown as EmailRecord;

/** `window.electronAPI` with these calls; everything a suite does not name answers "done, nothing there". */
export function setQuietElectronAPI(spaces: Record<string, Record<string, unknown>>): void {
  const quiet = (known: Record<string, unknown>) => new Proxy(known, {
    get: (target, name: string) => {
      if (!(name in target)) target[name] = name.startsWith('on') ? vi.fn(() => () => {}) : vi.fn(async () => ({ success: true, data: [] }));
      return target[name];
    },
  });
  const known: Record<string, unknown> = Object.fromEntries(Object.entries(spaces).map(([name, calls]) => [name, quiet(calls)]));
  (window as unknown as { electronAPI: unknown }).electronAPI = new Proxy(known, {
    get: (target, name: string) => (target[name] ??= quiet({})),
  });
}

const FOLDER_OF: Record<string, string> = { archive: 'Archive', delete: 'Trash', spam: 'Spam', notspam: 'INBOX' };

export function createMailWindow(messages: EmailRecord[]) {
  const box = { messages: [...messages] };
  const inFolder = (row: EmailRecord, path: string) => (row.tags || '').includes(`|${path}|`);
  const refile = (ids: string[], path: string) => {
    const folder = /\|(INBOX|Sent|Drafts|Trash|Spam|Archive|Clients)(?=\|)/g;
    box.messages = box.messages.map((row) => (ids.includes(row.id) ? { ...row, tags: `|${path}${(row.tags || '').replace(folder, '')}` } : row));
  };
  const page = (rows: EmailRecord[], limit = 50, offset = 0) => {
    const threads = [...new Set([...rows].sort((a, b) => b.date - a.date).map((row) => row.threadId))].slice(offset, offset + limit);
    return { success: true, data: box.messages.filter((row) => threads.includes(row.threadId)).sort((a, b) => b.date - a.date) };
  };

  /** The conversations of an inbox section ('all': of the folder), as main's section queries choose them. */
  const inSection = (filter: string, folderPath = 'INBOX', view: ViewFilter = {}) => {
    const membership = sectionMembership(filter, view.sections);
    const listed = box.messages.filter((row) => inFolder(row, folderPath));
    return listed.filter((row) => {
      const conversation = box.messages.filter((other) => other.threadId === row.threadId);
      const anyLive = (tag: string) => conversation.some((other) => inFolder(other, tag) && !isExcludedFolderCopy(other.tags));
      const { unread, importantUnread } = unreadInList(conversation, folderPath);
      const has = { starred: anyLive('starred'), important: anyLive('important'), unread, important_unread: importantUnread };
      return (view.isUnread === undefined || view.isUnread === unread)
        && !!membership && belongsToSection(membership, (flag) => has[flag]);
    });
  };

  const undoable = new Map<string, EmailRecord[]>();
  const emails = {
    list: vi.fn(async (folderId: string, limit?: number, offset?: number) =>
      page(box.messages.filter((row) => inFolder(row, folderId.replace('f-', ''))), limit, offset)),
    listBySection: vi.fn(async (filter: string, limit?: number, offset?: number, folderPath?: string, view?: ViewFilter) =>
      page(inSection(filter, folderPath, view), limit, offset)),
    sectionCounts: vi.fn(async (filters: string[], folderPath?: string, view?: ViewFilter) => ({
      success: true, data: Object.fromEntries(filters.map((filter) => [filter, new Set(inSection(filter, folderPath, view).map((row) => row.threadId)).size])),
    })),
    getAll: vi.fn(async (limit?: number, offset?: number) => page(box.messages.filter((row) => !inFolder(row, 'Trash') && !inFolder(row, 'Spam')), limit, offset)),
    getThread: vi.fn(async (threadId: string) => ({ success: true, data: box.messages.filter((row) => row.threadId === threadId) })),
    bulkAction: vi.fn(async (ids: string[], action: string, _account?: string, permanent?: boolean) => {
      if (action === 'delete' && permanent) box.messages = box.messages.filter((row) => !ids.includes(row.id));
      else if (FOLDER_OF[action]) refile(ids, FOLDER_OF[action]);
      return { success: true, data: { processedIds: ids, failedIds: [] } };
    }),
    archive: vi.fn(async (id: string, _account?: string) => { refile([id], 'Archive'); return { success: true }; }),
    moveToSpam: vi.fn(async (id: string, _account?: string) => { refile([id], 'Spam'); return { success: true }; }),
    moveFromSpam: vi.fn(async (id: string, _account?: string) => { refile([id], 'INBOX'); return { success: true }; }),
    // As main: moved at once, and held back from the server until `undoDelete` or 5 seconds later.
    moveToTrash: vi.fn(async (id: string, _account?: string) => {
      undoable.set(`undo-${id}`, box.messages);
      refile([id], 'Trash');
      return { success: true, undoId: `undo-${id}` };
    }),
    undoDelete: vi.fn(async (undoId: string) => {
      const id = undoId.replace('undo-', '');
      const before = undoable.get(undoId)?.find((row) => row.id === id);
      if (before) box.messages = box.messages.map((row) => (row.id === id ? before : row));
      return { success: !!before };
    }),
    delete: vi.fn(async (id: string, _account?: string) => { box.messages = box.messages.filter((row) => row.id !== id); return { success: true }; }),
    moveToFolder: vi.fn(async (id: string, folderId: string, _account?: string) => { refile([id], folderId.replace('f-', '')); return { success: true }; }),
    bulkMoveToFolder: vi.fn(async (ids: string[], folderId: string, _account?: string) => { refile(ids, folderId.replace('f-', '')); return { success: true }; }),
    copyToFolder: vi.fn(async (_id: string, _folderId: string, _account?: string) => ({ success: true })),
    bulkCopyToFolder: vi.fn(async (_ids: string[], _folderId: string, _account?: string) => ({ success: true })),
    restoreFromTrash: vi.fn(async (ids: string[], _account?: string) => { refile(ids, 'INBOX'); return { success: true, data: { restoredIds: ids } }; }),
    fetchBody: vi.fn(async (id: string, _account?: string) => ({ success: true, data: box.messages.find((row) => row.id === id) })),
  };
  const folders = { list: vi.fn(async () => ({ success: true, data: MAILBOX_FOLDERS })) };

  setQuietElectronAPI({ emails, folders });

  /** Which folder each message is in now. */
  const where = () => Object.fromEntries(box.messages.map((row) => [row.id, MAILBOX_FOLDERS.find((f) => inFolder(row, f.path))?.path]));
  return { box, emails, folders, where };
}
