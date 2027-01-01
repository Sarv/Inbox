/**
 * What happens at startup when the core database cannot be read.
 *
 * It holds the account list, the saved sign-ins and the settings, and most reads
 * of it answer "nothing" when they fail. So a damaged file used to look like a
 * new install: the app opened with no accounts, and nobody was told that a backup
 * lay beside it. This runs before anything opens a database and stops there:
 *
 *   the file is damaged   offer the backup; without one, say what is lost and let
 *                         the person decide
 *   the file is gone      the same, when a backup shows there was one
 *   the key does not fit  name the key file; no backup would open either
 *   it cannot be told     (no rights, in use, a disk error) name the file, and stop
 *
 * Nothing is deleted. A damaged file keeps its bytes under another name.
 */
import { copyFileSync, readdirSync, renameSync, rmSync, statSync } from 'fs';
import { join } from 'path';

import { accountLogLabel, createLogger, errorDiagnostic } from '@sarvinbox/core';
import { applyDbKey, isExistingPlaintextDb } from '@sarvinbox/storage-node/db-encryption';
import Database from 'better-sqlite3';
import { app, type MessageBoxOptions } from 'electron';

import { showStartupDialog, showStartupErrorBox } from '../utils/startup-dialog';

import { closeCoreDb, CORE_DB_BACKUP_FILE, CORE_DB_FILE, CORE_DB_OLDER_BACKUP_FILE, getCoreDb } from './core-db';
import { KEPT_MAILBOXES_META_KEY, parseTextList, PRIMARY_ACCOUNT_META_KEY, REMOVED_ACCOUNTS_META_KEY } from './core-db-keys';
import { asideName, flushFile, probeDatabase, setDatabaseAside } from './database-files';
import { DbKeyFileError, getDbEncryptionKey, isDbKeyMissing } from './db-key-store';
import { keyStoreName } from './os-encryption';
import { deleteAccountSecrets } from './secure-credential-store';
import { reportStartupInitializationFailure } from './secure-storage-startup';

const logger = createLogger('core-db-recovery');

const LEGACY_MAILBOX_FILE = 'sarvinbox.db';

/** What could be read from one copy of the core DB. */
interface Contents {
  accounts: number;
  /** Null when this copy could not say, which is not the same as "none". */
  removed: string[] | null;
  kept: string[];
  primary: string | null;
}

export interface CoreDbBackup {
  file: string;
  /** When the copy was made. */
  from: Date;
  contents: Contents;
}

export type CoreDbVerdict =
  /** Whole, or a new install. */
  | { state: 'ok' }
  | { state: 'damaged' | 'gone'; backup: CoreDbBackup | null; accountsReadable: boolean }
  /** There is a key file, and it opens nothing here: it cannot be read, holds no key, or belongs to other files. */
  | { state: 'key-unusable'; why: DbKeyFileError['why'] | 'opens-nothing' }
  /** The key file is gone, and there is something only it opens. */
  | { state: 'key-gone' }
  /** Busy, refused or a disk error. */
  | { state: 'unavailable' };

const inProfile = (file: string): string => join(app.getPath('userData'), file);

/** Every database of this app in the profile folder, the core DB and its copies aside. THROWS when the folder cannot be read. */
function mailboxFiles(): string[] {
  return readdirSync(app.getPath('userData'))
    .filter((name) => /^sarvinbox(-.+)?\.db$/.test(name) && name !== CORE_DB_FILE);
}

function readContents(db: Database.Database): Contents {
  const meta = (key: string): string | null => {
    const row = db.prepare('SELECT value FROM registry_meta WHERE key = ?').get(key) as { value: string | null } | undefined;
    return row?.value ?? null;
  };
  return {
    accounts: (db.prepare('SELECT COUNT(*) AS n FROM account_registry').get() as { n: number }).n,
    removed: parseTextList(meta(REMOVED_ACCOUNTS_META_KEY)),
    kept: parseTextList(meta(KEPT_MAILBOXES_META_KEY)),
    primary: meta(PRIMARY_ACCOUNT_META_KEY),
  };
}

/** What `file` still says, however damaged it is; null when it says nothing. */
function tryContents(file: string, key: string): Contents | null {
  let contents: Contents | null = null;
  probeDatabase(inProfile(file), key, { read: (db) => { contents = readContents(db); } });
  return contents;
}

