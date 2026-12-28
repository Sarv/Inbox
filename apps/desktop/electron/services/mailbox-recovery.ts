/**
 * A mailbox that cannot be read is said to be so, and never shown as an empty one.
 *
 * Every read in the app answers a failure with an empty list, so a damaged mailbox
 * used to look like an account without mail. Whoever opens or reads one reports the
 * failure here (accounts-runtime's MailboxWatcher). This finds out what is wrong:
 *
 *   damaged   the key fits and the file does not add up: offer to download the mail
 *             again, after naming what exists only in this file
 *   locked    the key does not fit: say so, and offer nothing. The file is whole, and
 *             the right key opens it.
 *   refused   it may not be opened (rights, the disk): say so, and offer nothing.
 *   anything else (busy) passes by itself: nothing is said or done.
 *
 * A mailbox that was here and now is missing is made anew, like that of a new
 * account; the user is told what was only in the old one.
 *
 * A damaged file is never deleted. It is moved aside at the next start, before
 * anything has it open, and the user is told where it is. The shared contact list
 * is attached to every mailbox, so its damage looks like damage of all of them; it
 * is looked at first.
 */
import { accessSync, constants, statSync } from 'fs';
import { basename, join } from 'path';

import { accountLogLabel, createLogger, errorDiagnostic, formatBytes } from '@sarvinbox/core';
import { isDatabaseDamage, isFileRefused, provesKey, readDbHeader } from '@sarvinbox/storage-node/db-encryption';
import { app, dialog, shell, type BrowserWindow, type MessageBoxOptions } from 'electron';

import { getMainWindow } from '../shared';

import { forgetAccountRuns } from './account-run-marks';
import { listRegistryAccounts } from './accounts-registry';
import { clearPrimaryAccountId, legacyDbExists, loadPrimaryAccountId, PRIMARY_DB_FILE, SHARED_CONTACTS_FILE, watchMailboxes } from './accounts-runtime';
import { readMeta, writeMeta } from './core-db';
import { MAILBOX_ASIDE_META_PREFIX, MAILBOX_OPENED_META_PREFIX, MAILBOX_REPLACE_META_KEY, parseTextList } from './core-db-keys';
import { asideName, probeDatabase, setDatabaseAside } from './database-files';
import { getDbEncryptionKey } from './db-key-store';
import { keyStoreName } from './os-encryption';

const logger = createLogger('mailbox-recovery');

export type MailboxTrouble = 'damaged' | 'locked' | 'refused';

/** What is wrong, with which file. `file` is the contact list when that is the one. */
export interface MailboxReport {
  file: string;
  trouble: MailboxTrouble;
  accountId: string | null;
}

/** A damaged file the user agreed to replace. */
interface ReplaceRequest {
  file: string;
  aside: string;
  accountId: string | null;
  /** The file's own mark, so that no other file of this name is ever moved. */
  salt: string;
}

const inProfile = (file: string): string => join(app.getPath('userData'), file);

/** The first 16 bytes, written once when the file was made. Null when they cannot be read. */
function saltOf(file: string): string | null {
  const header = readDbHeader(inProfile(file), 16);
  return header && header.length === 16 ? header.toString('hex') : null;
}

// ===== What is wrong ========================================================

/**
 * Remember that the app's key opens this file, and the contact list with it. It is
 * the only later proof when the first page is damaged: SQLite then says what it
 * says to a wrong key. Kept in the core DB, which has the same key, so a note is
 * never found with another key than the one it is about.
 */
function noteOpened(dbFile: string, accountId: string | null = null, made: string[] = []): void {
  try {
    for (const file of [dbFile, SHARED_CONTACTS_FILE]) {
      // Its rights were put right. Refused again, that is news again.
      if (reports.get(file)?.trouble === 'refused') reports.delete(file);
      const salt = saltOf(file);
      const key = MAILBOX_OPENED_META_PREFIX + file;
      const before = readMeta(key);
      if (before === salt) continue;
      // Made just now, although it was here before (another account that opened
      // meanwhile has noted the new one already).
      if (before && made.includes(file)) noteMissing(file, accountId);
      if (salt) writeMeta(key, salt);
    }
    // The account of the legacy file, which is gone, got a file of its own.
    const legacyNote = MAILBOX_OPENED_META_PREFIX + PRIMARY_DB_FILE;
    if (dbFile !== PRIMARY_DB_FILE && made.includes(dbFile) && accountId && loadPrimaryAccountId() === accountId
      && !legacyDbExists() && readMeta(legacyNote)) {
      noteMissing(PRIMARY_DB_FILE, accountId);
      writeMeta(legacyNote, null);
    }
  } catch (error) {
    logger.warn('[Mailbox] could not note that a mailbox opened:', errorDiagnostic(error));
  }
}

