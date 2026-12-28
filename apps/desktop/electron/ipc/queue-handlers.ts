/**
 * Queue IPC Handlers
 *
 * Surfaces the two retry queues to the renderer so failures aren't invisible:
 *  - outbox:*  → the SMTP send outbox (pending_sends)
 *  - opqueue:* → dead-lettered IMAP operations (pending_operations, status=failed)
 *
 * Each handler follows the repo convention: requireStorage() + try/catch +
 * { success, data? , error? }. A failure answers a fixed sentence per channel
 * (`ipcFailure`, CASA 6.2.1), never the caught error's text: a database error
 * names its tables and its file.
 *
 * Row ids are numbers in ONE account's database, so every action on a row
 * names the account whose row it is (`accountId`, which the lists below hand
 * out with each row) and is resolved strictly — exactly that account, or an
 * error; never the account that happens to be active (outbox-target.ts).
 *
 * The lists, counts and whole-list actions cover every OPEN account, the active
 * one's first: a reply sent as another account (All Inboxes) and scheduled,
 * held or retrying lives in that account's outbox, and an email of it that was
 * archived there and never reached the server is among that account's failed
 * actions. The Outbox must show both, and Retry all must reach them.
 */

import { ACTION_NOT_PLACED_MESSAGE, accountLogLabel, createLogger, failureCause, isBeingSent, mayHaveBeenSent, messageIdKey, type PendingOperationRecord, type SyncEngine } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { folderPathNames } from '../../src/config/folder-mapping';
import { resolveNamedOrActiveAccountTarget } from '../services/account-target';
import { listRegistryAccounts } from '../services/accounts-registry';
import { isSendingConnected, notifyOutboxChanged, openOutboxes, retryEveryOutbox, retryOutboxOf, type OpenOutbox } from '../services/outbox-service';
import { requireOutboxAccount, requireOutboxOwner, requireOutboxQueueFor, requireOutboxStorageFor } from '../services/outbox-target';
import { requireStorage, getStorage } from '../shared';
import { ipcFailure, publicFailure } from '../utils/ipc-failure';

const logger = createLogger('queue-handlers');

/**
 * Fate of a single send after a manual retry, for a clear UI status message.
 * Only ever asked about a send that WAS in the outbox before the retry: gone
 * afterwards means the drain sent it (an id that names no send is refused up
 * front, never reported as sent).
 */
type RetryOutcome = 'sent' | 'queued' | 'failed';
const outcomeForSend = (send: { status: string; smtpAccepted?: boolean } | undefined): RetryOutcome =>
  !send || send.smtpAccepted ? 'sent' : send.status === 'failed' ? 'failed' : 'queued';

/** What the Failed actions list says for an action the server refused, with no IMAP response code to name. */
export const ACTION_NOT_ACCEPTED_MESSAGE = 'The server did not accept this change.';

/**
 * The response code of a tagged IMAP reply ("NO [TRYCREATE] …" → TRYCREATE,
 * RFC 5530): an atom, not the server's text, so the list may name it. Only a
 * bracket right after the status word counts.
 */
function imapResponseCode(response: string | null | undefined): string | undefined {
  if (!response) return undefined;
  const open = response.indexOf('[');
  if (open < 0 || open > 4) return undefined;
  const close = response.indexOf(']', open);
  if (close < 0) return undefined;
  const atom = response.slice(open + 1, close).split(' ')[0] ?? '';
  return /^[A-Z][A-Z0-9-]{0,39}$/.test(atom) ? atom : undefined;
}

/**
 * What the window is told about a dead-lettered IMAP action (CASA 6.2.1): a
 * fixed sentence for a recognised failure (with its code), or "the server did
 * not accept this change", naming the IMAP response code when there is one.
 * The row's stored text (the client's message, the server's reply, the
 * command we sent) stays in the database: it can quote the server, and the
 * command names the folder and the message.
 */
export function failedActionText(op: { lastError?: string | null; serverResponse?: string | null }): { lastError: string | null; lastErrorCode?: string } {
  if (!op.lastError && !op.serverResponse) return { lastError: null };
  if (op.lastError === ACTION_NOT_PLACED_MESSAGE) return { lastError: ACTION_NOT_PLACED_MESSAGE };
  const code = imapResponseCode(op.serverResponse);
  const fallback = code ? `The server did not accept this change (${code}).` : ACTION_NOT_ACCEPTED_MESSAGE;
  // publicFailure's answer: a fixed sentence (and code), never the stored text.
  const shown = publicFailure(new Error([op.lastError, op.serverResponse].filter(Boolean).join(' ')), fallback);
  return shown.code ? { lastError: shown.message, lastErrorCode: shown.code } : { lastError: shown.message };
}

