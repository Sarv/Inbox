/**
 * Snooze Checker Service
 *
 * Once a minute, brings back the snoozed mail whose time has come, in every
 * account and not just the active one: unread here and on the server, with one
 * notification for all of it. Snoozed mail that went to Trash or Spam meanwhile
 * loses its snooze instead. And when somebody writes in a snoozed conversation,
 * it is back at once: all of it, so that nothing of it comes back a second time.
 */

import { accountLogLabel, createLogger, errorDiagnostic, getEventBus, type PipelineEvent } from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';

import { findStorageForEmail, getMainWindow } from '../shared';

import { pushFlagToServer } from './flag-push';
import { followUpStores } from './follow-up-checker';
import { notifySnoozeReturned, type SnoozeReturnedNotice } from './notification-service';

const logger = createLogger('snooze-checker');

const CHECK_INTERVAL_MS = 60 * 1000;
/** New mail comes in batches: the window reads its lists again once for all of it. */
const TELL_WINDOW_AFTER_MS = 300;

/** The slice of storage the checker needs. */
type SnoozeStore = Pick<SQLiteStorage,
  'clearSnoozesOfDeletedMail' | 'getDueSnoozedEmails' | 'getEmail' | 'getFolder' | 'unsnoozeEmail'>;

type NewMailEvent = Extract<PipelineEvent, { type: 'email:synced' }>;

let snoozeCheckInterval: NodeJS.Timeout | null = null;
let checking = false;
let unsubscribeNewMail: (() => void) | null = null;
let answered: string[] = [];
let tellTimer: NodeJS.Timeout | null = null;

interface Returned extends SnoozeReturnedNotice {
  /** The user's own reply in the conversation is not what came back. */
  received: boolean;
  date: number;
}

/** Wake one mail. Null when it is gone since the list of due mail was read. */
async function wake(accountId: string, storage: SnoozeStore, emailId: string): Promise<Returned | null> {
  const email = await storage.getEmail(emailId);
  const ended = await storage.unsnoozeEmail(emailId, true);
  if (!email || !ended) return null;
  // The server still has it as read, and the next sync would take it over.
  if (ended.markedUnread) await pushFlagToServer(storage, email, { tag: 'read', value: false });
  return {
    accountId, emailId, threadId: email.threadId ?? null, sender: email.fromName || email.fromAddress, subject: email.subject ?? '',
    received: ended.received, date: email.date,
  };
}

/**
 * One account's pass. Errors are per account and per mail: what could not be
 * woken stays snoozed, and the next minute tries it again.
 */
async function wakeDueMail(accountId: string, storage: SnoozeStore): Promise<Returned[]> {
  const returned: Returned[] = [];
  try {
    for (const { emailId } of await storage.getDueSnoozedEmails()) {
      try {
        const notice = await wake(accountId, storage, emailId);
        if (notice) returned.push(notice);
      } catch (error) {
        logger.warn('[Snooze] could not bring back a mail of', accountLogLabel(accountId), errorDiagnostic(error));
      }
    }
    await storage.clearSnoozesOfDeletedMail();
  } catch (error) {
    logger.warn('[Snooze] check failed for', accountLogLabel(accountId), errorDiagnostic(error));
  }
  return returned;
}

const tellWindow = (emailIds: string[]): void => {
  getMainWindow()?.webContents.send('snooze:wakeup', { count: emailIds.length, emailIds });
};

/** Every account's pass; returns how many mails came back. */
async function checkDueSnoozedEmails(): Promise<number> {
  // A pass that takes longer than a minute is not joined by a second one: both
  // would report the same mail.
  if (checking) return 0;
  checking = true;
  try {
    const targets = followUpStores<SnoozeStore>();
    const returned = (await Promise.all(targets.map(({ accountId, store }) => wakeDueMail(accountId, store)))).flat();
    if (returned.length === 0) return 0;

    tellWindow(returned.map((notice) => notice.emailId));
    // A conversation is announced by its newest received mail, the last of it here.
    notifySnoozeReturned([...returned].sort((a, b) => Number(a.received) - Number(b.received) || a.date - b.date));
    logger.info(`[Snooze] ${returned.length} emails back across ${targets.length} account(s)`);
    return returned.length;
  } finally {
    checking = false;
  }
}

const runCheck = (): void => {
  checkDueSnoozedEmails().catch((error) => logger.warn('[Snooze] pass failed:', errorDiagnostic(error)));
};

/**
 * New mail is stored, and the user's filters are done with it. Mail that is only
 * fetched late (a backfill) sends no such event. The mail that arrived has its
 * own notification, so what wakes with it gets none. A failure leaves the
 * snooze as it was: the mail comes back at its time.
 */
async function wakeWithReply({ isNew, email }: NewMailEvent): Promise<void> {
  if (!isNew) return;
  try {
    const woken = await findStorageForEmail(email.id, email.accountId)?.wakeAnsweredConversation(email.id);
    if (!woken?.length) return;
    answered.push(...woken);
    tellTimer ??= setTimeout(() => {
      tellTimer = null;
      const emailIds = answered;
      answered = [];
      logger.info(`[Snooze] ${emailIds.length} emails back with a reply`);
      tellWindow(emailIds);
    }, TELL_WINDOW_AFTER_MS);
  } catch (error) {
    logger.warn('[Snooze] could not wake a conversation that was answered:', errorDiagnostic(error));
  }
}

/** Check every minute, and once now; and whenever new mail comes. */
export function startSnoozeChecker(): void {
  if (snoozeCheckInterval) return;
  snoozeCheckInterval = setInterval(runCheck, CHECK_INTERVAL_MS);
  unsubscribeNewMail = getEventBus().on<NewMailEvent>('email:synced', wakeWithReply);
  runCheck();
}

/** Stop looking: neither the time nor new mail wakes anything. */
export function stopSnoozeChecker(): void {
  if (snoozeCheckInterval) {
    clearInterval(snoozeCheckInterval);
    snoozeCheckInterval = null;
  }
  unsubscribeNewMail?.();
  unsubscribeNewMail = null;
  if (tellTimer) clearTimeout(tellTimer);
  tellTimer = null;
  answered = [];
}