/** The copies that are whole, newest first. */
function usableBackups(key: string): CoreDbBackup[] {
  const backups: CoreDbBackup[] = [];
  for (const file of [CORE_DB_BACKUP_FILE, CORE_DB_OLDER_BACKUP_FILE]) {
    let contents: Contents | null = null;
    const state = probeDatabase(inProfile(file), key, { check: true, read: (db) => { contents = readContents(db); } });
    if (state === 'ok' && contents) backups.push({ file, from: statSync(inProfile(file)).mtime, contents });
    else if (state !== 'absent') logger.warn(`[CoreDB] a backup cannot be used: ${state}`);
  }
  return backups;
}

/**
 * Whether the key opens any other database here. "Not a database" is what SQLite
 * says to a wrong key and to a damaged first page alike; one other file that opens
 * settles that it was not the key.
 */
function keyOpensAnotherDatabase(key: string): boolean {
  const others = [CORE_DB_BACKUP_FILE, CORE_DB_OLDER_BACKUP_FILE, ...mailboxFiles()];
  return others.some((file) => !isExistingPlaintextDb(inProfile(file)) && probeDatabase(inProfile(file), key) === 'ok');
}

/** Look at the core DB and say what is to be done. Changes nothing, and makes no key. */
export function inspectCoreDb(): CoreDbVerdict {
  if (isDbKeyMissing()) {
    const encrypted = [CORE_DB_FILE, CORE_DB_BACKUP_FILE, ...mailboxFiles()].some((file) => {
      const size = statSync(inProfile(file), { throwIfNoEntry: false })?.size ?? 0;
      return size > 0 && !isExistingPlaintextDb(inProfile(file));
    });
    return { state: encrypted ? 'key-gone' : 'ok' };
  }
  let key: string;
  try {
    key = getDbEncryptionKey();
  } catch (error) {
    if (error instanceof DbKeyFileError) return { state: 'key-unusable', why: error.why };
    throw error; // the key store itself: the caller tells
  }
  let contents: Contents | null = null;
  let state = probeDatabase(inProfile(CORE_DB_FILE), key, { check: true });
  if (state === 'ok') return { state: 'ok' };
  if (state === 'unavailable') return { state: 'unavailable' };
  if (state === 'not-with-this-key') {
    if (!keyOpensAnotherDatabase(key)) return { state: 'key-unusable', why: 'opens-nothing' };
    state = 'damaged';
  }
  if (state === 'damaged') contents = tryContents(CORE_DB_FILE, key);
  const backups = usableBackups(key);
  // A copy without accounts beside an older one with some was made in the trouble, not before it.
  const backup = backups.find((candidate) => candidate.contents.accounts > 0) ?? backups[0] ?? null;
  // No file and no copy of one: a new install, unless mailboxes show that there was a list.
  if (state !== 'damaged' && !backup && !hadAccounts()) return { state: 'ok' };
  return { state: state === 'damaged' ? 'damaged' : 'gone', backup, accountsReadable: contents !== null };
}

/**
 * Whether accounts were set up here with a core DB: they have mailboxes, and their
 * settings are not in the files that came before it, which are read on this start.
 */
function hadAccounts(): boolean {
  return mailboxFiles().some((file) => /^sarvinbox-[0-9a-f]{32}\.db$/.test(file))
    && !['oauth-accounts.json', 'imap-account.json', 'primary-account.json', 'secure-credentials.json']
      .some((file) => statSync(inProfile(file), { throwIfNoEntry: false }));
}

/** The mailboxes here now, which the restored or new account list may not name. */
const keepAllMailboxes = (alreadyKept: string[]): string => JSON.stringify([...new Set([...alreadyKept, ...mailboxFiles()])]);

/**
 * The list of removed accounts to go on with. The newest copy that can still say is
 * right by itself: an account added again after its removal is not on it.
 */
function removedAccounts(key: string, backup: CoreDbBackup): string[] {
  for (const file of [CORE_DB_FILE, CORE_DB_BACKUP_FILE]) {
    if (file === backup.file) break;
    const removed = tryContents(file, key)?.removed;
    if (removed) return removed;
  }
  return backup.contents.removed ?? [];
}

const removeWithSidecars = (path: string): void => {
  for (const suffix of ['', '-journal', '-wal', '-shm']) rmSync(path + suffix, { force: true });
};