/** What `outbox:delete` answers for a send that is being transmitted at that moment. */
export const DISCARD_TOO_LATE_MESSAGE = 'This message is already being sent.';

/** The fields of a stored send the Outbox shows. */
interface StoredSend {
  to?: string[] | string; cc?: string[]; bcc?: string[]; subject?: string;
  queued?: { at?: number; onlyTo?: string[] };
}

/**
 * Whom a send in the Outbox still goes to: all its recipients, or only those
 * the server refused while it took the message for the others.
 */
const recipientsOf = ({ to, cc, bcc, queued }: StoredSend): { to: string[]; cc: string[]; bcc: string[] } =>
  (queued?.onlyTo?.length
    ? { to: queued.onlyTo, cc: [], bcc: [] }
    : { to: Array.isArray(to) ? to : to ? [to] : [], cc: cc ?? [], bcc: bcc ?? [] });

/** What `outbox:retry` answers for an id that names no send in the outbox. */
export const RETRY_NOT_IN_OUTBOX_MESSAGE = 'This message is no longer in the Outbox.';

/**
 * Every open outbox, with what reading it gave — `null` for one that could not
 * be read. The ACTIVE account's outbox must be readable (its failure is the
 * caller's error, as it always was); another account's that cannot be read is
 * left out and logged by its label, so one closed database does not hide the
 * rest. With no database open at all, the active-account error is thrown.
 */
async function readOpenOutboxes<T>(read: (outbox: OpenOutbox) => Promise<T>): Promise<Array<{ outbox: OpenOutbox; value: T }>> {
  // Read together, before any await: each database and the account it belongs to.
  const active = getStorage();
  const outboxes = openOutboxes();
  if (outboxes.length === 0) requireStorage();
  const results: Array<{ outbox: OpenOutbox; value: T }> = [];
  for (const outbox of outboxes) {
    try {
      results.push({ outbox, value: await read(outbox) });
    } catch (error) {
      if ((outbox.storage as unknown) === active) throw error;
      logger.warn(`[Outbox] Left out the outbox of ${accountLogLabel(outbox.accountId)}: it could not be read (${failureCause(error)})`);
    }
  }
  return results;
}

/**
 * Whose row it is, for each open outbox: the account's id, named back on every
 * action on the row, and, for one other than the active, the address it was
 * added with (display only).
 */
function rowOwners(outboxes: OpenOutbox[]): (outbox: OpenOutbox) => { accountId: string | null; otherAccount: boolean; accountEmail: string } {
  const active = getStorage();
  const isOther = (outbox: OpenOutbox): boolean => (outbox.storage as unknown) !== active;
  const addressOf = new Map<string, string>(
    outboxes.some(isOther) ? listRegistryAccounts().map((account) => [account.id, account.email]) : [],
  );
  return (outbox) => ({
    accountId: outbox.accountId,
    otherAccount: isOther(outbox),
    accountEmail: isOther(outbox) && outbox.accountId ? addressOf.get(outbox.accountId) ?? '' : '',
  });
}

/** What a failed action shows of the email it is about; empty when that is not stored here (any more). */
interface ActionSubject { subject?: string; sender?: string; folderName?: string; destinationName?: string }

/** Which email each failed action is about, by the action's id: by its row, or by the Message-ID recorded with it. */
async function emailOfActions(storage: OpenOutbox['storage'], ops: PendingOperationRecord[]): Promise<Map<number, ActionSubject>> {
  const folders = await storage.getFolders();
  const names = folderPathNames(folders);
  const folderNames = new Map(folders.map((folder) => [folder.path, names.get(folder.id)]));
  const messageIds = [...new Set(ops.flatMap((op) => op.messageId || []))];
  const byMessageId = new Map((await storage.getRowIdentities?.({ messageIds }) ?? []).map((row) => [messageIdKey(row.messageId), row.id]));
  const emailIdOf = (op: PendingOperationRecord): string | undefined =>
    (op.data as { emailIdsByUid?: Record<string, string> } | null)?.emailIdsByUid?.[op.uid] ?? byMessageId.get(messageIdKey(op.messageId));
  const titles = new Map((await storage.getEmailTitles?.([...new Set(ops.flatMap((op) => emailIdOf(op) ?? []))]) ?? []).map((title) => [title.id, title]));
  return new Map(ops.map((op) => {
    const title = titles.get(emailIdOf(op) ?? '');
    const { destPath, label } = (op.data ?? {}) as { destPath?: string; label?: string };
    return [op.id, {
      ...(title ? { subject: title.subject ?? '', sender: title.fromName || title.fromAddress || '' } : {}),
      folderName: folderNames.get(op.folderPath) ?? op.folderPath,
      ...(destPath || label ? { destinationName: folderNames.get((destPath ?? label)!) ?? destPath ?? label } : {}),
    }];
  }));
}

