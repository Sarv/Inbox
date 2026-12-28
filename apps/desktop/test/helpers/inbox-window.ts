import type { EmailRecord, ViewFilter } from '@sarvinbox/core';
import { vi } from 'vitest';

import type { TestAccount } from './account-storage';
import { setQuietElectronAPI } from './mail-window';

/**
 * Inbox and All Inboxes with nothing invented between the window and the mail:
 * the REAL store and list over REAL account databases, All Inboxes through
 * main's own handlers. For what no single layer can show: that both views list
 * the same mail in the same order, and that neither shows the other's.
 *
 * The suite registers the handlers itself (it needs its own `vi.mock` of what
 * they import) and passes them as `invoke`.
 */
export interface InboxWindowAccount {
  id: string;
  mail: TestAccount;
  /** Not in All Inboxes when false. */
  includeInUnified?: boolean;
}

const FOLDER_OF: Record<string, string> = { archive: 'Archive', delete: 'Trash', spam: 'Spam', notspam: 'INBOX' };
const FOLDER_TAG = /\|(INBOX|Sent|Trash|Spam|Archive)(?=\|)/;

export const INBOX_WINDOW_FOLDERS = ['INBOX', 'Sent', 'Archive', 'Trash'].map((path) => ({
  id: `f-${path.toLowerCase()}`, path, name: path === 'INBOX' ? 'Inbox' : path, totalCount: 0, unreadCount: 0, serverMessageCount: 0, lastSyncTime: 1,
  specialUse: { INBOX: '\\Inbox', Sent: '\\Sent', Archive: '\\Archive', Trash: '\\Trash' }[path] ?? null,
}));

export function createInboxWindow(accounts: InboxWindowAccount[], invoke: (channel: string, ...args: unknown[]) => Promise<any>) {
  const byId = new Map(accounts.map((account) => [account.id, account.mail]));
  const world = {
    /** The account Inbox reads: the one main was last switched to. */
    active: accounts[0].id,
    /** Accounts whose own Inbox cannot be read. (For All Inboxes the suite breaks the account in `invoke`.) */
    unreadable: new Set<string>(),
    /** Set: every read waits for it, so a test sees the screen before the answer. */
    held: null as Promise<void> | null,
    /** Set: every read looks at the mail now and is answered after it, so mail can change behind its answer. */
    late: null as Promise<void> | null,
    /** Reads of a page, in any scope. */
    reads: 0,
  };
  const read = async <T>(answer: () => Promise<T>): Promise<T> => {
    world.reads += 1;
    if (world.held) await world.held;
    const { late } = world;
    const data = await answer();
    if (late) await late;
    return data;
  };
  const active = () => {
    if (world.unreadable.has(world.active)) throw new Error('cannot read');
    return byId.get(world.active)!.storage as any;
  };
  const answer = async (data: () => Promise<unknown>) => {
    try { return { success: true, data: await data() }; } catch { return { success: false, error: 'Could not load this part of your inbox.' }; }
  };
  const retag = async (accountId: string | undefined, ids: string[], change: (tags: string) => string) => {
    const { storage } = byId.get(accountId ?? world.active)!;
    const processedIds: string[] = [];
    for (const id of ids) {
      const email = await storage.getEmail(id);
      if (!email) continue; // Not in this account: main finds nothing to change.
      await storage.updateEmail(id, { tags: change(email.tags) });
      processedIds.push(id);
    }
    return { success: true, data: { processedIds, failedIds: ids.filter((id) => !processedIds.includes(id)) } };
  };
  const flag = (name: string, on: boolean) => (tags: string) => (on === tags.includes(`|${name}|`) ? tags : on ? `${tags}${name}|` : tags.replace(`|${name}|`, '|'));
  const moveTo = (path: string) => (tags: string) => tags.replace(FOLDER_TAG, `|${path}`);

  const emails = {
    listBySection: vi.fn((filter: string, limit: number, offset: number, folderPath?: string, viewFilter?: ViewFilter) =>
      read(() => answer(() => active().getEmailsBySection(filter, { limit, offset, folderPath, viewFilter })))),
    sectionCounts: vi.fn((filters: string[], folderPath?: string, viewFilter?: ViewFilter) =>
      answer(() => active().getSectionCounts(filters, folderPath, viewFilter))),
    get: vi.fn(async (id: string, accountId?: string) => ({ success: true, data: await (byId.get(accountId ?? world.active)!.storage as any).getEmail(id) })),
    getThread: vi.fn(async (threadId: string, accountId?: string) => ({ success: true, data: await (byId.get(accountId ?? world.active)!.storage as any).getEmailsByThread(threadId) })),
    markRead: vi.fn((id: string, on: boolean, accountId?: string) => retag(accountId, [id], flag('read', on))),
    markStarred: vi.fn((id: string, on: boolean, accountId?: string) => retag(accountId, [id], flag('starred', on))),
    archive: vi.fn((id: string, accountId?: string) => retag(accountId, [id], moveTo('Archive'))),
    moveToSpam: vi.fn((id: string, accountId?: string) => retag(accountId, [id], moveTo('Spam'))),
    moveToTrash: vi.fn(async (id: string, accountId?: string) => ({ ...await retag(accountId, [id], moveTo('Trash')), undoId: `${accountId ?? world.active} ${id}` })),
    undoDelete: vi.fn(async (undoId: string) => { const [accountId, id] = undoId.split(' '); return retag(accountId, [id], moveTo('INBOX')); }),
    bulkAction: vi.fn(async (ids: string[], action: string, accountId?: string) => retag(accountId, ids,
      action === 'markRead' || action === 'markUnread' ? flag('read', action === 'markRead')
        : action === 'star' || action === 'unstar' ? flag('starred', action === 'star') : moveTo(FOLDER_OF[action]))),
  };
  setQuietElectronAPI({
    emails,
    folders: { list: vi.fn(async () => ({ success: true, data: INBOX_WINDOW_FOLDERS })) },
    accounts: {
      unifiedSection: vi.fn((request: unknown) => read(() => invoke('accounts:unifiedSection', request))),
      unifiedSectionCounts: vi.fn((request: unknown) => invoke('accounts:unifiedSectionCounts', request)),
      unifiedInbox: vi.fn((request: unknown) => read(() => invoke('accounts:unifiedInbox', request))),
      // As main: which account Inbox reads from now on.
      setActive: vi.fn(async (id: string) => { world.active = id; return { success: true }; }),
    },
  });

  /** The accounts as the store lists them. */
  const listed = accounts.map(({ id, includeInUnified }) => ({ id, email: `${id}@example.test`, provider: 'imap', ...(includeInUnified === undefined ? {} : { includeInUnified }) }));
  /** Which folder a message is in now, in the account's own database. */
  const folderOf = async (accountId: string, id: string): Promise<string | undefined> =>
    FOLDER_TAG.exec((await byId.get(accountId)!.storage.getEmail(id) as EmailRecord).tags)?.[1];
  return { world, emails, listed, folderOf };
}