/** Move the core DB out of the way, when there is one. Returns its new path. */
function setCoreDbAside(now: Date): string | null {
  closeCoreDb();
  const live = inProfile(CORE_DB_FILE);
  if (!statSync(live, { throwIfNoEntry: false })) {
    // A log without its file: SQLite would replay it into the restored one.
    for (const suffix of ['-wal', '-shm']) {
      if (statSync(live + suffix, { throwIfNoEntry: false })) renameSync(live + suffix, asideName(live, now) + suffix);
    }
    return null;
  }
  const target = asideName(live, now);
  setDatabaseAside(live, target);
  return target;
}

/**
 * Put `backup` in the place of the core DB. The new file is built and checked
 * beside it first, so a failure on the way leaves everything as it was. Cut off
 * between the two renames, the next start finds the file gone and the backup
 * whole, and offers it again. Returns the accounts that stayed removed.
 */
export function restoreCoreDb(backup: CoreDbBackup, now = new Date()): string[] {
  const key = getDbEncryptionKey();
  const live = inProfile(CORE_DB_FILE);
  const fresh = `${live}.restoring`;
  const removed = removedAccounts(key, backup);
  removeWithSidecars(fresh);
  try {
    copyFileSync(inProfile(backup.file), fresh);
    const db = new Database(fresh);
    try {
      applyDbKey(db, key);
      db.pragma('journal_mode = DELETE');
      db.transaction(() => {
        const put = db.prepare('INSERT INTO registry_meta (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value');
        put.run(REMOVED_ACCOUNTS_META_KEY, JSON.stringify(removed));
        put.run(KEPT_MAILBOXES_META_KEY, keepAllMailboxes(backup.contents.kept));
        for (const id of removed) db.prepare('DELETE FROM account_registry WHERE id = ?').run(id);
      })();
    } finally {
      db.close();
    }
    if (probeDatabase(fresh, key, { check: true }) !== 'ok') throw new Error('The restored copy could not be read back');
    flushFile(fresh);
    setCoreDbAside(now);
    renameSync(fresh, live);
  } catch (error) {
    removeWithSidecars(fresh);
    throw error;
  }
  return removed;
}

/**
 * Go on without the old account list: the unreadable file is set aside and a new
 * one is made. The mailboxes stay, and each account finds its own again when it is
 * added. The legacy one needs to know its owner; when no copy can say, it is set
 * aside too, because no account could be added while it lies there unowned.
 */
export function startWithoutCoreDb(now = new Date()): void {
  const key = getDbEncryptionKey();
  const known = [CORE_DB_FILE, CORE_DB_BACKUP_FILE, CORE_DB_OLDER_BACKUP_FILE]
    .map((file) => tryContents(file, key))
    .filter((contents): contents is Contents => contents !== null);
  const primary = known.find((contents) => contents.primary)?.primary ?? null;
  const kept = keepAllMailboxes(known.flatMap((contents) => contents.kept));
  setCoreDbAside(now);
  const legacy = inProfile(LEGACY_MAILBOX_FILE);
  if (!primary && statSync(legacy, { throwIfNoEntry: false })) setDatabaseAside(legacy, asideName(legacy, now));
  const put = getCoreDb().prepare('INSERT OR REPLACE INTO registry_meta (key, value) VALUES (?, ?)');
  put.run(KEPT_MAILBOXES_META_KEY, kept);
  put.run(REMOVED_ACCOUNTS_META_KEY, JSON.stringify(known[0]?.removed ?? []));
  if (primary) put.run(PRIMARY_ACCOUNT_META_KEY, primary);
}

// ===== The dialogs ==========================================================

/** Everything a person made that is in this file and nowhere else. Whatever is added to the core DB belongs in here. */
const ONLY_IN_THIS_FILE = 'local calendars with their events, Inbox Agent chats, messages you were writing that were not saved as drafts, and OpenPGP keys';

const accountsText = (count: number): string => (count === 1 ? '1 account' : `${count} accounts`);

