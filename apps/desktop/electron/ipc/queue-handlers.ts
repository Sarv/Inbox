/**
 * Queue IPC Handlers
 *
 * Surfaces the two retry queues to the renderer so failures aren't invisible:
 *  - outbox:*  → the SMTP send outbox (pending_sends)
 *  - opqueue:* → dead-lettered IMAP operations (pending_operations, status=failed)
 *
 * Each handler follows the repo convention: requireStorage() + try/catch +
 * { success, data? , error? }.
 *
 * Row ids are numbers in ONE account's database, so every action on a row
 * names the account whose row it is (`accountId`, which the lists below hand
 * out with each row) and is resolved strictly — exactly that account, or an
 * error; never the account that happens to be active (outbox-target.ts).
 *
 * The SENDS lists, counts and whole-outbox actions cover every OPEN account's
 * outbox, the active one's first: a reply sent as another account (All
 * Inboxes) and scheduled, held or retrying lives in that account's outbox, and
 * the Outbox must show it, and Retry all must reach it. The failed IMAP
 * actions are still the active account's.
 */

import { accountLogLabel, createLogger, failureCause } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { resolveNamedOrActiveAccountTarget } from '../services/account-target';
import { listRegistryAccounts } from '../services/accounts-registry';
import { isSendingConnected, notifyOutboxChanged, openOutboxes, retryEveryOutbox, retryOutboxOf, type OpenOutbox } from '../services/outbox-service';
import { requireOutboxAccount, requireOutboxOwner, requireOutboxQueueFor, requireOutboxStorageFor } from '../services/outbox-target';
import { requireStorage, getSyncEngine, getStorage, getCurrentAccountId } from '../shared';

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

