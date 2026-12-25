import { copyFileSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, truncateSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a damaged account list opens as an app with no
// accounts (which once deleted two mailboxes), a removed account comes back, or a
// file that could not be read is thrown away.

const h = vi.hoisted(() => ({
  dir: '', key: 'a'.repeat(64), keyMissing: false, keyError: null as Error | null,
  log: [] as string[], secretsForgotten: [] as string[], secretsFail: false,
  stopped: [] as string[], renameFails: null as string | null,
}));
vi.mock('electron', () => ({ app: { getPath: () => h.dir, quit: () => { h.stopped.push('quit'); } }, dialog: {} }));
vi.mock('fs', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs')>();
  return {
    ...real,
    renameSync: (from: string, to: string) => {
      if (h.renameFails && from.endsWith(h.renameFails)) throw Object.assign(new Error('EBUSY: resource busy'), { code: 'EBUSY' });
      real.renameSync(from, to);
    },
  };
});
vi.mock('../../../../electron/services/db-key-store', async (importOriginal) => ({
  DbKeyFileError: (await importOriginal<typeof import('../../../../electron/services/db-key-store')>()).DbKeyFileError,
  getDbEncryptionKey: () => { if (h.keyError) throw h.keyError; return h.key; },
  isDbKeyMissing: () => h.keyMissing,
}));
vi.mock('../../../../electron/services/secure-credential-store', () => ({
  deleteAccountSecrets: async (id: string) => { if (h.secretsFail) throw new Error('locked'); h.secretsForgotten.push(id); },
}));
vi.mock('../../../../electron/services/secure-storage-startup', () => ({
  reportStartupInitializationFailure: async (error: unknown) => { h.stopped.push(`failure:${error instanceof Error ? error.message : 'none'}`); return false; },
}));
vi.mock('@sarvinbox/core', async () => {
  const add = (...args: unknown[]): void => { h.log.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); };
  return { ...(await import('../../../helpers/core-log-helpers')), createLogger: () => ({ info: add, debug: add, warn: add, error: add }) };
});

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { applyDbKey } from '../../../../../../packages/storage-node/src/db-encryption';
import { backupCoreDb, closeCoreDb, getCoreDb, readMeta, writeMeta } from '../../../../electron/services/core-db';
import { coreDbDialog, coreDbUnavailableDialog, ensureCoreDbForStartup, inspectCoreDb, keyGoneDialog, keyUnusableDialog, restoreCoreDb } from '../../../../electron/services/core-db-recovery';
import { DbKeyFileError } from '../../../../electron/services/db-key-store';

// Real files, and a key derived for each connection: slow on a busy machine.
vi.setConfig({ testTimeout: heavyTestTimeout(800) });

const CORE = 'sarvinbox-core.db';
const at = (name: string): string => join(h.dir, name);
const files = (): string[] => readdirSync(h.dir).sort();
const mailbox = (letter: string): string => `sarvinbox-${letter.repeat(32)}.db`;

const addAccount = (id: string): void => {
  getCoreDb().prepare('INSERT INTO account_registry (id, email) VALUES (?, ?)').run(id, `${id}@example.test`);
};
const accounts = (): string[] => getCoreDb().prepare('SELECT id FROM account_registry ORDER BY id').pluck().all() as string[];
const removed = (...ids: string[]): void => {
  writeMeta('removed_account_ids', JSON.stringify(ids));
  for (const id of ids) getCoreDb().prepare('DELETE FROM account_registry WHERE id = ?').run(id);
};
/** The pages after the first: the key still opens the file, reading the accounts fails. */
function damagePages(name = CORE, from = 1): void {
  const bytes = readFileSync(at(name));
  bytes.fill(0x5a, 4096 * from);
  writeFileSync(at(name), bytes);
}
/** The first page: SQLite says "not a database", as it would with a wrong key. */
function damageStart(name = CORE): void {
  const bytes = readFileSync(at(name));
  bytes.fill(0x5a, 100, 4096);
  writeFileSync(at(name), bytes);
}
function createDatabase(name: string, key: string | null = h.key): void {
  const db = new Database(at(name));
  if (key) applyDbKey(db, key);
  db.exec('CREATE TABLE mail (id INTEGER)');
  db.close();
}
/** Answer the dialog, and remember what it asked. */
const asked: Array<ReturnType<typeof coreDbDialog>> = [];
const start = (response = 0): Promise<boolean> => ensureCoreDbForStartup({
  showDialog: async (options) => { asked.push(options as ReturnType<typeof coreDbDialog>); return { response }; },
  showErrorBox: (title, message) => { h.stopped.push(`error:${title}:${message}`); },
  restart: () => { h.stopped.push('restart'); },
});