/** The question for a core DB that is damaged or gone. The first button acts; Enter and Escape quit. */
export function coreDbDialog(verdict: Extract<CoreDbVerdict, { state: 'damaged' | 'gone' }>, folder: string): MessageBoxOptions {
  const { backup, accountsReadable } = verdict;
  const damaged = verdict.state === 'damaged';
  const keptFile = `The damaged file is not deleted. It stays in this folder, under a name with “damaged” and today’s date:\n${folder}`;
  let action: string;
  let detail: string[];
  if (backup && backup.contents.accounts === 0) {
    action = 'Restore the backup';
    detail = [
      `Sarv Inbox keeps a backup of this file. The latest usable one is from ${backup.from.toLocaleString()}, and there are no accounts in it.`,
      `Restoring it brings back your settings as they were then, and also your ${ONLY_IN_THIS_FILE}. You have to add your accounts again. Your downloaded mail stays on this computer, and an account finds its mail again when you add it.`,
      ...(damaged ? [keptFile] : []),
    ];
  } else if (backup) {
    action = 'Restore the backup';
    detail = [
      `Sarv Inbox keeps a backup of this file. The latest usable one is from ${backup.from.toLocaleString()} and has ${accountsText(backup.contents.accounts)}.`,
      `Restoring it brings back your accounts, saved sign-ins and settings as they were then, and also your ${ONLY_IN_THIS_FILE}. What you added or changed after that is lost, and some accounts may need to sign in again.`,
      'Your downloaded mail is in other files and is not changed.',
      ...(damaged ? [keptFile] : []),
    ];
  } else if (accountsReadable) {
    action = 'Open anyway';
    detail = [
      `There is no usable backup of it. Your accounts can still be read, so Sarv Inbox can open, but some of the rest may be missing (saved sign-ins, settings, ${ONLY_IN_THIS_FILE}), and you will see this message again.`,
      `If you have a backup of this computer, quit and restore this folder from it:\n${folder}`,
    ];
  } else {
    action = 'Start without it';
    detail = [
      'There is no usable backup of it. You can start without it and add your accounts again. Your downloaded mail stays on this computer, and an account finds its mail again when you add it.',
      `These exist only in this file, and do not come back: saved sign-ins, settings, ${ONLY_IN_THIS_FILE}. Mail encrypted for an OpenPGP key of yours can then only be read with a copy of that key.`,
      ...(damaged ? [keptFile] : []),
      `If you have a backup of this computer, quit and restore ${damaged ? 'that folder from it first.' : `this folder from it first:\n${folder}`}`,
    ];
  }
  return {
    type: 'warning',
    title: 'Sarv Inbox could not read its saved data',
    message: damaged
      ? 'The file with your accounts, saved sign-ins and settings is damaged.'
      : 'The file with your accounts, saved sign-ins and settings is missing or empty.',
    detail: detail.join('\n\n'),
    buttons: [action, 'Quit'],
    // Neither Enter nor Escape changes a file.
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

/** The key file is gone: nothing here can open, and a new key would open none of it either. */
export function keyGoneDialog(folder: string): MessageBoxOptions {
  return {
    type: 'error',
    title: 'Sarv Inbox could not unlock its saved data',
    message: 'The file that unlocks your saved mail and accounts is missing.',
    detail: [
      'The file is named db-key.bin. It may be missing because this folder was copied or restored without it:',
      folder,
      'Put db-key.bin back into this folder, from the computer or backup the folder came from, and open Sarv Inbox again.',
      'Your mail, accounts and settings have not been deleted or changed.',
    ].join('\n\n'),
    buttons: ['Quit'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/** There is a key file, and nothing here opens with it. The key store works: it was tried just before. */
export function keyUnusableDialog(why: Extract<CoreDbVerdict, { state: 'key-unusable' }>['why'], folder: string, platform?: NodeJS.Platform): MessageBoxOptions {
  const store = keyStoreName(platform);
  const cause = {
    unreadable: 'The file could not be read. Its permissions may not allow it, another program may be using it, or the disk may have a problem.',
    'no-key': 'There is no key in the file. It may be damaged, or it may have been emptied or replaced.',
    'sealed-elsewhere': `The file was locked with a key that ${store} does not have. That happens when the file came from another computer or another user, or when ${store} was reset.`,
    'opens-nothing': 'The key in the file opens none of your saved data. That happens when the file came from another computer or another copy of this folder.',
  }[why];
  const putBack = 'Put the db-key.bin that belongs to this folder back into it, from the computer or backup it came from, and open Sarv Inbox again.';
  const help = {
    unreadable: ['Make sure that you may open the file, then open Sarv Inbox again.'],
    'no-key': [putBack],
    // After a reset the right file is in place, and every copy of it is locked with the same lost key.
    'sealed-elsewhere': [
      'If the file came from elsewhere, put the one that belongs to this folder back into it, and open Sarv Inbox again.',
      `If ${store} was reset, only a backup of this computer from before that has the key. Without one, what is saved in this folder cannot be opened any more. To start anew, give the folder another name, open Sarv Inbox and add your accounts. Your mail is then downloaded again.`,
    ],
    'opens-nothing': [putBack],
  }[why];
  return {
    type: 'error',
    title: 'Sarv Inbox could not unlock its saved data',
    message: 'The file that unlocks your saved mail and accounts does not work.',
    detail: [
      `The file is named db-key.bin, in this folder:\n${folder}`,
      cause,
      ...help,
      'Your mail, accounts and settings have not been deleted or changed.',
    ].join('\n\n'),
    buttons: ['Quit'],
    defaultId: 0,
    cancelId: 0,
    noLink: true,
  };
}

/** The file may be whole: nothing could be found out about it. */
export function coreDbUnavailableDialog(folder: string): MessageBoxOptions {
  return {
    type: 'error',
    title: 'Sarv Inbox could not open its saved data',
    message: 'The file with your accounts, saved sign-ins and settings could not be opened.',
    detail: [
      `The file is named ${CORE_DB_FILE}, in this folder:\n${folder}`,
      'Its permissions may not allow it, another program may be using it, or the disk may have a problem. Make sure that you may read and change the file and that no other program is using it, then start Sarv Inbox again.',
      'Your mail, accounts and settings have not been deleted or changed.',
    ].join('\n\n'),
    buttons: ['Restart Sarv Inbox', 'Quit'],
    // Enter and Escape never start over again and again.
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
}

export interface CoreDbStartupDeps {
  inspect?: () => CoreDbVerdict;
  showDialog?: (options: MessageBoxOptions) => Promise<{ response: number }>;
  showErrorBox?: (title: string, message: string) => void;
  /** Main's relaunch, which keeps a file or link the app was opened with. */
  restart?: () => void;
  quit?: () => void;
  folder?: string;
}

/**
 * Runs once per start, after the key store is known to work and before anything
 * opens a database. False when the app must stop here.
 */
export async function ensureCoreDbForStartup(deps: CoreDbStartupDeps = {}): Promise<boolean> {
  const {
    inspect = inspectCoreDb,
    showDialog = showStartupDialog,
    showErrorBox = showStartupErrorBox,
    restart = () => app.relaunch(),
    quit = () => app.quit(),
    folder = app.getPath('userData'),
  } = deps;
  let verdict: CoreDbVerdict;
  try {
    verdict = inspect();
  } catch (error) {
    logger.error('[CoreDB] could not be looked at:', errorDiagnostic(error));
    // Tells a key that will not open from the rest.
    return reportStartupInitializationFailure(error, { restart, quit });
  }
  if (verdict.state === 'ok') return true;
  logger.error(`[CoreDB] startup stopped: ${verdict.state}${verdict.state === 'key-unusable' ? ` (${verdict.why})` : ''}`);
  if (verdict.state === 'unavailable') {
    if ((await showDialog(coreDbUnavailableDialog(folder))).response === 0) restart();
    quit();
    return false;
  }
  if (verdict.state === 'key-gone' || verdict.state === 'key-unusable') {
    await showDialog(verdict.state === 'key-gone' ? keyGoneDialog(folder) : keyUnusableDialog(verdict.why, folder));
    quit();
    return false;
  }

  const { response } = await showDialog(coreDbDialog(verdict, folder));
  if (response !== 0) {
    quit();
    return false;
  }
  try {
    if (verdict.backup) {
      const removed = restoreCoreDb(verdict.backup);
      logger.info(`[CoreDB] restored from a backup with ${accountsText(verdict.backup.contents.accounts)}`);
      await forgetSecretsOf(removed);
    } else if (!verdict.accountsReadable) {
      startWithoutCoreDb();
      logger.info('[CoreDB] started without the unreadable file, which was set aside');
    }
    return true;
  } catch (error) {
    logger.error('[CoreDB] recovery failed; nothing was deleted:', errorDiagnostic(error));
    showErrorBox('Sarv Inbox could not repair its saved data', `Nothing was deleted. Check that there is free space on the disk and that no other program is using this folder, then open Sarv Inbox again:\n\n${folder}`);
    quit();
    return false;
  }
}

/** A backup from before a removal still holds that account's saved password. */
async function forgetSecretsOf(accountIds: string[]): Promise<void> {
  for (const id of accountIds) {
    try {
      await deleteAccountSecrets(id);
    } catch (error) {
      logger.warn('[CoreDB] a removed account\'s saved sign-in stays until the next removal', accountLogLabel(id), errorDiagnostic(error));
    }
  }
}
