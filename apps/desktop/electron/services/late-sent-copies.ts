/**
 * Sent copies that reach this computer after their conversation was deleted.
 *
 * Deleting a conversation takes the user's own replies along. One written on a
 * phone a moment before is not here yet: Sent is read every few minutes, and it
 * then stood in Sent alone, answering mail the user had thrown away. So the
 * deleted mail is remembered for a while, and a reply to it that was sent BEFORE
 * the delete follows it to Trash. Judged when the reply arrives, so an Undo, or
 * mail of the conversation that was kept, leaves the reply where it is.
 */
import {
  accountLogLabel, conversationFoldersOf, createLogger, errorDiagnostic, getEventBus, isSentCopy, isTrashFolder, messageIdKey,
  type EmailRecord,
} from '@sarvinbox/core';

const logger = createLogger('late-sent-copies');

/** Longer than Sent goes unread in an account that is connected (the 5-minute poll). */
export const REMEMBER_DELETED_MS = 15 * 60_000;

interface CopyStorage {
  getEmail(id: string): Promise<EmailRecord | null>;
  getEmailsByMessageIds(ids: string[]): Promise<EmailRecord[]>;
  getEmailsByThread(threadId: string): Promise<EmailRecord[]>;
  getFolders(): Promise<Array<{ id: string; name: string; path: string; specialUse?: string | null }>>;
}

export interface LateSentCopyDeps<S extends CopyStorage, E> {
  /** The account's open runtime; throws for one that is not there any more. */
  resolve(accountId: string): Promise<{ storage: S; syncEngine: E }>;
  /** The delete itself, as the user's own. */
  moveToTrash(storage: S, syncEngine: E, email: EmailRecord): Promise<{ success: boolean }>;
  /** Tells the window that Sent lists one message less. */
  onMoved(accountId: string, folderPath: string): void;
}

type Reply = Pick<EmailRecord, 'inReplyTo' | 'references'>;
const answeredIds = (email: Reply): string[] =>
  [...(email.references ?? '').split(/\s+/), email.inReplyTo ?? ''].filter(Boolean);

export class LateSentCopies<S extends CopyStorage, E> {
  /** Per account: the deleted messages' Message-IDs, and when (Unix seconds) each was deleted. */
  private deleted = new Map<string, Map<string, number>>();
  private listening = false;
  private working: Promise<void> = Promise.resolve();

  constructor(private deps: LateSentCopyDeps<S, E>) {}

  /** The user moved this mail of one account to Trash. */
  noteDeleted(accountId: string | null | undefined, emails: ReadonlyArray<Partial<Pick<EmailRecord, 'messageId'>>>): void {
    if (!accountId) return;
    const now = Date.now();
    this.forgetOld(now);
    const mine = this.deleted.get(accountId) ?? new Map<string, number>();
    for (const { messageId } of emails) if (messageId) mine.set(messageIdKey(messageId), Math.floor(now / 1000));
    if (mine.size > 0) this.deleted.set(accountId, mine);
    this.listen();
  }

  /** Settled once every reply heard of so far has been dealt with. */
  idle(): Promise<void> {
    return this.working;
  }

  private listen(): void {
    if (this.listening) return;
    this.listening = true;
    const arrived = (event: { email?: EmailRecord }) => {
      if (event.email) this.onArrival(event.email);
    };
    getEventBus().on('email:sent-copy', arrived as never);
    getEventBus().on('email:synced', arrived as never);
  }

  private forgetOld(now: number): void {
    const oldest = (now - REMEMBER_DELETED_MS) / 1000;
    for (const [accountId, mine] of this.deleted) {
      for (const [key, at] of mine) if (at < oldest) mine.delete(key);
      if (mine.size === 0) this.deleted.delete(accountId);
    }
  }

  private onArrival(email: EmailRecord): void {
    this.forgetOld(Date.now());
    // The event does not say which account: a row of that id is in one of them.
    for (const [accountId, mine] of this.deleted) {
      if (this.deletedAfter(email, mine) === null) continue;
      this.working = this.working.then(() => this.follow(accountId, mine, email.id)).catch((error) => {
        logger.warn(`[late-sent-copies] ${accountLogLabel(accountId)}: a reply to deleted mail stays in Sent:`, errorDiagnostic(error));
      });
    }
  }

  /** When the mail this one answers was deleted, if this one was sent by then; else null. */
  private deletedAfter(email: Reply & Pick<EmailRecord, 'date'>, mine: ReadonlyMap<string, number>): number | null {
    const times = answeredIds(email).map((id) => mine.get(messageIdKey(id))).filter((at) => at !== undefined);
    if (times.length === 0) return null;
    const at = Math.max(...times);
    return email.date <= at ? at : null;
  }

  private async follow(accountId: string, mine: ReadonlyMap<string, number>, emailId: string): Promise<void> {
    const { storage, syncEngine } = await this.deps.resolve(accountId);
    const email = await storage.getEmail(emailId);
    if (!email || this.deletedAfter(email, mine) === null) return;
    const folders = await storage.getFolders();
    const filedIn = folders.find((folder) => folder.id === email.folderId);
    if (!filedIn || isTrashFolder(filedIn) || !isSentCopy(email.tags, conversationFoldersOf(folders))) return;

    const trash = new Set(folders.filter((folder) => isTrashFolder(folder)).map((folder) => folder.id));
    const answered = (await storage.getEmailsByMessageIds(answeredIds(email))).filter((row) => mine.has(messageIdKey(row.messageId)));
    if (!answered.some((row) => trash.has(row.folderId))) return; // undone
    // Any mail of the conversation still outside Trash: only a part was deleted.
    // Other replies that came in late with this one follow in their own turn.
    const kept = (await storage.getEmailsByThread(email.threadId)).some((row) => {
      if (row.id === email.id || trash.has(row.folderId)) return false;
      const at = this.deletedAfter(row, mine);
      return at === null || (row.receivedDate ?? 0) < at; // here before the delete, and not taken by it
    });
    if (kept) return;
    const { success } = await this.deps.moveToTrash(storage, syncEngine, email);
    if (success) this.deps.onMoved(accountId, filedIn.path);
  }
}