beforeEach(() => {
  Object.assign(h, {
    dir: mkdtempSync(join(tmpdir(), 'core-db-recovery-')), key: 'a'.repeat(64), keyMissing: false, keyError: null,
    log: [], secretsForgotten: [], secretsFail: false, stopped: [], renameFails: null,
  });
  asked.length = 0;
});
afterEach(() => {
  closeCoreDb();
  // Never an address, an account id or a path in the log.
  expect(h.log.join('\n')).not.toMatch(/@example|acct-|core-db-recovery-/);
  rmSync(h.dir, { recursive: true, force: true });
});

/** Two accounts and a backup of them, and the app closed. */
function established(): void {
  addAccount('acct-a');
  addAccount('acct-b');
  backupCoreDb();
  closeCoreDb();
}

describe('a start with nothing wrong', () => {
  it('goes on without a question, new install or not', async () => {
    expect(await start()).toBe(true);
    expect(files()).toEqual([]); // looking makes no database, and no key
    established();
    expect(await start()).toBe(true);
    expect(asked).toEqual([]);
    expect(accounts()).toEqual(['acct-a', 'acct-b']);
  });

  // Breaks: updating a very old version, which kept its accounts in other files,
  // greets the user with a warning that they are lost.
  it('takes mailboxes beside the old settings files for an update, not for a loss', async () => {
    createDatabase(mailbox('1'));
    writeFileSync(at('oauth-accounts.json'), '{}');
    expect(await start()).toBe(true);
    expect(asked).toEqual([]);
  });
});

