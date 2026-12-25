/**
 * Real mailboxes sharing one real contact directory, for tests of what main
 * does with contacts: two of them are the smallest case where a contact's
 * numbers and facts come from more than one database.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { EmailRecord, FolderRecord } from '@sarvinbox/core';
import { SQLiteStorage } from '@sarvinbox/storage-node';

export const T0 = 1_770_000_000;

export interface ContactDirectory {
  open: Array<{ accountId: string | null; storage: SQLiteStorage }>;
  mailbox(accountId: string, own?: () => ReadonlySet<string>): Promise<SQLiteStorage>;
  close(): Promise<void>;
}

/** `open` is the list the test's `openAccountStorages` mock answers with. */
export function contactDirectory(open: ContactDirectory['open']): ContactDirectory {
  const dir = mkdtempSync(join(tmpdir(), 'contact-directory-'));
  open.length = 0;
  return {
    open,
    async mailbox(accountId, own) {
      const storage = new SQLiteStorage({
        dbPath: join(dir, `${accountId}.db`), sharedContactsPath: join(dir, 'contacts.db'), accountId, ownAddresses: own,
      });
      await storage.initialize();
      await storage.syncFolders([
        { id: 'f-inbox', name: 'INBOX', path: 'INBOX', specialUse: '\\Inbox' },
        { id: 'f-sent', name: 'Sent', path: 'Sent', specialUse: '\\Sent' },
        { id: 'f-label', name: 'Clients', path: 'Clients', specialUse: null },
      ].map((folder) => ({
        ...folder, parentId: null, uidValidity: 1, lastSyncUid: null, lastSyncTime: null, totalCount: 0, unreadCount: 0,
        subscribed: true, createdAt: T0, updatedAt: T0,
      })) as FolderRecord[]);
      open.push({ accountId, storage });
      return storage;
    },
    async close() {
      for (const { storage } of open) await storage.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

/** One stored message, received unless `over` says otherwise. */
export const mailRecord = (id: string, over: Partial<EmailRecord> = {}): EmailRecord => ({
  id, messageId: `<${id}@mail.test>`, threadId: `t-${id}`, folderId: 'f-inbox', uid: 1, tags: '|INBOX|Clients|',
  subject: `Subject ${id}`, fromAddress: 'asha@client.test', fromName: 'Asha', toAddress: 'me@acme.test', toNames: null,
  ccAddress: null, ccNames: null, bccAddress: null, bccNames: null, replyTo: null, date: T0, receivedDate: T0,
  cleanBody: 'hello', rawBody: 'hello', contentType: 'text', contentHash: id, inReplyTo: null, references: null,
  priority: null, hasAttachments: false, attachmentCount: 0, attachmentNames: null, attachmentSizes: null,
  hasEmbedding: false, embeddingLastGenerated: null, createdAt: T0, updatedAt: T0, ...over,
} as EmailRecord);

/** Let work that yields between pieces finish. */
export const settle = async (turns = 6): Promise<void> => {
  for (let i = 0; i < turns; i += 1) await new Promise((resolve) => setImmediate(resolve));
};
