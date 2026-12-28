import { randomUUID } from 'node:crypto';

import { MessageProcessor, messageIdKey, OperationQueue, uidsByStoredId, withFolderSelected, type EmailRecord } from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';

import { FakeImapServer } from '../../../../packages/core/src/test-support/fake-imap-server';

import { openTestAccount, TEST_ACCOUNT_FOLDERS, type TestAccount } from './account-storage';

/**
 * One account as the mail actions in main see it: a real account database, the
 * real durable operation queue, and a fake IMAP server holding the same mail.
 * What a test asserts is what the user has after the action: which folder the
 * mail is in here AND on the server, also after a quit, offline, or before the
 * account's first connect.
 *
 * `engine()` is what `getSyncEngine()` should answer: until {@link connect} the
 * queue knows only the database, as at a start without network.
 */
export interface MailActionAccount {
  storage: SQLiteStorage;
  account: TestAccount;
  server: FakeImapServer;
  engine: () => {
    operationQueue: OperationQueue; isConnected: () => boolean; fetchUidByMessageId: (path: string, messageId: string) => Promise<number | null>;
    connectionPool: { acquire: () => Promise<{ client: FakeImapServer; release: () => void }> };
    markAsRead: (path: string, uid: number, read?: boolean, emailId?: string) => Promise<unknown>;
    markAsStarred: (path: string, uid: number, starred?: boolean, emailId?: string) => Promise<unknown>;
  } & Pick<OperationQueue, typeof QUEUE_METHODS[number]>;
  /** Put one message on the server and in the database; answers its row id. */
  receive: (path: string, over?: Partial<EmailRecord>) => Promise<string>;
  /** Connect the current queue to the server and send what is due. */
  connect: () => Promise<void>;
  /** The sync's comparison of one folder with the server: rows the server no longer has go. */
  reconcile: (path: string) => Promise<void>;
  /** The app is closed and started again: a new queue over the same database. */
  restart: () => void;
  /** The folder path a row is filed in, or null when the row is gone. */
  folderOf: (id: string) => Promise<string | null>;
  /** Message-IDs the server holds in a folder. */
  onServer: (path: string) => string[];
  close: () => Promise<void>;
}

const SERVER_FOLDERS: Array<[string, string]> = [
  ['INBOX', '\\Inbox'], ['Sent', '\\Sent'], ['INBOX.Drafts', '\\Drafts'], ['Trash', '\\Trash'],
];

/** What the sync engine hands on to its queue under the same name. */
const QUEUE_METHODS = [
  'move', 'copy', 'bulkCopy', 'bulkMarkAsRead', 'bulkMarkAsUnread', 'bulkStar', 'bulkUnstar', 'bulkMoveToTrash', 'bulkMoveToSpam', 'bulkMove', 'bulkArchive', 'bulkDelete',
] as const;

/** `extraFolders`: path and special use, beside Inbox, Sent, Drafts and Trash (an account may have no Spam or Archive). */
export async function openMailActionAccount(dir: string, name: string, extraFolders: Array<[string, string | null]> = []): Promise<MailActionAccount> {
  const account = await openTestAccount(dir, name);
  const { storage } = account;
  const server = new FakeImapServer();
  if (extraFolders.length > 0) {
    await storage.syncFolders([...TEST_ACCOUNT_FOLDERS, ...extraFolders.map(([path, specialUse]) => ({
      ...TEST_ACCOUNT_FOLDERS[0], id: `f-${path.toLowerCase()}`, name: path, path, specialUse,
    }))]);
    for (const [path, specialUse] of extraFolders) server.addFolder(path, { specialUse: specialUse ?? undefined, uidValidity: 1 });
  }
  for (const [path, specialUse] of SERVER_FOLDERS) server.addFolder(path, { specialUse, uidValidity: 1 });
  await server.connect({} as never);

  let connected = false;
  const newQueue = () => {
    connected = false;
    const queue = new OperationQueue();
    queue.attachStorage(storage);
    return queue;
  };
  let queue = newQueue();

  return {
    storage, account, server,
    engine: () => ({
      operationQueue: queue, isConnected: () => connected,
      connectionPool: { acquire: async () => ({ client: server, release: () => {} }) },
      markAsRead: (path, uid, read = true, emailId) => (read ? queue.markAsRead(path, uid, emailId) : queue.markAsUnread(path, uid, emailId)),
      markAsStarred: (path, uid, starred = true, emailId) => (starred ? queue.star(path, uid, emailId) : queue.unstar(path, uid, emailId)),
      fetchUidByMessageId: (path, messageId) => withFolderSelected(server as never, path, async () =>
        (await uidsByStoredId(server as never, storage as never, path, [messageId])).get(messageIdKey(messageId))?.[0] ?? null),
      ...(Object.fromEntries(QUEUE_METHODS.map((method) => [method, (queue[method] as (...args: unknown[]) => unknown).bind(queue)])) as Pick<OperationQueue, typeof QUEUE_METHODS[number]>),
    }),
    receive: async (path, over = {}) => {
      const id = over.id ?? randomUUID();
      const messageId = over.messageId ?? `<${id}@test.example>`;
      // What tells a mail from another one with its Message-ID is the same here and there.
      const own = { subject: over.subject ?? `Mail ${id}`, fromAddress: over.fromAddress ?? 'sender@test.example' };
      const uid = server.addMessage(path, { messageId, subject: own.subject, from: own.fromAddress });
      const folder = (await storage.getFolders()).find((f) => f.path === path)!;
      await account.add(over.threadId ?? `thread-${id}`, { id, messageId, uid, folderId: folder.id, tags: `|${path}|`, ...own, ...over });
      return id;
    },
    connect: async () => {
      connected = true;
      queue.initialize({ client: server as never, storage: storage as never, isConnected: () => connected, isSyncing: () => false });
      await queue.loadFromStorage();
      await queue.processQueue();
    },
    reconcile: async (path) => {
      const folder = (await storage.getFolders()).find((f) => f.path === path)!;
      const processor = new MessageProcessor();
      // Wired as in the sync engine: what still waits for the server is left alone.
      processor.setPendingMessageIdsProvider((folderPath) => queue.getPendingMessageIds(folderPath));
      await withFolderSelected(server as never, path, () => processor.syncFlags(server as never, folder, storage as never));
    },
    restart: () => { queue.clear(); queue = newQueue(); },
    folderOf: async (id) => {
      const row = await storage.getEmail(id);
      return row ? (await storage.getFolder(row.folderId))?.path ?? null : null;
    },
    onServer: (path) => server.messageIdsIn(path),
    close: async () => { queue.clear(); await account.close(); },
  };
}