describe('a damaged account list', () => {
  // The named regression: it opened as an app without accounts.
  for (const [what, damage] of [['inside', () => damagePages()], ['at its start', () => damageStart()], ['cut short', () => truncateSync(at(CORE), 6000)]] as const) {
    it(`${what}: is announced, and restoring the backup brings the accounts back`, async () => {
      established();
      damage();
      const broken = readFileSync(at(CORE));
      expect(await start(0)).toBe(true);
      expect(asked).toHaveLength(1);
      expect(asked[0].buttons).toEqual(['Restore the backup', 'Quit']);
      expect(asked[0].detail).toContain('has 2 accounts');
      expect(asked[0].detail).toContain('may need to sign in again');
      expect(accounts()).toEqual(['acct-a', 'acct-b']);
      // Kept, byte for byte, where the message said.
      const aside = files().find((name) => name.startsWith(`${CORE}.damaged-`) && !/-(wal|shm)$/.test(name))!;
      expect(readFileSync(at(aside)).equals(broken)).toBe(true);
      // And the next start has nothing to say.
      closeCoreDb();
      expect(await start()).toBe(true);
      expect(asked).toHaveLength(1);
    });
  }

  it('changes nothing when the person quits', async () => {
    established();
    damagePages();
    const before = files().filter((name) => !/-(wal|shm)$/.test(name)).map((name) => [name, readFileSync(at(name)).toString('base64')]);
    expect(await start(1)).toBe(false);
    expect(h.stopped).toEqual(['quit']);
    expect(files().filter((name) => !/-(wal|shm)$/.test(name)).map((name) => [name, readFileSync(at(name)).toString('base64')])).toEqual(before);
  });

  // Breaks: Enter or Escape on a message nobody read replaces a file.
  it('acts only on a click', () => {
    const verdicts: Array<Parameters<typeof coreDbDialog>[0]> = [
      { state: 'damaged', backup: null, accountsReadable: false },
      { state: 'damaged', backup: null, accountsReadable: true },
      { state: 'gone', backup: { file: 'x', from: new Date(), contents: { accounts: 1, removed: [], kept: [], primary: null } }, accountsReadable: false },
    ];
    for (const verdict of verdicts) {
      const options = coreDbDialog(verdict, '/folder');
      expect([options.defaultId, options.cancelId, options.buttons?.[1]]).toEqual([1, 1, 'Quit']);
      // Told where the file is only when there is one.
      expect(options.detail?.includes('The damaged file is not deleted')).toBe(verdict.state === 'damaged' && !verdict.accountsReadable);
    }
    // The folder to restore is named, once, also when no damaged file is kept in it.
    for (const state of ['damaged', 'gone'] as const) {
      const { detail } = coreDbDialog({ state, backup: null, accountsReadable: false }, '/the folder');
      expect(detail!.split('/the folder')).toHaveLength(2);
      expect(detail).toContain('restore');
    }
    expect(coreDbDialog(verdicts[2], '/folder').detail).toContain('has 1 account.');
    expect(coreDbDialog(verdicts[2], '/folder').message).toContain('missing or empty');
  });

  // The named regression: the user agreed to start without the file, and then found the
  // calendar, the chats and an unsent message gone, of which nothing had been said.
  it('names what exists only in this file, whatever is offered', () => {
    const backup = { file: 'x', from: new Date(), contents: { accounts: 2, removed: [], kept: [], primary: null } };
    const said = ([[backup, false], [null, true], [null, false]] as const)
      .map(([copy, accountsReadable]) => coreDbDialog({ state: 'damaged', backup: copy, accountsReadable }, '/folder').detail!);
    for (const detail of said) {
      for (const own of ['saved sign-ins', 'settings', 'local calendars', 'Inbox Agent chats', 'messages you were writing', 'OpenPGP keys']) expect(detail).toContain(own);
    }
    expect(said[0]).toContain('What you added or changed after that is lost');
    expect(said[2]).toContain('do not come back');
  });

  // The named regression: "has 0 accounts. Restoring it brings back your accounts".
  it('promises no accounts from a backup that has none', async () => {
    getCoreDb();
    backupCoreDb();
    addAccount('acct-a');
    closeCoreDb();
    damagePages();
    expect(await start(0)).toBe(true);
    const { detail, buttons } = asked[0];
    expect(buttons).toEqual(['Restore the backup', 'Quit']);
    expect(detail).toContain('there are no accounts in it');
    expect(detail).toContain('You have to add your accounts again');
    expect(detail).not.toMatch(/0 accounts|brings back your accounts/);
    // What it does have, and where the damaged file stays, is said as for any other.
    for (const said of ['settings', 'local calendars', 'OpenPGP keys', 'The damaged file is not deleted']) expect(detail).toContain(said);
    const gone = coreDbDialog({ state: 'gone', accountsReadable: false, backup: { file: 'x', from: new Date(), contents: { accounts: 0, removed: [], kept: [], primary: null } } }, '/folder');
    expect(gone.detail).not.toContain('The damaged file');
  });

  it('uses the older backup when the latest is damaged too', async () => {
    established();
    addAccount('acct-c');
    backupCoreDb(); // the first is now the older one
    closeCoreDb();
    damagePages();
    damagePages('sarvinbox-core.db.bak');
    expect(await start(0)).toBe(true);
    expect(accounts()).toEqual(['acct-a', 'acct-b']);
  });

  // Breaks: a copy taken while the list was already lost hides the good one.
  it('prefers a backup with accounts over a newer one without', async () => {
    established();
    copyFileSync(at('sarvinbox-core.db.bak'), at('sarvinbox-core.db.bak.old'));
    getCoreDb().exec('DELETE FROM account_registry');
    closeCoreDb();
    copyFileSync(at(CORE), at('sarvinbox-core.db.bak'));
    damagePages();
    expect(await start(0)).toBe(true);
    expect(accounts()).toEqual(['acct-a', 'acct-b']);
  });

  // Breaks: SQLite replays the old file's log into the restored one, and damages it.
  it('takes the damaged file\'s log out of the way as well', async () => {
    established();
    damagePages();
    writeFileSync(at(`${CORE}-wal`), 'an old log');
    expect(await start(0)).toBe(true);
    closeCoreDb();
    expect(files().some((name) => /\.damaged-.*-wal$/.test(name))).toBe(true);
    expect(accounts()).toEqual(['acct-a', 'acct-b']);
  });

  it('offers no key-store advice, and no restore, on a disk error', async () => {
    established();
    const inspect = (): never => { throw Object.assign(new Error('disk'), { code: 'EIO' }); };
    expect(await ensureCoreDbForStartup({ inspect })).toBe(false);
    expect(h.stopped).toEqual(['failure:disk']);
  });

  // The named regression: a file without rights was "an initialization error", which
  // named nothing the user could put right.
  it('is not taken for damaged while it is only out of reach: the file is named, and nothing is changed', async () => {
    established();
    rmSync(at(CORE));
    const { mkdirSync } = await import('node:fs');
    mkdirSync(at(CORE)); // something is there that cannot be read as a file
    expect(inspectCoreDb()).toEqual({ state: 'unavailable' });
    const before = files();
    expect(await start(1)).toBe(false);
    expect(asked).toEqual([coreDbUnavailableDialog(h.dir)]);
    for (const said of [CORE, h.dir, 'permissions', 'have not been deleted']) expect(asked[0].detail).toContain(said);
    // Neither Enter nor Escape starts the app over and over.
    expect([asked[0].buttons, asked[0].defaultId, asked[0].cancelId]).toEqual([['Restart Sarv Inbox', 'Quit'], 1, 1]);
    expect(h.stopped).toEqual(['quit']);
    expect(await start(0)).toBe(false);
    expect(h.stopped).toEqual(['quit', 'restart', 'quit']);
    expect(files()).toEqual(before);
  });
});