export function registerQueueHandlers(): void {
  // ========== Outbox (SMTP sends) ==========

  /** Every send in every open outbox (the active account's first), shaped for display. */
  ipcMain.handle('outbox:list', async () => {
    try {
      const active = getStorage();
      const read = await readOpenOutboxes((outbox) => outbox.storage.getAllSends());
      // Another account's rows say whose they are, for the reader: the address
      // the account was added with (display only — the actions name the id).
      const others = read.filter(({ outbox }) => (outbox.storage as unknown) !== active);
      const addressOf = new Map<string, string>(
        others.length ? listRegistryAccounts().map((account) => [account.id, account.email]) : [],
      );
      const data = read.flatMap(({ outbox, value }) => value.map((s) => {
        const payload = (s.payload ?? {}) as { to?: string[] | string; subject?: string };
        const otherAccount = (outbox.storage as unknown) !== active;
        return {
          id: s.id,
          // Whose row this is: named back on every action on it.
          accountId: outbox.accountId,
          // A row of an account other than the active one, and that account's address.
          otherAccount,
          accountEmail: otherAccount && outbox.accountId ? addressOf.get(outbox.accountId) ?? '' : '',
          to: Array.isArray(payload.to) ? payload.to.join(', ') : payload.to ?? '',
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
          createdAt: s.createdAt,
        };
      }));
      return { success: true, data };
    } catch (error) {
      return { success: false, error: (error as Error).message };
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
      const p = (send.payload ?? {}) as {
        to?: string[]; cc?: string[]; bcc?: string[];
        subject?: string; body?: string; htmlBody?: string;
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
          to: p.to ?? [],
          cc: p.cc ?? [],
          bcc: p.bcc ?? [],
          subject: p.subject ?? '',
          body: p.body ?? '',
          htmlBody: p.htmlBody ?? '',
          status: send.status,
          lastError: send.lastError ?? null,
          createdAt: send.createdAt,
          attachments: (p.attachments ?? []).map((a) => ({
            filename: a.filename ?? '(unnamed)',
            contentType: a.contentType ?? 'application/octet-stream',
            size: sizeOf(a),
          })),
        },
      };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  /** Pending + failed counts for the Outbox badge, over every open outbox. */
  ipcMain.handle('outbox:counts', async () => {
    try {
      const read = await readOpenOutboxes((outbox) => outbox.storage.getPendingSendCounts());
      const data = read.reduce(
        (sum, { value }) => ({ pending: sum.pending + value.pending, failed: sum.failed + value.failed }),
        { pending: 0, failed: 0 },
      );
      return { success: true, data };
    } catch (error) {
      return { success: false, error: (error as Error).message };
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
      if (delivered || before.status === 'executing') {
        const outcome: RetryOutcome = delivered ? 'sent' : 'queued';
        return { success: true, data: { outcome, connected, lastError: null, drained: { sent: 0, queued: 0, failed: 0 } } };
      }
      await storage.resetPendingSend(id);
      // That account's queue: the active one's drain would not reach this row.
      // Another account's sending is connected first, from its own saved
      // settings, when nothing has connected it yet (outbox-service).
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
      return { success: false, error: (error as Error).message };
    }
  });

  /**
   * Retry every failed send in every open outbox now. Reports how the whole
   * batch drained, and `connected` only when every account it re-armed can
   * send now.
   */
  ipcMain.handle('outbox:retryAll', async () => {
    try {
      const rearmed = await readOpenOutboxes(async ({ storage }) => {
        const failed = (await storage.getAllSends()).filter((s) => s.status === 'failed');
        for (const s of failed) await storage.resetPendingSend(s.id);
        return failed.length;
      });
      const drained = await retryEveryOutbox();
      const retried = rearmed.reduce((sum, { value }) => sum + value, 0);
      const connected = rearmed.every(({ outbox, value }) => value === 0 || isSendingConnected(outbox.accountId));
      return { success: true, data: { retried, connected, drained } };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  /** Discard a single send from the outbox. */
  ipcMain.handle('outbox:delete', async (_event, id: number, accountId?: string) => {
    try {
      const storage = await requireOutboxStorageFor(accountId);
      await storage.deletePendingSend(id);
      notifyOutboxChanged();
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  // ========== IMAP operation dead-letter queue ==========

  /** Pending + failed counts for IMAP flag/move/delete operations. */
  ipcMain.handle('opqueue:counts', async () => {
    try {
      const storage = requireStorage();
      return { success: true, data: await storage.getPendingOperationCounts() };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  /** List dead-lettered IMAP operations. */
  ipcMain.handle('opqueue:failed', async () => {
    try {
      // Read together, before any await: the rows and the account they belong to.
      const accountId = getCurrentAccountId();
      const storage = requireStorage();
      const failed = await storage.getFailedOperations();
      return { success: true, data: failed.map((op) => ({ ...op, accountId })) };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  /** Re-arm all dead-lettered IMAP operations and drain the queue. */
  ipcMain.handle('opqueue:retry', async () => {
    try {
      const syncEngine = getSyncEngine();
      if (!syncEngine) return { success: false, error: 'Sync engine not available' };
      const count = await syncEngine.retryFailedOperations();
      return { success: true, data: { retried: count } };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  /** Discard every dead-lettered IMAP operation. */
  ipcMain.handle('opqueue:discardAll', async () => {
    try {
      const storage = requireStorage();
      const removed = await storage.deleteFailedOperations();
      notifyOutboxChanged();
      return { success: true, data: { removed } };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });

  /** Re-arm a single dead-lettered IMAP operation and drain the queue. */
  ipcMain.handle('opqueue:retryOne', async (_event, id: number, accountId?: string) => {
    try {
      const owner = requireOutboxOwner(accountId);
      const { syncEngine } = await requireOutboxAccount(owner, () => resolveNamedOrActiveAccountTarget(owner));
      if (!syncEngine) return { success: false, error: 'Sync engine not available' };
      const ok = await syncEngine.retryFailedOperation(id);
      return { success: true, data: { retried: ok ? 1 : 0 } };
    } catch (error) {
      return { success: false, error: (error as Error).message };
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
      return { success: false, error: (error as Error).message };
    }
  });

  /** Discard a single dead-lettered IMAP operation. */
  ipcMain.handle('opqueue:delete', async (_event, id: number, accountId?: string) => {
    try {
      const storage = await requireOutboxStorageFor(accountId);
      await storage.deletePendingOperation(id);
      return { success: true };
    } catch (error) {
      return { success: false, error: (error as Error).message };
    }
  });
}