/** A file that this app had open before was gone or empty, and is new now. What was only in it is lost, so say so. */
function noteMissing(file: string, accountId: string | null): void {
  const contacts = file === SHARED_CONTACTS_FILE;
  logger.warn(`[Mailbox] ${contacts ? 'the contact list' : accountId ? accountLogLabel(accountId) : 'the mailbox'} was missing or empty; a new one was started`);
  waiting.push(async (window) => {
    await dialog.showMessageBox(window, missingDialog(file, { email: emailOf(accountId), folder: app.getPath('userData') }));
  });
  askAboutMailboxes();
  forgetWhatRan(file, accountId);
}

function openedBefore(file: string): boolean {
  const salt = saltOf(file);
  // Throws when it cannot be read, and then nothing is offered.
  return salt !== null && readMeta(MAILBOX_OPENED_META_PREFIX + file) === salt;
}

/** What is wrong with one file: null for nothing, 'unknown' when that could not be found out. */
function troubleOf(file: string, check = false): MailboxTrouble | 'unknown' | null {
  const state = probeDatabase(inProfile(file), getDbEncryptionKey(), { check });
  if (state === 'damaged') return 'damaged';
  if (state === 'not-with-this-key') return openedBefore(file) ? 'damaged' : 'locked';
  return state === 'unavailable' ? 'unknown' : null;
}

/** Whether this file is one that may not be read and changed. A missing one is not. */
function isRefused(file: string): boolean {
  try {
    accessSync(inProfile(file), constants.R_OK | constants.W_OK);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ENOENT';
  }
  return troubleOf(file) === 'unknown';
}

/** What a failure to open or read the mailbox `dbFile` means. Null when it says nothing about a file. */
export function diagnoseMailbox(dbFile: string, accountId: string | null, error: unknown): MailboxReport | null {
  if (!isDatabaseDamage(error) && !isFileRefused(error)) return null;
  try {
    if (isFileRefused(error)) {
      return !isRefused(dbFile) && isRefused(SHARED_CONTACTS_FILE)
        ? { file: SHARED_CONTACTS_FILE, trouble: 'refused', accountId: null }
        : { file: dbFile, trouble: 'refused', accountId };
    }
    // Small enough to be read in full, and shared by all.
    const contacts = troubleOf(SHARED_CONTACTS_FILE, true);
    if (contacts && contacts !== 'unknown') return { file: SHARED_CONTACTS_FILE, trouble: contacts, accountId: null };
    // Only opened: reading ten gigabytes would hold the app up for minutes.
    const mailbox = troubleOf(dbFile);
    if (mailbox && mailbox !== 'unknown') return { file: dbFile, trouble: mailbox, accountId };
    // Both open, so the damage is further in, and the contact list was read through.
    if (!mailbox && !contacts && provesKey(error)) return { file: dbFile, trouble: 'damaged', accountId };
  } catch (cause) {
    logger.warn('[Mailbox] could not find out why a mailbox does not open:', errorDiagnostic(cause));
  }
  return null;
}

// ===== What the user is told ================================================

function sizeOf(file: string): string {
  const bytes = statSync(inProfile(file), { throwIfNoEntry: false })?.size;
  return bytes ? ` (${formatBytes(bytes)})` : '';
}

/** Everything a person made that is in a mailbox file and not on the server. Whatever is added to it belongs in here. */
const ONLY_IN_A_MAILBOX = 'labels and categories you set here, snoozed conversations, filters, follow-up reminders, blocked and trusted senders, messages in the Outbox that were not sent (scheduled ones too), and drafts that were not saved to the server';
const NEW_LIST_FILLS = 'The new list fills as mail arrives; Scan in Contacts adds the people from your existing mail.';

/** What a dialog about one file calls it. */
const nameOf = (file: string, email: string | null): string =>
  (file === SHARED_CONTACTS_FILE ? 'contact list' : `mailbox${email ? ` for ${email}` : ''}`);