describe('a restore that fails', () => {
  for (const [what, name] of [['the damaged file cannot be moved', CORE], ['the new file cannot take its place', `${CORE}.restoring`]] as const) {
    it(`${what}: says so, deletes nothing, and offers the backup again`, async () => {
      established();
      damagePages();
      h.renameFails = name;
      expect(await start(0)).toBe(false);
      expect(h.stopped.at(0)).toContain('Nothing was deleted');
      expect(h.stopped.at(-1)).toBe('quit');
      expect(files().some((file) => file.includes('.restoring'))).toBe(false);
      h.renameFails = null;
      expect(await start(0)).toBe(true);
      expect(accounts()).toEqual(['acct-a', 'acct-b']);
    });
  }

  // Cut off after the damaged file was moved, before the new one was in its place.
  it('is finished at the next start when the app was closed in the middle', async () => {
    established();
    // A log that SQLite would replay into the restored file, and take the accounts out again.
    getCoreDb().exec('DELETE FROM account_registry');
    copyFileSync(at(`${CORE}-wal`), at('log'));
    closeCoreDb();
    rmSync(at(CORE));
    copyFileSync(at('log'), at(`${CORE}-wal`));
    expect(inspectCoreDb()).toMatchObject({ state: 'gone', backup: { file: 'sarvinbox-core.db.bak' } });
    expect(await start(0)).toBe(true);
    expect(accounts()).toEqual(['acct-a', 'acct-b']);
  });

  it('never restores a backup that broke since it was looked at', async () => {
    established();
    const verdict = inspectCoreDb();
    expect(verdict.state).toBe('ok');
    const backup = { file: 'sarvinbox-core.db.bak', from: new Date(), contents: { accounts: 2, removed: [], kept: [], primary: null } };
    damagePages('sarvinbox-core.db.bak');
    expect(() => restoreCoreDb(backup)).toThrow();
    expect(accounts()).toEqual(['acct-a', 'acct-b']);
  });
});

