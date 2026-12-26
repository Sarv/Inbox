/**
 * Miscellaneous IPC Handlers
 *
 * Handles: signatures, sender stats, snooze, spammers.
 *
 * A failure answers with a fixed sentence per channel (`ipcFailure`), never
 * the caught error's message (CASA 6.2.1): a storage error can name the
 * database's tables or the file it lives in.
 *
 * Removed in 1.5.4 because nothing in the app called them (less IPC surface):
 * signatures:getBySelector, processor:processEmails, processor:processEmail,
 * sender:setVip, sender:setBlocked, sender:listBlocked, snooze:list,
 * snooze:get, snooze:checkDue (the snooze checker service wakes due mail),
 * spammers:isSpammer, spammers:count.
 */

import { conversationFoldersOf, isDeletedOrJunkCopy, readRecipients, UserFacingError } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { openAccountStorages, requireNamedOrActiveStorage } from '../services/account-target';
import { readOwnAddresses } from '../services/accounts-registry';
import { hasNoMailbox } from '../services/no-mailbox';
import { blockSender } from '../services/spam-verdict-actions';
import { unifiedSnoozedCount, unifiedSnoozedPage } from '../services/unified-inbox';
import { requireStorage } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

/** Why a typed sender was not blocked: text that is no address, or more than one. */
export const NOT_AN_ADDRESS_MESSAGE = 'This is not an email address. Enter one address, like name@example.com.';

/**
 * The one person a typed sender names (`x@y.com`, `Name <x@y.com>`), read as a
 * recipient is. Anything else would sit in the list and block nobody.
 */
function typedSender(text: unknown): { name: string; address: string } {
  const { recipients: [person, ...more] } = readRecipients(typeof text === 'string' ? [text] : []);
  if (!person || more.length > 0) throw new UserFacingError(NOT_AN_ADDRESS_MESSAGE);
  return person;
}

/** The mail is not in its mailbox any more: the window takes the row away, as it does for a delete. */
const SNOOZE_MAIL_GONE = Object.freeze({ success: false as const, error: 'Email not found', gone: true as const });
const SNOOZED_UNREADABLE = 'Could not load your snoozed emails.';