export function mailboxDialog(
  { file, trouble }: MailboxReport,
  { email, folder, size = '', platform = process.platform }: { email: string | null; folder: string; size?: string; platform?: NodeJS.Platform },
): MessageBoxOptions {
  const contacts = file === SHARED_CONTACTS_FILE;
  const what = nameOf(file, email);
  if (trouble === 'refused') {
    return {
      type: 'warning',
      title: contacts ? 'The contact list could not be opened' : 'A mailbox could not be opened',
      message: `Sarv Inbox could not open the ${what}.`,
      detail: [
        `The file is named ${file}, in this folder:\n${folder}`,
        'Its permissions may not allow it, another program may be using it, or the disk may have a problem. Make sure that you may read and change the file, then restart Sarv Inbox.',
        `Nothing was deleted or changed.${contacts ? ' Your mailboxes open again once the contact list does.' : ' Your other accounts keep working.'}`,
      ].join('\n\n'),
      buttons: ['OK'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
  }
  if (trouble === 'locked') {
    return {
      type: 'warning',
      title: contacts ? 'The contact list could not be unlocked' : 'A mailbox could not be unlocked',
      message: `Sarv Inbox could not unlock the ${what}.`,
      detail: [
        `The file is encrypted, and the key that ${keyStoreName(platform)} protects does not open it. That happens when the file or db-key.bin came from another computer or another copy of this folder.`,
        `Nothing was deleted or changed.${contacts ? ' Your mailboxes open again once the contact list does.' : ' Your other accounts keep working.'}`,
        `To open it, put the ${file} and db-key.bin that belong together into this folder, then restart Sarv Inbox:\n${folder}`,
      ].join('\n\n'),
      buttons: ['OK'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
  }
  const kept = `The damaged file is not deleted. It stays in this folder, under a name with “damaged” and the date${size}. You can delete it yourself when you no longer need it:\n${folder}`;
  const detail = contacts
    ? [
      'All accounts use this list, so a mailbox may not open while it is damaged. Sarv Inbox can start a new one. Your mail is not touched.',
      'Names, notes, favorites and details you entered for contacts exist only in this file, and do not come back. ' + NEW_LIST_FILLS,
      kept,
    ]
    : [
      'Sarv Inbox can build it again by downloading your mail from the server. Nothing on the server changes.',
      `These exist only in the damaged file, and do not come back: ${ONLY_IN_A_MAILBOX}.`,
      kept,
    ];
  return {
    type: 'warning',
    title: contacts ? 'The contact list is damaged' : 'A mailbox is damaged',
    message: `The ${what} on this computer is damaged.`,
    detail: [...detail, 'Sarv Inbox restarts to do this.'].join('\n\n'),
    buttons: [contacts ? 'Start a new list' : 'Rebuild from the server', 'Not now'],
    // Neither Enter nor Escape moves a file.
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

/** Told once a new file is in the place of a missing one: there is nothing to decide any more. */
export function missingDialog(file: string, { email, folder }: { email: string | null; folder: string }): MessageBoxOptions {
  const contacts = file === SHARED_CONTACTS_FILE;
  return {
    type: 'warning',
    title: contacts ? 'The contact list was missing' : 'A mailbox was missing',
    message: `The ${nameOf(file, email)} was missing from this computer.`,
    detail: [
      contacts
        ? 'Its file was gone or empty, so Sarv Inbox started a new list. Your mail is not touched.'
        : 'Its file was gone or empty, so Sarv Inbox started a new one and downloads your mail again from the server. Nothing on the server changes.',
      contacts
        ? `Names, notes, favorites and details you entered for contacts existed only in the old file, and do not come back. ${NEW_LIST_FILLS}`
        : `These existed only in the old file, and do not come back: ${ONLY_IN_A_MAILBOX}.`,
      `If you have a backup of this computer, you can quit and restore this folder from it:\n${folder}`,
    ].join('\n\n'),
    buttons: ['OK'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

function emailOf(accountId: string | null): string | null {
  return listRegistryAccounts().find((account) => account.id === accountId)?.email ?? null;
}

// ===== Asking, once a window is there =======================================

/** Everything found out in this run, by file: each is asked about once, however often it fails. */
const reports = new Map<string, MailboxReport>();
const waiting: Array<(window: BrowserWindow) => Promise<void>> = [];
let asking = false;
/** The user agreed to a replacement in this run. The app starts again for it once every question is asked. */
let agreed = false;
let restart: () => Promise<boolean> = async () => false;

/** A dialog on a window that is not on screen yet would come up with nothing behind it. */
async function onScreen(window: BrowserWindow): Promise<void> {
  if (window.isVisible()) return;
  await new Promise<void>((resolve) => {
    const limit = setTimeout(resolve, 15_000);
    const go = (): void => { clearTimeout(limit); resolve(); };
    window.once('show', go);
    window.once('closed', go);
  });
}

/** Ask what is waiting to be asked. Main calls this for each new window; without one, it waits. */
export function askAboutMailboxes(): void {
  if (asking || waiting.length === 0) return;
  asking = true;
  void (async () => {
    try {
      while (waiting.length > 0) {
        const window = getMainWindow();
        if (!window || window.isDestroyed()) return;
        await onScreen(window);
        if (window.isDestroyed()) return;
        await waiting.shift()!(window);
        // Another mailbox can fail while the user is asked about an open message: once
        // the app is known to stay, its question is the next one here.
        if (waiting.length === 0 && agreed && await restartToReplace()) return;
      }
    } catch (error) {
      logger.error('[Mailbox] a question could not be shown:', errorDiagnostic(error));
    } finally {
      asking = false;
    }
  })();
}

function askAbout(report: MailboxReport): void {
  waiting.push(async (window) => {
    const { response } = await dialog.showMessageBox(window, mailboxDialog(report, {
      email: emailOf(report.accountId), folder: app.getPath('userData'), size: sizeOf(report.file),
    }));
    if (report.trouble === 'damaged' && response === 0) noteReplacement(report);
  });
  askAboutMailboxes();
}

/**
 * Look into a failure, and tell the user the first time. True when the file cannot
 * be read whatever is tried. One that may not be opened is tried again: its rights
 * can be put right while the app runs.
 */
function noteFailure(dbFile: string, accountId: string | null, error: unknown): boolean {
  const report = diagnoseMailbox(dbFile, accountId, error);
  if (!report) return false;
  if (reports.get(report.file)?.trouble !== report.trouble) {
    reports.set(report.file, report);
    logger.error(`[Mailbox] ${report.file === SHARED_CONTACTS_FILE ? 'the contact list' : accountId ? accountLogLabel(accountId) : 'the mailbox'} is ${report.trouble}:`, errorDiagnostic(error));
    askAbout(report);
  }
  return report.trouble !== 'refused';
}

/** The user chose this account: say again why it does not open. */
export function remindAboutMailbox(accountId: string): void {
  if (waiting.length > 0 || asking) return;
  const report = [...reports.values()].find((entry) => entry.accountId === accountId) ?? reports.get(SHARED_CONTACTS_FILE);
  if (report) askAbout(report);
}

/** Start watching. `restartApp` ends the app and starts it again, or answers false when the user stays. */
export function startMailboxRecovery({ restartApp }: { restartApp: () => Promise<boolean> }): void {
  restart = restartApp;
  watchMailboxes({ opened: noteOpened, failed: noteFailure });
}

// ===== Replacing a damaged file =============================================

function readRequests(): ReplaceRequest[] {
  const raw = readMeta(MAILBOX_REPLACE_META_KEY);
  if (!raw) return [];
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter(isRequest) : [];
  } catch {
    return [];
  }
}

function isRequest(value: unknown): value is ReplaceRequest {
  const { file, aside, accountId, salt } = (value ?? {}) as Record<string, unknown>;
  return typeof file === 'string' && typeof aside === 'string' && typeof salt === 'string'
    && (accountId === null || typeof accountId === 'string')
    && (file === PRIMARY_DB_FILE || file === SHARED_CONTACTS_FILE || /^sarvinbox-[0-9a-f]{32}\.db$/.test(file))
    && aside.startsWith(`${file}.damaged-`) && basename(aside) === aside;
}

/** Note the agreement for the next start: only a new process has no connection to the file. */
function noteReplacement({ file, accountId }: MailboxReport): void {
  try {
    const salt = saltOf(file);
    if (!salt) throw new Error('The damaged file could not be read');
    const others = readRequests().filter((request) => request.file !== file);
    const request: ReplaceRequest = { file, aside: basename(asideName(inProfile(file))), accountId, salt };
    writeMeta(MAILBOX_REPLACE_META_KEY, JSON.stringify([...others, request]));
    agreed = true;
  } catch (error) {
    logger.error('[Mailbox] could not prepare the replacement:', errorDiagnostic(error));
    dialog.showErrorBox('Nothing was changed', 'Sarv Inbox could not prepare this. Restart Sarv Inbox and try again.');
  }
}

/**
 * Once, however many were agreed to. True when the app ends now. A user who goes on
 * writing a message has the files moved at the next start, whenever that is.
 */
async function restartToReplace(): Promise<boolean> {
  agreed = false;
  try {
    if (await restart()) return true;
    logger.info('[Mailbox] the replacement waits for the next start');
  } catch (error) {
    logger.error('[Mailbox] could not start again for the replacement:', errorDiagnostic(error));
    dialog.showErrorBox('Sarv Inbox could not restart', 'Quit Sarv Inbox and open it again to go on.');
  }
  return false;
}

/**
 * Startup, before any mailbox is opened: move aside the damaged files the user
 * agreed to replace. Only the very file that was looked at, known by its salt. Cut
 * off in the middle, the next start finishes it. A file that cannot be moved stays,
 * is found damaged again, and the user is asked again.
 */
export function replaceDamagedMailboxes(): void {
  let requests: ReplaceRequest[];
  try {
    requests = readRequests();
  } catch (error) {
    logger.error('[Mailbox] could not read which mailboxes to replace; none was moved:', errorDiagnostic(error));
    return;
  }
  for (const request of requests) {
    const { file, aside, accountId, salt } = request;
    try {
      const there = statSync(inProfile(file), { throwIfNoEntry: false }) !== undefined;
      if (there) {
        if (saltOf(file) !== salt) {
          logger.warn('[Mailbox] a mailbox to be replaced is not the one that was damaged; it stays');
          continue;
        }
        setDatabaseAside(inProfile(file), inProfile(aside));
      } else if (!statSync(inProfile(aside), { throwIfNoEntry: false })) {
        continue; // moved or deleted by somebody else: nothing is known about it
      }
      forgetReplaced(file, aside, accountId);
      logger.info(`[Mailbox] ${file === SHARED_CONTACTS_FILE ? 'the contact list' : accountId ? accountLogLabel(accountId) : 'a mailbox'} was set aside and starts anew`);
      sayWhereItIs(file, aside, accountId);
    } catch (error) {
      logger.error('[Mailbox] a damaged mailbox could not be set aside; it stays where it is:', errorDiagnostic(error));
    }
  }
  try {
    if (requests.length > 0) writeMeta(MAILBOX_REPLACE_META_KEY, null);
  } catch (error) {
    logger.warn('[Mailbox] a finished replacement stays noted:', errorDiagnostic(error));
  }
}

/** What once ran over the mail of an account runs again for a new file. */
function forgetWhatRan(file: string, accountId: string | null): void {
  // Every mailbox counts its people into a new contact list.
  if (file === SHARED_CONTACTS_FILE) for (const account of listRegistryAccounts()) forgetAccountRuns(account.id);
  else if (accountId) forgetAccountRuns(accountId);
}

/** What the app remembers about the old file is not true of the new one. */
function forgetReplaced(file: string, aside: string, accountId: string | null): void {
  writeMeta(MAILBOX_OPENED_META_PREFIX + file, null);
  forgetWhatRan(file, accountId);
  if (file === SHARED_CONTACTS_FILE) return;
  // The legacy file belongs to nobody now; its account gets a file of its own.
  if (file === PRIMARY_DB_FILE) clearPrimaryAccountId();
  if (!accountId) return;
  const key = MAILBOX_ASIDE_META_PREFIX + accountId;
  writeMeta(key, JSON.stringify([...new Set([...parseTextList(readMeta(key)), aside])]));
}

function sayWhereItIs(file: string, aside: string, accountId: string | null): void {
  waiting.push(async (window) => {
    const email = emailOf(accountId);
    const { response } = await dialog.showMessageBox(window, {
      type: 'info',
      title: 'Sarv Inbox',
      message: file === SHARED_CONTACTS_FILE
        ? 'A new contact list was started.'
        : `The mailbox${email ? ` for ${email}` : ''} is being built again from the server.`,
      detail: `The damaged file was kept:\n${inProfile(aside)}`,
      buttons: ['OK', 'Show in folder'],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    });
    if (response === 1) shell.showItemInFolder(inProfile(aside));
  });
}