describe('removed accounts', () => {
  // The named risk: an old backup brings back an account the user removed.
  it('stay removed when the damaged file can still name them, and their sign-in goes', async () => {
    established();
    addAccount('acct-c');
    removed('acct-b');
    for (let i = 0; i < 40; i += 1) writeMeta(`filler ${i}`, 'x'.repeat(3000));
    closeCoreDb();
    // Damage only what was written last: the list of removed accounts still reads.
    const bytes = readFileSync(at(CORE));
    bytes.fill(0x5a, bytes.length - 4096 * 3);
    writeFileSync(at(CORE), bytes);
    expect(inspectCoreDb()).toMatchObject({ state: 'damaged', accountsReadable: true });
    expect(await start(0)).toBe(true);
    expect(accounts()).toEqual(['acct-a']);
    expect(JSON.parse(readMeta('removed_account_ids')!)).toEqual(['acct-b']);
    expect(h.secretsForgotten).toEqual(['acct-b']);
  });

  it('stay on the list of the backup when the damaged file says nothing', async () => {
    established();
    removed('acct-b');
    backupCoreDb({ forgetOlder: true });
    closeCoreDb();
    damagePages();
    h.secretsFail = true; // a vault that cannot be written does not undo the restore
    expect(await start(0)).toBe(true);
    expect(accounts()).toEqual(['acct-a']);
    expect(JSON.parse(readMeta('removed_account_ids')!)).toEqual(['acct-b']);
  });

  // Breaks: an account that was removed and added again is taken away by an old list.
  it('are not removed again when a newer copy knows they were added back', async () => {
    established();
    removed('acct-b');
    backupCoreDb();
    closeCoreDb();
    copyFileSync(at('sarvinbox-core.db.bak'), at('sarvinbox-core.db.bak.old'));
    writeMeta('removed_account_ids', null);
    addAccount('acct-b');
    backupCoreDb();
    closeCoreDb();
    const old = new Date(Date.now() - 1000);
    utimesSync(at('sarvinbox-core.db.bak.old'), old, old);
    damagePages();
    expect(await start(0)).toBe(true);
    expect(accounts()).toEqual(['acct-a', 'acct-b']);
  });

  it('are read from the newer backup when an older one is restored', async () => {
    established(); // the older copy: both accounts
    copyFileSync(at('sarvinbox-core.db.bak'), at('sarvinbox-core.db.bak.old'));
    removed('acct-a', 'acct-b');
    backupCoreDb(); // the newer: none left, both removed
    closeCoreDb();
    copyFileSync(at('sarvinbox-core.db.bak'), at('newer'));
    damagePages();
    expect(await start(0)).toBe(true);
    expect(accounts()).toEqual([]);
  });
});

describe('the mailboxes', () => {
  // Breaks (data loss): the restored list does not know an account added since the
  // backup, and the sweep of leftover files deletes its mailbox.
  it('are all kept for accounts the restored list may not know', async () => {
    established();
    createDatabase(mailbox('1'));
    createDatabase(mailbox('2'));
    createDatabase('sarvinbox-contacts.db');
    damagePages();
    expect(await start(0)).toBe(true);
    expect(JSON.parse(readMeta('kept_mailbox_files')!)).toEqual(expect.arrayContaining([mailbox('1'), mailbox('2')]));
    expect(files()).toEqual(expect.arrayContaining([mailbox('1'), mailbox('2')]));
  });
});