export function registerMiscHandlers(): void {
  // ========== Signature Patterns ==========

  ipcMain.handle('signatures:list', async (_event, options?: { limit?: number; offset?: number }) => {
    try {
      const storage = requireStorage();
      const patterns = await storage.getSignaturePatterns(options);
      return { success: true, data: patterns };
    } catch (error) {
      return ipcFailure('signatures:list', error, 'Could not load the saved signatures.');
    }
  });

  ipcMain.handle('signatures:getByEmail', async (_event, email: string) => {
    try {
      const storage = requireStorage();
      const pattern = await storage.getSignaturePatternByEmail(email);
      return { success: true, data: pattern };
    } catch (error) {
      return ipcFailure('signatures:getByEmail', error, 'Could not load the saved signature.');
    }
  });

  ipcMain.handle('signatures:save', async (_event, pattern: { email: string; htmlSelector: string; sampleHtml?: string; emailId?: string; confidence: 'high' | 'medium' | 'low' }) => {
    try {
      const storage = requireStorage();
      await storage.saveSignaturePattern(pattern);
      return { success: true };
    } catch (error) {
      return ipcFailure('signatures:save', error, 'Could not save the signature.');
    }
  });

  ipcMain.handle('signatures:delete', async (_event, id: string) => {
    try {
      const storage = requireStorage();
      await storage.deleteSignaturePattern(id);
      return { success: true };
    } catch (error) {
      return ipcFailure('signatures:delete', error, 'Could not delete the signature.');
    }
  });

  ipcMain.handle('signatures:clear', async () => {
    try {
      const storage = requireStorage();
      await storage.clearSignaturePatterns();
      return { success: true };
    } catch (error) {
      return ipcFailure('signatures:clear', error, 'Could not clear the saved signatures.');
    }
  });

  // ========== Sender Stats ==========

  ipcMain.handle('sender:getStats', async (_event, email: string) => {
    try {
      let stats = await requireStorage().getSenderStats(email);
      // Live mailbox counts instead of the running delta counters, so the
      // engagement metrics are always accurate (read/deleted are subsets of
      // received → no "105% read"). Summed over every account, like the
      // "Received" the contact shows right above them.
      const live = { receivedCount: 0, readCount: 0, deletedCount: 0 };
      for (const { storage } of openAccountStorages()) {
        const { received, read, deleted } = await storage.getSenderEngagement(email);
        live.receivedCount += received;
        live.readCount += read;
        live.deletedCount += deleted;
        // Known to another account only: its history, but VIP and blocked are per account.
        const known = stats ? null : await storage.getSenderStats(email);
        if (known) stats = { ...known, isVip: false, isBlocked: false };
      }
      return { success: true, data: stats && { ...stats, ...live } };
    } catch (error) {
      return ipcFailure('sender:getStats', error, "Could not load this sender's details.");
    }
  });

  ipcMain.handle('sender:listVip', async () => {
    try {
      const storage = requireStorage();
      const vips = await storage.getVipSenders();
      return { success: true, data: vips };
    } catch (error) {
      return ipcFailure('sender:listVip', error, 'Could not load your VIP senders.');
    }
  });

  // ========== Snooze Operations ==========

  // `accountId`: whose email it is. All Inboxes shows the mail of every account,
  // and an email id is in its own account's database only.
  ipcMain.handle('snooze:set', async (_event, emailId: string, snoozeUntil: number, accountId?: string) => {
    try {
      // A time that has passed would bring it back within the minute; one that
      // is no number would never bring it back at all.
      if (!Number.isFinite(snoozeUntil) || snoozeUntil <= Date.now() / 1000) {
        throw new UserFacingError('That time has already passed. Pick a later one.');
      }
      const storage = await requireNamedOrActiveStorage(accountId);
      const email = await storage.getEmail(emailId);
      if (!email) return { ...SNOOZE_MAIL_GONE };
      if (isDeletedOrJunkCopy(email.tags, conversationFoldersOf(await storage.getFolders()))) {
        throw new UserFacingError('Mail in Trash or Spam cannot be snoozed. Move it to the Inbox first.');
      }
      // All of its conversation: the window may have only some of it loaded.
      const snoozed = await storage.snoozeConversation(emailId, Math.floor(snoozeUntil));
      return snoozed.length > 0 ? { success: true } : { ...SNOOZE_MAIL_GONE };
    } catch (error) {
      return ipcFailure('snooze:set', error, 'Could not snooze the email.');
    }
  });

  ipcMain.handle('snooze:remove', async (_event, emailId: string, accountId?: string) => {
    try {
      const storage = await requireNamedOrActiveStorage(accountId);
      return (await storage.unsnoozeConversation(emailId)) ? { success: true } : { ...SNOOZE_MAIL_GONE };
    } catch (error) {
      return ipcFailure('snooze:remove', error, 'Could not unsnooze the email.');
    }
  });

  // The user opened mail that had come back: it no longer says "Snoozed".
  ipcMain.handle('snooze:opened', async (_event, emailId: string, accountId?: string) => {
    try {
      await (await requireNamedOrActiveStorage(accountId)).forgetWasSnoozed(emailId);
      return { success: true };
    } catch (error) {
      return ipcFailure('snooze:opened', error, 'Could not update the email.');
    }
  });

  // The listing the Snoozed VIEW uses: full emails, one page of conversations
  // and how many there are, in one round trip. `limit`/`offset` count
  // CONVERSATIONS, the unit the Snoozed view renders and `snooze:count` counts.
  // Omitting them takes the storage default, which is a cap, not "everything"
  // -- the renderer passes its own explicit one. `accountIds`: the accounts of
  // All Inboxes, when the view was opened from there.
  ipcMain.handle('snooze:listEmails', async (_event, options?: { limit?: number; offset?: number; accountIds?: string[] }) => {
    try {
      const { accountIds, ...page } = options ?? {};
      if (accountIds) {
        const merged = await unifiedSnoozedPage({ ...page, accountIds });
        if (!merged) return { success: false, error: SNOOZED_UNREADABLE };
        return { success: true, data: merged.data.emails, total: merged.data.total, failedAccountIds: merged.failedAccountIds };
      }
      const storage = requireStorage();
      const emails = await storage.getSnoozedEmailRecords(page);
      return { success: true, data: emails, total: await storage.getSnoozedCount() };
    } catch (error) {
      return ipcFailure('snooze:listEmails', error, SNOOZED_UNREADABLE);
    }
  });

  ipcMain.handle('snooze:count', async (_event, accountIds?: string[]) => {
    try {
      if (accountIds) {
        const counted = await unifiedSnoozedCount(accountIds);
        return counted ? { success: true, data: counted.data } : { success: false, error: 'Could not count your snoozed emails.' };
      }
      if (hasNoMailbox()) return { success: true, data: 0 };
      const storage = requireStorage();
      const count = await storage.getSnoozedCount();
      return { success: true, data: count };
    } catch (error) {
      return ipcFailure('snooze:count', error, 'Could not count your snoozed emails.');
    }
  });

  // ========== Spammers Management ==========

  ipcMain.handle('spammers:add', async (_event, spammer: { email: string; name?: string; reason?: string }) => {
    try {
      const sender = typedSender(spammer?.email);
      const storage = requireStorage();
      // The block every door uses: never one of the user's own addresses, and it
      // ends the sender's trust, which would let their mail through regardless.
      await blockSender(storage, { email: sender.address, name: spammer.name || sender.name || undefined, reason: spammer.reason }, readOwnAddresses());
      return { success: true };
    } catch (error) {
      return ipcFailure('spammers:add', error, 'Could not block the sender.');
    }
  });

  ipcMain.handle('spammers:remove', async (_event, email: string) => {
    try {
      const storage = requireStorage();
      await storage.removeSpammer(email);
      return { success: true };
    } catch (error) {
      return ipcFailure('spammers:remove', error, 'Could not unblock the sender.');
    }
  });

  ipcMain.handle('spammers:list', async (_event, options?: { limit?: number; offset?: number; search?: string }) => {
    try {
      const storage = requireStorage();
      // getSpammers returns a bare SpammerRecord[]; the renderer (and the
      // preload type) expect { spammers, total }. Wrap it so the shape matches
      // — otherwise result.data.spammers is undefined and SpamTab crashes on
      // spammers.length, blanking the Settings page.
      const spammers = await storage.getSpammers(options);
      // Count honors the same search filter so paginated totals are correct.
      const total = await storage.getSpammerCount(options?.search);
      return { success: true, data: { spammers, total } };
    } catch (error) {
      return ipcFailure('spammers:list', error, 'Could not load your blocked senders.');
    }
  });
}
