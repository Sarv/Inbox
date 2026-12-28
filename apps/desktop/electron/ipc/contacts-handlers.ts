/**
 * Contacts IPC Handlers
 *
 * Handles contact management operations.
 */

import { accountLogLabel, createLogger, errorDiagnostic } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { AccountUnavailableError } from '../services/account-target';
import { refreshContactClassifications, refreshOwnContactNames } from '../services/contact-classification-service';
import { recentInboundMail, type InboundMailSource } from '../services/contact-inbound-mail';
import { mailSourcesFor, mineContactPhones } from '../services/contact-phone-mining';
import { readOwnSignatures, signatureContextOf, signatureText } from '../services/contact-signature';
import { formerAccountKeys } from '../services/contact-upkeep';
import { requireStorage, getStorageFor, getAllAccountRuntimes } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';
const logger = createLogger('contacts-handlers');

/**
 * Resolve the storage for an optional accountId. When `accountId` is omitted the
 * ACTIVE account is used (unchanged legacy behavior). When it IS given (the
 * background-account enrichment path), we resolve that specific account and
 * THROW if its runtime isn't available — we must never silently fall back to the
 * active account, which would read/write the wrong account's contacts.
 */
function storageForAccount(accountId?: string | null): ReturnType<typeof requireStorage> {
  if (accountId) {
    const s = getStorageFor(accountId);
    if (!s) {
      // Labelled in the log; the error itself names no account (its id spells the address).
      logger.warn(`[Contacts] storage not available for ${accountLogLabel(accountId)}`);
      throw new AccountUnavailableError();
    }
    return s as ReturnType<typeof requireStorage>;
  }
  return requireStorage();
}

/**
 * Count the people in ONE mailbox's mail, returning how many emails were read.
 *
 * The contact directory is shared, but `emails` and `sender_stats` are not: a
 * scan that read only the active account left every correspondent of the user's
 * other addresses missing from a list that is supposed to be one list.
 *
 * The totals are stated, never added to what is there, and each message counts
 * once however many folders it is in: see `SQLiteStorage.recountContacts`.
 */
async function scanMailbox(storage: ReturnType<typeof requireStorage>, accountId: string | null): Promise<number> {
  let formerKeys: string[] = [];
  try {
    if (accountId) formerKeys = formerAccountKeys(accountId);
  } catch (error) {
    // Unknown is not "none", but the scan itself does not depend on it: an old
    // share stays until the accounts can be read.
    logger.warn('[Contacts] Earlier account ids not checked:', errorDiagnostic(error));
  }
  const { scanned, changed } = await storage.recountContacts({ create: true, formerKeys });
  logger.info(`[Contacts] Scan of ${accountLogLabel(accountId)}: ${scanned} emails read, ${changed} contacts changed`);
  return scanned;
}