describe('without a usable backup', () => {
  it('opens a list that can still be read when asked to, and changes nothing', async () => {
    addAccount('acct-a');
    for (let i = 0; i < 40; i += 1) writeMeta(`filler ${i}`, 'x'.repeat(3000));
    closeCoreDb();
    const bytes = readFileSync(at(CORE));
    bytes.fill(0x5a, bytes.length - 4096 * 3);
    writeFileSync(at(CORE), bytes);
    expect(await start(0)).toBe(true);
    expect(asked[0].buttons).toEqual(['Open anyway', 'Quit']);
    expect(files().some((name) => name.includes('.damaged-'))).toBe(false);
    expect(accounts()).toEqual(['acct-a']);
    expect(backupCoreDb()).toBe(false); // and never copies the damage
  });

  it('starts anew only when asked, with the file set aside and the mailboxes kept', async () => {
    addAccount('acct-a');
    closeCoreDb();
    createDatabase(mailbox('1'));
    damagePages();
    expect(await start(1)).toBe(false);
    expect(files().some((name) => name.includes('.damaged-'))).toBe(false);
    expect(await start(0)).toBe(true);
    expect(asked[1].buttons).toEqual(['Start without it', 'Quit']);
    expect(asked[1].detail).toContain('do not come back');
    expect(accounts()).toEqual([]);
    expect(JSON.parse(readMeta('kept_mailbox_files')!)).toEqual([mailbox('1')]);
    expect(files().filter((name) => name.includes('.damaged-') && !/-(wal|shm)$/.test(name))).toHaveLength(1);
  });

  // Breaks: no account can be added again, because the old mailbox has no owner.
  it('sets the legacy mailbox aside when nothing says whose it is, and keeps it otherwise', async () => {
    addAccount('acct-a');
    closeCoreDb();
    createDatabase('sarvinbox.db');
    damagePages();
    expect(await start(0)).toBe(true);
    expect(existsSync(at('sarvinbox.db'))).toBe(false);
    expect(files().some((name) => name.startsWith('sarvinbox.db.damaged-'))).toBe(true);
    expect(readMeta('primary_account_id')).toBeNull();
  });

  it('keeps the legacy mailbox with the owner an unusable backup still names', async () => {
    writeMeta('primary_account_id', 'acct-a');
    writeMeta('removed_account_ids', '["acct-x"]');
    for (let i = 0; i < 40; i += 1) writeMeta(`filler ${i}`, 'x'.repeat(3000));
    backupCoreDb();
    closeCoreDb();
    createDatabase('sarvinbox.db');
    const bytes = readFileSync(at('sarvinbox-core.db.bak'));
    bytes.fill(0x5a, bytes.length - 4096 * 3);
    writeFileSync(at('sarvinbox-core.db.bak'), bytes);
    damagePages();
    expect(await start(0)).toBe(true);
    expect(existsSync(at('sarvinbox.db'))).toBe(true);
    expect(readMeta('primary_account_id')).toBe('acct-a');
    expect(readMeta('removed_account_ids')).toBe('["acct-x"]');
  });

  // Breaks: the file was deleted by a cleaning tool, and the app greets like a new install.
  it('says that the list is gone when the mailboxes show there was one', async () => {
    createDatabase(mailbox('1'));
    expect(await start(1)).toBe(false);
    expect(asked[0].message).toContain('missing or empty');
    writeFileSync(at(CORE), ''); // SQLite would open it as a new, empty database
    expect(inspectCoreDb()).toMatchObject({ state: 'gone', backup: null });
  });
});

