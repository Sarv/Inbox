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

import { ipcMain } from 'electron';

import { requireStorage } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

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
      const storage = requireStorage();
      const stats = await storage.getSenderStats(email);
      if (stats) {
        // Override the running delta counters with live mailbox counts so the
        // engagement metrics are always accurate (read/deleted are subsets of
        // received → no "105% read"). Fall back to stored values only when the
        // sender has no messages left in the mailbox.
        const eng = await storage.getSenderEngagement(email);
        if (eng.received > 0) {
          stats.receivedCount = eng.received;
          stats.readCount = eng.read;
          stats.deletedCount = eng.deleted;
        }
      }
      return { success: true, data: stats };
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

  ipcMain.handle('snooze:set', async (_event, emailId: string, snoozeUntil: number) => {
    try {
      const storage = requireStorage();
      const result = await storage.snoozeEmail(emailId, snoozeUntil);
      return { success: true, data: result };
    } catch (error) {
      return ipcFailure('snooze:set', error, 'Could not snooze the email.');
    }
  });

  ipcMain.handle('snooze:remove', async (_event, emailId: string) => {
    try {
      const storage = requireStorage();
      await storage.unsnoozeEmail(emailId, false);
      return { success: true };
    } catch (error) {
      return ipcFailure('snooze:remove', error, 'Could not unsnooze the email.');
    }
  });

  // The listing the Snoozed VIEW uses: full emails, one page of conversations,
  // in one round trip. `limit`/`offset` count CONVERSATIONS, the unit the
  // Snoozed view renders and `snooze:count` counts. Omitting them takes the
  // storage default, which is a cap, not "everything" -- the renderer passes
  // its own explicit one.
  ipcMain.handle('snooze:listEmails', async (_event, options?: { limit?: number; offset?: number }) => {
    try {
      const storage = requireStorage();
      const emails = await storage.getSnoozedEmailRecords(options ?? {});
      return { success: true, data: emails };
    } catch (error) {
      return ipcFailure('snooze:listEmails', error, 'Could not load your snoozed emails.');
    }
  });

  ipcMain.handle('snooze:count', async () => {
    try {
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
      const storage = requireStorage();
      await storage.addSpammer(spammer);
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