/**
 * Run `act` on every open account that has failed actions, side by side: one
 * slow server holds back no other account. When one account's fails the answer
 * is that failure, after all of them were tried.
 */
async function withFailedActions(act: (syncEngine: SyncEngine) => Promise<number>): Promise<number> {
  const read = await readOpenOutboxes(async ({ storage }) => (await storage.getPendingOperationCounts()).failed);
  const tried = await Promise.allSettled(read.filter(({ value }) => value > 0).map(async ({ outbox }) => {
    const { syncEngine } = await resolveNamedOrActiveAccountTarget(outbox.accountId);
    if (!syncEngine) throw new Error('No sync engine');
    return act(syncEngine);
  }));
  notifyOutboxChanged();
  const refused = tried.find((result) => result.status === 'rejected');
  if (refused) throw refused.reason;
  return tried.reduce((sum, result) => sum + (result.status === 'fulfilled' ? result.value : 0), 0);
}

export function registerQueueHandlers(): void {
  // ========== Outbox (SMTP sends) ==========

  /** Every send in every open outbox (the active account's first), shaped for display. */
  ipcMain.handle('outbox:list', async () => {
    try {
      const read = await readOpenOutboxes((outbox) => outbox.storage.getAllSends());
      const ownerOf = rowOwners(read.map(({ outbox }) => outbox));
      // The oldest first by the time it was SENT, which a Retry does not change.
      const sentAt = (s: { payload?: unknown; createdAt: number }) => ((s.payload ?? {}) as StoredSend).queued?.at ?? s.createdAt;
      const data = read.flatMap(({ outbox, value }) => [...value].sort((a, b) => sentAt(a) - sentAt(b)).map((s) => {
        const payload = (s.payload ?? {}) as StoredSend;
        const { to, cc, bcc } = recipientsOf(payload);
        return {
          id: s.id,
          ...ownerOf(outbox),
          to: to.join(', '),
          cc: cc.join(', '),
          bcc: bcc.join(', '),
          subject: payload.subject ?? '',
          status: s.status,
          retryCount: s.retryCount,
          lastError: s.lastError ?? null,
          nextRetryAt: s.nextRetryAt ?? null,
          scheduledAt: s.scheduledAt ?? null,
          // Delivered already: SMTP took it and only the Sent-folder copy is
          // outstanding. Without these the Outbox lists a message the recipient
          // has read as if it were still waiting to go out.
          smtpAccepted: s.smtpAccepted ?? false,
          sentAppendPending: s.sentAppendPending ?? false,
          createdAt: sentAt(s),
        };
      }));
      return { success: true, data };
    } catch (error) {
      return ipcFailure('outbox:list', error, 'Could not load the Outbox.');
    }
  });

  /**
   * Full stored content of one queued/failed send, for the Outbox preview. The
   * exact message that WILL be sent (or was attempted) — recipients, subject,
   * body — so the user can see what's sitting in the queue. Attachment bytes are
   * stripped to metadata (name/type/size); we never ship the blobs to the UI.
   */
  ipcMain.handle('outbox:get', async (_event, id: number, accountId?: string) => {
    try {
      const storage = await requireOutboxStorageFor(accountId);
      const send = (await storage.getAllSends()).find((s) => s.id === id);
      if (!send) return { success: false, error: 'Message not found' };
      const p = (send.payload ?? {}) as StoredSend & {
        body?: string; htmlBody?: string;
        attachments?: Array<{ filename?: string; contentType?: string; content?: unknown; encoding?: string }>;
      };
      const sizeOf = (a: { content?: unknown; encoding?: string }): number => {
        const c = a.content;
        if (c == null) return 0;
        if (typeof c === 'string') return a.encoding === 'base64' ? Math.floor((c.length * 3) / 4) : Buffer.byteLength(c);
        if (Buffer.isBuffer(c)) return c.length;
        if (c instanceof Uint8Array) return c.byteLength;
        return 0;
      };
      return {
        success: true,
        data: {
          ...recipientsOf(p),
          subject: p.subject ?? '',
          body: p.body ?? '',
          htmlBody: p.htmlBody ?? '',
          status: send.status,
          lastError: send.lastError ?? null,
          createdAt: p.queued?.at ?? send.createdAt,
          attachments: (p.attachments ?? []).map((a) => ({
            filename: a.filename ?? '(unnamed)',
            contentType: a.contentType ?? 'application/octet-stream',
            size: sizeOf(a),
          })),
        },
      };
    } catch (error) {
      return ipcFailure('outbox:get', error, 'Could not open this message from the Outbox.');
    }
  });

  /**
   * What waits in the Outbox, for the number beside it: the messages, and the
   * actions the server did not take. An action still on its way is not there.
   */
  ipcMain.handle('outbox:counts', async () => {
    try {
      const read = await readOpenOutboxes(async ({ storage }) => ({
        sends: await storage.getPendingSendCounts(),
        actions: await storage.getPendingOperationCounts(),
      }));
      const data = read.reduce(
        (sum, { value: { sends, actions } }) => ({ pending: sum.pending + sends.pending, failed: sum.failed + sends.failed + actions.failed }),
        { pending: 0, failed: 0 },
      );
      return { success: true, data };
    } catch (error) {
      return ipcFailure('outbox:counts', error, 'Could not count the messages in the Outbox.');
    }
  });

  /**
   * Retry a single failed send now. Re-arms the row, drains, then re-reads it to
   * report its precise fate (sent / re-queued / failed again) plus whether SMTP
   * was even connected — so the UI can always show that something happened,
   * instead of a button that appears to do nothing.
   */
  ipcMain.handle('outbox:retry', async (_event, id: number, accountId?: string) => {
    try {
      const { storage, accountId: owner } = await requireOutboxQueueFor(accountId);
      const before = (await storage.getAllSends()).find((s) => s.id === id);
      // Nothing to retry: say so. Reading "not there afterwards" as "sent"
      // told the window a message it never had was delivered.
      if (!before) return { success: false, notFound: true, error: RETRY_NOT_IN_OUTBOX_MESSAGE };
      const connected = isSendingConnected(owner);
      // Already delivered (SMTP took it; only its Sent copy is owed), or being
      // sent right now: putting it back to 'pending' would SEND IT AGAIN, so it
      // is left as it is and reported as what it is.
      const delivered = before.smtpAccepted || before.status === 'append_pending';
      if (delivered || isBeingSent(before)) {
        const outcome: RetryOutcome = delivered ? 'sent' : 'queued';
        return { success: true, data: { outcome, connected, lastError: null, drained: { sent: 0, queued: 0, failed: 0 } } };
      }
      await storage.resetPendingSend(id);
      // That account's queue: the active one's drain would not reach this row.
      // Its account's sending is connected first, from its own saved settings,
      // when it is not (outbox-service).
      const drained = await retryOutboxOf({ accountId: owner, storage: storage as unknown as OpenOutbox['storage'] });
      const after = (await storage.getAllSends()).find((s) => s.id === id);
      return {
        success: true,
        data: {
          outcome: outcomeForSend(after),
          connected: connected || isSendingConnected(owner),
          lastError: after?.lastError ?? null,
          drained,
        },
      };
    } catch (error) {
      return ipcFailure('outbox:retry', error, 'Could not retry sending this message.');
    }
  });

  /**
   * Retry every failed send in every open outbox now, except those that may
   * already have been sent: pressed for the mail that did not leave, it would
   * send these to people a second time. They stay, `maybeSent` says how many,
   * and each has its own Retry. Reports how the whole batch drained, and
   * `connected` only when every account it re-armed can send now.
   */
  ipcMain.handle('outbox:retryAll', async () => {
    try {
      const rearmed = await readOpenOutboxes(async ({ storage }) => {
        const failed = (await storage.getAllSends()).filter((s) => s.status === 'failed');
        const unsent = failed.filter((s) => !mayHaveBeenSent(s));
        for (const s of unsent) await storage.resetPendingSend(s.id);
        return { retried: unsent.length, maybeSent: failed.length - unsent.length };
      });
      const drained = await retryEveryOutbox();
      const retried = rearmed.reduce((sum, { value }) => sum + value.retried, 0);
      const maybeSent = rearmed.reduce((sum, { value }) => sum + value.maybeSent, 0);
      const connected = rearmed.every(({ outbox, value }) => value.retried === 0 || isSendingConnected(outbox.accountId));
      return { success: true, data: { retried, maybeSent, connected, drained } };
    } catch (error) {
      return ipcFailure('outbox:retryAll', error, 'Could not retry the messages in the Outbox.');
    }
  });

  /**
   * Discard a single send from the outbox, unless it is being sent at this
   * moment: it can no longer be held back, so it is left alone and the window
   * is told (`sending`), instead of "discarded" for a message that arrives.
   */
  ipcMain.handle('outbox:delete', async (_event, id: number, accountId?: string) => {
    try {
      const { queue } = await requireOutboxQueueFor(accountId);
      const discarded = await queue.discard(id);
      notifyOutboxChanged();
      return discarded ? { success: true } : { success: false, sending: true, error: DISCARD_TOO_LATE_MESSAGE };
    } catch (error) {
      return ipcFailure('outbox:delete', error, 'Could not discard this message.');
    }
  });

  // ========== IMAP operation dead-letter queue ==========

  /** The dead-lettered IMAP operations of every open account (the active account's first). */
  ipcMain.handle('opqueue:failed', async () => {
    try {
      const read = await readOpenOutboxes(async ({ storage }) => {
        const ops = await storage.getFailedOperations();
        return { ops, emails: ops.length > 0 ? await emailOfActions(storage, ops) : new Map<number, ActionSubject>() };
      });
      const ownerOf = rowOwners(read.map(({ outbox }) => outbox));
      // Without the command we sent and the server's reply (failedActionText).
      return {
        success: true,
        data: read.flatMap(({ outbox, value: { ops, emails } }) => ops.map(({ attemptedCommand: _command, serverResponse, ...op }) => ({
          ...op,
          ...emails.get(op.id),
          ...failedActionText({ lastError: op.lastError, serverResponse }),
          ...ownerOf(outbox),
        }))),
      };
    } catch (error) {
      return ipcFailure('opqueue:failed', error, 'Could not load the actions that failed on the server.');
    }
  });

  /** Re-arm the dead-lettered IMAP operations of every open account and drain their queues. */
  ipcMain.handle('opqueue:retry', async () => {
    try {
      return { success: true, data: { retried: await withFailedActions((syncEngine) => syncEngine.retryFailedOperations()) } };
    } catch (error) {
      return ipcFailure('opqueue:retry', error, 'Could not retry the failed actions.');
    }
  });

  /**
   * Discard every dead-lettered IMAP operation of every open account. The
   * account's own queue does it: the emails go back to how the server has them.
   */
  ipcMain.handle('opqueue:discardAll', async () => {
    try {
      return { success: true, data: { removed: await withFailedActions((syncEngine) => syncEngine.discardFailedOperations()) } };
    } catch (error) {
      return ipcFailure('opqueue:discardAll', error, 'Could not discard the failed actions.');
    }
  });

  /** Re-arm a single dead-lettered IMAP operation and drain the queue. */
  ipcMain.handle('opqueue:retryOne', async (_event, id: number, accountId?: string) => {
    try {
      const owner = requireOutboxOwner(accountId);
      const { syncEngine } = await requireOutboxAccount(owner, () => resolveNamedOrActiveAccountTarget(owner));
      if (!syncEngine) return { success: false, error: 'Sync engine not available' };
      const ok = await syncEngine.retryFailedOperation(id);
      notifyOutboxChanged();
      return { success: true, data: { retried: ok ? 1 : 0 } };
    } catch (error) {
      return ipcFailure('opqueue:retryOne', error, 'Could not retry this action.');
    }
  });

  /** Discard every failed send in every open outbox (queued/accepted sends are left untouched). */
  ipcMain.handle('outbox:discardAll', async () => {
    try {
      const discarded = await readOpenOutboxes(({ storage }) => storage.deleteFailedSends());
      const removed = discarded.reduce((sum, { value }) => sum + value, 0);
      notifyOutboxChanged();
      return { success: true, data: { removed } };
    } catch (error) {
      return ipcFailure('outbox:discardAll', error, 'Could not discard the failed messages.');
    }
  });

  /**
   * Discard a single dead-lettered IMAP operation — only while it is one. A
   * pending or running operation is the user's change still on its way to the
   * server (a move, a flag, a delete), and the Failed list is the only screen
   * that names rows by id: deleting one of those silently undid that change on
   * the server's side. Like `opqueue:retryOne`, an id that is no longer among
   * the failed operations is a no-op (`deleted: 0`), not an error.
   */
  ipcMain.handle('opqueue:delete', async (_event, id: number, accountId?: string) => {
    try {
      const owner = requireOutboxOwner(accountId);
      const { syncEngine } = await requireOutboxAccount(owner, () => resolveNamedOrActiveAccountTarget(owner));
      if (!syncEngine) return { success: false, error: 'Sync engine not available' };
      const deleted = await syncEngine.discardFailedOperations(id);
      notifyOutboxChanged();
      return { success: true, data: { deleted } };
    } catch (error) {
      return ipcFailure('opqueue:delete', error, 'Could not discard this action.');
    }
  });
}