describe('the key', () => {
  // Breaks: a db-key.bin of another profile is answered with "damaged", and a whole file
  // is replaced; or, as before, with the advice to unlock a keychain that is open.
  it('that opens nothing here stops with the name of its file and offers no backup', async () => {
    established();
    createDatabase(mailbox('1'));
    h.key = 'b'.repeat(64);
    expect(inspectCoreDb()).toEqual({ state: 'key-unusable', why: 'opens-nothing' });
    const before = files();
    expect(await start(0)).toBe(false);
    expect(h.stopped).toEqual(['quit']);
    expect(asked).toEqual([keyUnusableDialog('opens-nothing', h.dir)]);
    expect(asked[0].buttons).toEqual(['Quit']);
    expect(files()).toEqual(before);
    h.key = 'a'.repeat(64);
    expect(await start()).toBe(true);
    expect(accounts()).toEqual(['acct-a', 'acct-b']);
  });

  it('that opens a mailbox is right, so the account list is damaged', () => {
    addAccount('acct-a');
    closeCoreDb();
    damageStart();
    expect(inspectCoreDb()).toMatchObject({ state: 'key-unusable' }); // nothing else to try it on
    createDatabase('sarvinbox.db', null); // not encrypted: opens with any key, proves nothing
    expect(inspectCoreDb()).toMatchObject({ state: 'key-unusable' });
    createDatabase(mailbox('1'));
    expect(inspectCoreDb()).toEqual({ state: 'damaged', backup: null, accountsReadable: false });
  });

  it('that cannot be unlocked is a key problem, not a damaged file', async () => {
    established();
    h.keyError = new Error('DB key is encrypted but safeStorage is unavailable');
    expect(await start()).toBe(false);
    expect(h.stopped).toEqual(['failure:DB key is encrypted but safeStorage is unavailable']);
  });

  // The named regression: an emptied, replaced or locked db-key.bin sent the user to
  // their keychain, and to signing out of their Mac, for nothing.
  it('whose file is no use stops with its name, its folder and what may have happened', async () => {
    established();
    const before = files();
    for (const why of ['unreadable', 'no-key', 'sealed-elsewhere'] as const) {
      h.keyError = new DbKeyFileError('x', why);
      expect(await start(0)).toBe(false);
      expect(asked.at(-1)).toEqual(keyUnusableDialog(why, h.dir));
      expect(h.log.join('\n')).toContain(`key-unusable (${why})`);
    }
    expect(h.stopped).toEqual(['quit', 'quit', 'quit']);
    expect(files()).toEqual(before);
    for (const { detail, buttons } of asked) {
      for (const said of ['db-key.bin', h.dir, 'have not been deleted']) expect(detail).toContain(said);
      expect(detail).not.toMatch(/sign out|unlock/i);
      expect(buttons).toEqual(['Quit']);
    }
    expect(asked[0].detail).toContain('permissions');
    // Only a file that the key store itself refuses may be about the key store.
    const about = (why: 'no-key' | 'sealed-elsewhere', platform: NodeJS.Platform) => keyUnusableDialog(why, '/f', platform).detail!;
    expect(about('sealed-elsewhere', 'darwin')).toContain('your Mac’s keychain was reset');
    expect(about('sealed-elsewhere', 'win32')).toContain('your Windows sign-in was reset');
    expect(about('sealed-elsewhere', 'linux')).toContain('your system keyring was reset');
    expect(about('no-key', 'darwin')).not.toContain('keychain');
  });

  // Breaks: after a reset keychain the one instruction is to put back the file that is
  // there already, at every start, and nothing says how to go on.
  it('locked with a key that is lost says what else can be done, and only then', () => {
    const detail = keyUnusableDialog('sealed-elsewhere', '/f', 'darwin').detail!;
    expect(detail).toContain('If the file came from elsewhere, put the one that belongs to this folder back');
    expect(detail).toContain('If your Mac’s keychain was reset, only a backup of this computer from before that has the key.');
    expect(detail).toContain('give the folder another name'); // nothing is deleted to start anew
    expect(keyUnusableDialog('sealed-elsewhere', '/f', 'win32').detail).toContain('If your Windows sign-in was reset');
    for (const why of ['unreadable', 'no-key', 'opens-nothing'] as const) expect(keyUnusableDialog(why, '/f').detail).not.toMatch(/reset|another name/);
  });

  // Breaks: a new key is made beside data only the old one opens, and the old mail is
  // locked for good while the app looks new.
  it('whose file is gone stops with its name, unless nothing here needs it', async () => {
    h.keyMissing = true;
    expect(await start()).toBe(true); // a new install
    createDatabase('sarvinbox.db', null);
    expect(await start()).toBe(true); // from before encryption
    established();
    const before = files();
    expect(await start(0)).toBe(false);
    expect(asked.at(-1)).toEqual(keyGoneDialog(h.dir));
    expect(asked.at(-1)!.detail).toContain('db-key.bin');
    expect(h.stopped).toEqual(['quit']);
    expect(files()).toEqual(before);
    expect(statSync(at(CORE)).size).toBeGreaterThan(0);
  });
});