export function registerContactsHandlers(): void {
  /**
   * Get contacts with pagination and search
   */
  ipcMain.handle('contacts:list', async (_event, options: { limit: number; offset: number; search?: string; sortBy?: string; sortOrder?: 'asc' | 'desc'; contactType?: string }) => {
    try {
      // Suggestions in To ask for every few letters typed; opening Contacts does not.
      if (!options.search) refreshOwnContactNames();
      const storage = requireStorage();
      const contacts = await storage.getContacts(options);
      const total = await storage.getContactsCount(options.search, options.contactType);
      return { success: true, data: { contacts, total } };
    } catch (error) {
      return ipcFailure('contacts:list', error, 'Could not load your contacts.');
    }
  });

  /**
   * Get a single contact by ID
   */
  ipcMain.handle('contacts:get', async (_event, id: string, accountId?: string) => {
    try {
      const storage = storageForAccount(accountId);
      const contact = await storage.getContact(id);
      return { success: true, data: contact };
    } catch (error) {
      return ipcFailure('contacts:get', error, 'Could not load this contact.');
    }
  });

  /**
   * Update a contact
   */
  ipcMain.handle('contacts:update', async (_event, id: string, updates: any) => {
    try {
      const storage = requireStorage();
      await storage.updateContact(id, updates);
      const updated = await storage.getContact(id);
      return { success: true, data: updated };
    } catch (error) {
      return ipcFailure('contacts:update', error, 'Could not save the contact.');
    }
  });

  /**
   * Delete a contact
   */
  ipcMain.handle('contacts:delete', async (_event, id: string) => {
    try {
      const storage = requireStorage();
      await storage.deleteContact(id);
      return { success: true };
    } catch (error) {
      return ipcFailure('contacts:delete', error, 'Could not delete the contact.');
    }
  });

  /**
   * Recent inbound emails for a contact. Used by the enrichment
   * pipeline in the renderer — signatures come from received mail.
   * Capped at the caller-supplied limit (default 20). A named account's mail
   * only; without one, the mail of every open account, because the contact list
   * is everybody's. When there is none, `none` says why. `background`: without
   * the mail the user's filters keep from the AI.
   */
  ipcMain.handle('contacts:recentInbound', async (_event, contactId: string, limit = 20, accountId?: string, background = false) => {
    try {
      const storage = storageForAccount(accountId);
      const contact = await storage.getContact(contactId);
      if (!contact) {
        return { success: false, error: 'Contact not found' };
      }
      const own = readOwnSignatures();
      const sources = (accountId ? [storage] : mailSourcesFor(storage)) as unknown as InboundMailSource[];
      const { rows: emails, none } = await recentInboundMail(sources, contact.email, limit, new Set(own.people.map((person) => person.address)), background === true);
      // Return just the fields the enricher needs — keeps IPC payload
      // reasonable when a contact has long HTML bodies. The repo returns
      // raw email rows: the only body columns are clean_body (cleaned
      // markdown) and raw_body (original HTML or text) — map both shapes
      // defensively in case it switches to camelCase EmailRecords.
      const trimmed = (emails as any[]).map((e: any) => ({
        id: e.id,
        date: e.date,
        subject: e.subject,
        cleanBody: e.clean_body || e.cleanBody || null,
        htmlBody: e.raw_body || e.rawBody || null,
        // Converted once here, in Node and bounded.
        miningText: signatureText({ raw_body: e.raw_body || e.rawBody || e.htmlBody, content_type: e.content_type ?? e.contentType }),
        // Whose signature it could be instead: the user's, a colleague's, another recipient's.
        signatureContext: signatureContextOf([e], contact.displayName || contact.name, own),
      }));
      return { success: true, data: trimmed, ...(none ? { none } : {}) };
    } catch (error) {
      return ipcFailure('contacts:recentInbound', error, "Could not load this contact's recent emails.");
    }
  });

  /**
   * Look for phone numbers in one contact's mail, for "Review signatures now":
   * the review itself takes none, because whose number it is shows only beside
   * their colleagues'. Answers how many contacts got a number they did not have.
   */
  ipcMain.handle('contacts:findNumbers', async (_event, contactId: string) => {
    try {
      const storage = requireStorage();
      const contact = await storage.getContact(contactId);
      const { numbersAdded } = contact ? await mineContactPhones(storage, [contact]) : { numbersAdded: 0 };
      return { success: true, data: { numbersAdded } };
    } catch (error) {
      return ipcFailure('contacts:findNumbers', error, 'Could not look for phone numbers.');
    }
  });

  /**
   * Apply an enrichment result to a contact. Writes the blob, appends
   * to history, resolves identity merges from the shared mobile, and
   * find-or-creates the company contact — all in one transaction on
   * the repository side.
   */
  ipcMain.handle('contacts:applyEnrichment', async (_event, input: any) => {
    try {
      const storage = storageForAccount(input?.accountId);
      const updated = await (storage as any).applyContactEnrichment(input);
      return { success: true, data: updated };
    } catch (error) {
      return ipcFailure('contacts:applyEnrichment', error, 'Could not save the contact details.');
    }
  });

  /**
   * Bump the enrichment watermark without writing history — used when
   * the enricher scanned recent mail but found no usable signals.
   * Prevents the scheduler from re-queuing the same contact on every
   * tick.
   */
  ipcMain.handle('contacts:recordEnrichmentWatermark', async (_event, contactId: string, throughEmailAt: number, accountId?: string, review?: { version: number; signatureFingerprint?: string }) => {
    try {
      const storage = storageForAccount(accountId);
      await (storage as any).recordContactEnrichmentWatermark(contactId, throughEmailAt, review);
      return { success: true };
    } catch (error) {
      return ipcFailure('contacts:recordEnrichmentWatermark', error, 'Could not save the contact details.');
    }
  });

  // Confirm-gated avatars: the user approving/declining a discovered photo.
  ipcMain.handle('contacts:confirmAvatar', async (_event, contactId: string, accountId?: string) => {
    try {
      await (storageForAccount(accountId) as any).confirmContactAvatar(contactId);
      return { success: true };
    } catch (error) {
      return ipcFailure('contacts:confirmAvatar', error, 'Could not save the photo choice.');
    }
  });

  ipcMain.handle('contacts:rejectAvatar', async (_event, contactId: string, accountId?: string) => {
    try {
      await (storageForAccount(accountId) as any).rejectContactAvatar(contactId);
      return { success: true };
    } catch (error) {
      return ipcFailure('contacts:rejectAvatar', error, 'Could not save the photo choice.');
    }
  });

  // `contacts:getEnrichmentHistory` was removed in 1.5.4: nothing in the app
  // called it, and an unused channel is surface the window could still reach.

  /**
   * Related contact rows that share a person_id — same human, different
   * emails (new job, personal vs work, etc.).
   */
  ipcMain.handle('contacts:getRelatedByPerson', async (_event, contactId: string) => {
    try {
      const storage = requireStorage();
      const related = await (storage as any).getContactsRelatedByPerson(contactId);
      return { success: true, data: related };
    } catch (error) {
      return ipcFailure('contacts:getRelatedByPerson', error, "Could not load this person's other addresses.");
    }
  });

  /**
   * Scan ALL existing emails to extract contacts
   */
  ipcMain.handle('contacts:scan', async () => {
    try {
      const storage = requireStorage();
      // The directory is shared, so any account's connection writes the same
      // rows — but the MAIL to read them out of lives in each account's own DB.
      const runtimes = getAllAccountRuntimes();
      const mailboxes: Array<[string | null, ReturnType<typeof requireStorage>]> =
        runtimes.length > 0
          ? runtimes.map(([id, rt]) => [id, rt.storage as ReturnType<typeof requireStorage>])
          : [[null, storage]];
      logger.info(`[Contacts] Starting full scan of ${mailboxes.length} mailbox(es)...`);

      const before = await storage.getContactsCount();
      let totalScanned = 0;
      let unreadMailboxes = 0;
      for (const [accountId, mailbox] of mailboxes) {
        try {
          totalScanned += await scanMailbox(mailbox, accountId);
        } catch (err) {
          // One mailbox failing (a locked DB mid-sync, usually transient) must
          // not cost the scan every OTHER account's contacts.
          unreadMailboxes += 1;
          logger.error(`[Contacts] Scan skipped mailbox ${accountLogLabel(accountId)}:`, errorDiagnostic(err));
        }
      }

      await refreshContactClassifications();
      const total = await storage.getContactsCount();
      logger.info(`[Contacts] Scan complete. Total emails scanned: ${totalScanned}, Total contacts: ${total}`);

      // Cross-domain phone classification (office vs personal) over the freshly
      // scanned contacts — deterministic, no LLM.
      let phonesClassified = 0;
      let numbersAdded = 0;
      let numbersFailed = false;
      try {
        ({ classified: phonesClassified, numbersAdded } = await mineContactPhones(storage));
        logger.info(`[Contacts] Phone classification updated ${phonesClassified} contacts, ${numbersAdded} with a new number`);
      } catch (err) {
        numbersFailed = true;
        logger.error('[Contacts] Phone classification failed:', errorDiagnostic(err));
      }

      return { success: true, data: { scanned: true, totalContacts: total, newContacts: Math.max(0, total - before), numbersAdded, numbersFailed, unreadMailboxes, emailsScanned: totalScanned, phonesClassified } };
    } catch (error) {
      return ipcFailure('contacts:scan', error, 'Could not scan your mail for contacts.');
    }
  });
}
