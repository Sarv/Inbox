import { EventEmitter } from 'node:events';
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import Database from 'better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

// What breaks if this file fails: a damaged mailbox shows as an account without mail, a
// whole mailbox is thrown away over a wrong key, or a file is moved nobody agreed to.

const h = vi.hoisted(() => ({
  dir: '', key: 'a'.repeat(64), primary: null as string | null, window: null as unknown, answer: 1, throwOnDialog: false,
  /** Answers to the next questions, before `answer` applies. */
  answers: [] as number[],
  /** How the restart ends: done, called off by the user, or refused by the system. */
  restart: 'done' as 'done' | 'called off' | 'refused',
  asked: [] as Array<{ title: string; message: string; detail: string; buttons: string[]; defaultId: number; cancelId: number }>,
  did: [] as string[], log: [] as string[], watcher: null as import('../../../../electron/services/accounts-runtime').MailboxWatcher | null,
  accounts: [{ id: 'acct-a', email: 'ada@example.test' }, { id: 'acct-b', email: 'bo@example.test' }],
}));
vi.mock('electron', () => ({
  app: { getPath: () => h.dir },
  dialog: {
    showMessageBox: async (window: unknown, options: (typeof h.asked)[number]) => {
      if (h.throwOnDialog) throw new Error('no display');
      expect(window).toBe(h.window);
      h.asked.push(options);
      return { response: h.answers.shift() ?? h.answer };
    },
    showErrorBox: (title: string) => { h.did.push(`error:${title}`); },
  },
  shell: { showItemInFolder: (path: string) => { h.did.push(`show:${path}`); } },
}));
vi.mock('../../../../electron/shared', () => ({ getMainWindow: () => h.window }));
vi.mock('../../../../electron/services/db-key-store', () => ({ getDbEncryptionKey: () => h.key }));
vi.mock('../../../../electron/services/core-db', async () => await import('../../../../electron/services/__testing__/fake-core-db'));
vi.mock('../../../../electron/services/accounts-registry', () => ({ listRegistryAccounts: () => h.accounts }));
vi.mock('../../../../electron/services/accounts-runtime', async () => ({
  PRIMARY_DB_FILE: 'sarvinbox.db',
  SHARED_CONTACTS_FILE: (await import('../../../../../../packages/storage-node/src/shared-contacts')).SHARED_CONTACTS_FILE,
  watchMailboxes: (watcher: typeof h.watcher) => { h.watcher = watcher; },
  clearPrimaryAccountId: () => { h.did.push('clear-primary'); },
  loadPrimaryAccountId: () => h.primary,
  legacyDbExists: () => existsSync(join(h.dir, 'sarvinbox.db')),
}));
vi.mock('@sarvinbox/core', async () => {
  const add = (...args: unknown[]): void => { h.log.push(args.map((arg) => (typeof arg === 'string' ? arg : JSON.stringify(arg))).join(' ')); };
  return {
    ...(await import('../../../helpers/core-log-helpers')),
    formatBytes: (await import('../../../../../../packages/core/src/utils/format-bytes')).formatBytes,
    createLogger: () => ({ info: add, debug: add, warn: add, error: add }),
  };
});

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { applyDbKey } from '../../../../../../packages/storage-node/src/db-encryption';
import { resetFakeCoreDb, state as core } from '../../../../electron/services/__testing__/fake-core-db';

// Real files, and a key derived for each connection: slow on a busy machine.
vi.setConfig({ testTimeout: heavyTestTimeout(800) });

type Recovery = typeof import('../../../../electron/services/mailbox-recovery');
let recovery: Recovery;
const A = `sarvinbox-${'1'.repeat(32)}.db`;
const B = `sarvinbox-${'2'.repeat(32)}.db`;
const CONTACTS = 'sarvinbox-contacts.db';
const at = (name: string): string => join(h.dir, name);
const set = (): string[] => readdirSync(h.dir).filter((name) => name.includes('.damaged-') && !/-(wal|shm)$/.test(name));
const requests = (): unknown => JSON.parse(core.meta.get('mailbox_replace_requests') ?? 'null');

function create(name: string, key = h.key): void {
  const db = new Database(at(name));
  applyDbKey(db, key);
  db.pragma('journal_mode = WAL');
  db.exec('CREATE TABLE mail (id INTEGER PRIMARY KEY, body TEXT)');
  const add = db.prepare('INSERT INTO mail (body) VALUES (?)');
  db.transaction(() => { for (let i = 0; i < 300; i += 1) add.run('x'.repeat(500)); })();
  db.close();
}
/** What SQLite itself says when this file is opened and read, as the storage would throw it. */
function openingFails(name: string): unknown {
  const db = new Database(at(name));
  try {
    applyDbKey(db, h.key);
    db.prepare('SELECT COUNT(*), SUM(LENGTH(body)) FROM mail').get();
    return null;
  } catch (error) { return error; } finally { db.close(); }
}
function overwrite(name: string, from: number, to: number): void {
  const bytes = readFileSync(at(name));
  bytes.fill(0x5a, from, to);
  writeFileSync(at(name), bytes);
}
const inside = (name: string): void => overwrite(name, 4096 * 4, 4096 * 30);
const firstPage = (name: string): void => overwrite(name, 100, 4096);
class FakeWindow extends EventEmitter {
  visible = true;
  destroyed = false;
  isVisible(): boolean { return this.visible; }
  isDestroyed(): boolean { return this.destroyed; }
}
const settle = async (): Promise<void> => { for (let i = 0; i < 20; i += 1) await Promise.resolve(); await new Promise((resolve) => setImmediate(resolve)); };
/** Start the app: a new process, with what the last one left on disk. */
async function launch(): Promise<void> {
  vi.resetModules();
  recovery = await import('../../../../electron/services/mailbox-recovery');
  recovery.startMailboxRecovery({ restartApp: async () => {
    h.did.push('restart');
    if (h.restart === 'refused') throw new Error('declined');
    return h.restart === 'done';
  } });
  recovery.replaceDamagedMailboxes();
}

beforeEach(async () => {
  Object.assign(h, { dir: mkdtempSync(join(tmpdir(), 'mailbox-recovery-')), key: 'a'.repeat(64), primary: null, window: new FakeWindow(), answer: 1, throwOnDialog: false, restart: 'done', answers: [], asked: [], did: [], log: [] });
  resetFakeCoreDb();
  for (const name of [A, B, CONTACTS]) create(name);
  await launch();
});
afterEach(() => {
  // Never an address, an account id, a file path or SQLite's words in the log.
  expect(h.log.join('\n')).not.toMatch(/@example|acct-|mailbox-recovery-|malformed|not a database/);
  rmSync(h.dir, { recursive: true, force: true });
});

describe('what is wrong with a mailbox', () => {
  it('is damage when the key opens it and a page in it is broken', () => {
    inside(A);
    expect(recovery.diagnoseMailbox(A, 'acct-a', openingFails(A))).toEqual({ file: A, trouble: 'damaged', accountId: 'acct-a' });
  });

  // The named regression: a key problem must never be answered with a rebuild.
  it('is a lock when the key does not fit, whatever opened before', () => {
    h.watcher!.opened(B); // another account's file says nothing about this one
    h.key = 'b'.repeat(64);
    core.meta.clear(); // the notes are in the core DB, so another key brings another set of them
    expect(recovery.diagnoseMailbox(A, 'acct-a', openingFails(A))).toMatchObject({ trouble: 'locked' });
    h.key = 'a'.repeat(64);
    // Another copy of the file, made with another key, in the place of the one that opened.
    h.watcher!.opened(A);
    rmSync(at(A));
    create(A, 'c'.repeat(64));
    expect(recovery.diagnoseMailbox(A, 'acct-a', openingFails(A))).toEqual({ file: A, trouble: 'locked', accountId: 'acct-a' });
  });

  // Breaks: damage at the start of the file looks like a wrong key to SQLite, and the
  // user of a damaged mailbox is told to look for a key that is right.
  it('is damage at the first page only for a file this key has opened before', () => {
    firstPage(A);
    expect(recovery.diagnoseMailbox(A, 'acct-a', openingFails(A))).toMatchObject({ trouble: 'locked' });
    rmSync(at(A));
    create(A);
    h.watcher!.opened(A);
    firstPage(A);
    expect(recovery.diagnoseMailbox(A, 'acct-a', openingFails(A))).toMatchObject({ trouble: 'damaged' });
    // And nothing is offered when it cannot be read whether it had.
    core.fail.add('meta-read');
    expect(recovery.diagnoseMailbox(A, 'acct-a', openingFails(A))).toBeNull();
  });

  // Breaks: the damaged contact list, which every mailbox attaches, costs the user all
  // of their mailboxes, one rebuild at a time.
  it('is looked for in the shared contact list first', () => {
    inside(CONTACTS);
    expect(recovery.diagnoseMailbox(A, 'acct-a', openingFails(CONTACTS))).toEqual({ file: CONTACTS, trouble: 'damaged', accountId: null });
  });

  // Breaks: a busy disk or a full one is answered by moving the mailbox away.
  it('is nothing when the failure is not about the file', () => {
    for (const code of ['SQLITE_BUSY', 'SQLITE_IOERR_READ', 'SQLITE_FULL', 'SQLITE_CORRUPT_VTAB', 'ENOENT']) {
      expect(recovery.diagnoseMailbox(A, 'acct-a', Object.assign(new Error('x'), { code }))).toBeNull();
    }
    // "Not a database", and yet every file opens: it was something else.
    expect(recovery.diagnoseMailbox(A, 'acct-a', Object.assign(new Error('x'), { code: 'SQLITE_NOTADB' }))).toBeNull();
    // The contact list cannot be looked at: whose damage it is stays open.
    const corrupt = Object.assign(new Error('x'), { code: 'SQLITE_CORRUPT' });
    expect(recovery.diagnoseMailbox(A, 'acct-a', corrupt)).toMatchObject({ file: A });
    rmSync(at(CONTACTS));
    mkdirSync(at(CONTACTS));
    expect(recovery.diagnoseMailbox(A, 'acct-a', corrupt)).toBeNull();
  });
});

describe('telling the user', () => {
  it('names the account, what is lost and where the file stays, and moves nothing by itself', async () => {
    inside(A);
    expect(h.watcher!.failed(A, 'acct-a', openingFails(A))).toBe(true);
    expect(h.watcher!.failed(A, 'acct-a', openingFails(A))).toBe(true); // every later read fails as well
    await settle();
    expect(h.asked).toHaveLength(1);
    const [question] = h.asked;
    expect(question.message).toBe('The mailbox for ada@example.test on this computer is damaged.');
    for (const lost of ['labels', 'snoozed', 'filters', 'Outbox', 'drafts', 'not deleted', h.dir]) expect(question.detail).toContain(lost);
    expect(question.buttons).toEqual(['Rebuild from the server', 'Not now']);
    expect([question.defaultId, question.cancelId]).toEqual([1, 1]);
    expect([requests(), h.did, set()]).toEqual([null, [], []]);
  });

  // The other half of the named regression.
  it('says a locked mailbox is locked, and offers no rebuild', async () => {
    h.key = 'b'.repeat(64);
    rmSync(at(CONTACTS));
    create(CONTACTS); // the contact list is this key's; only the mailbox is not
    h.answer = 0;
    expect(h.watcher!.failed(A, 'acct-a', openingFails(A))).toBe(true);
    await settle();
    expect(h.asked[0].buttons).toEqual(['OK']);
    expect(h.asked[0].message).toBe('Sarv Inbox could not unlock the mailbox for ada@example.test.');
    expect(h.asked[0].detail).toContain('db-key.bin');
    expect(h.asked[0].detail).not.toMatch(/rebuild|download/i);
    expect([requests(), h.did, set()]).toEqual([null, [], []]);
  });

  it('names the key store of each system, and the contact list by its name', () => {
    const report = { file: A, trouble: 'locked', accountId: null } as const;
    const about = (platform: NodeJS.Platform): string => recovery.mailboxDialog(report, { email: null, folder: '/f', platform }).detail!;
    expect([about('darwin'), about('win32'), about('linux')].map((text) => /protects/.exec(text) && text.split(' protects')[0].split('that ')[1]))
      .toEqual(['your Mac’s keychain', 'your Windows sign-in', 'your system keyring']);
    const list = (trouble: 'locked' | 'damaged') => recovery.mailboxDialog({ file: CONTACTS, trouble, accountId: null }, { email: null, folder: '/f' });
    expect(list('locked').message).toContain('the contact list');
    expect(list('damaged').buttons![0]).toBe('Start a new list');
    expect(list('damaged').detail).toContain('notes');
  });

  it('waits for a window, and until it is on screen', async () => {
    const window = h.window as FakeWindow;
    h.window = null;
    inside(A);
    h.watcher!.failed(A, 'acct-a', openingFails(A));
    await settle();
    expect(h.asked).toEqual([]);
    h.window = window;
    window.visible = false;
    recovery.askAboutMailboxes();
    recovery.askAboutMailboxes(); // a second window, or a second call, asks nothing twice
    await settle();
    expect(h.asked).toEqual([]);
    window.emit('show');
    await settle();
    expect(h.asked).toHaveLength(1);
  });

  it('keeps the question for the next window when this one is closed first', async () => {
    const window = h.window as FakeWindow;
    window.visible = false;
    inside(A);
    h.watcher!.failed(A, 'acct-a', openingFails(A));
    window.destroyed = true;
    window.emit('closed');
    await settle();
    h.window = new FakeWindow();
    recovery.askAboutMailboxes();
    await settle();
    expect(h.asked).toHaveLength(1);
  });

  it('says it again when the user picks the account, but not over an open question', async () => {
    inside(A);
    h.watcher!.failed(A, 'acct-a', openingFails(A));
    recovery.remindAboutMailbox('acct-a');
    await settle();
    expect(h.asked).toHaveLength(1);
    recovery.remindAboutMailbox('acct-b'); // nothing is wrong with that one
    recovery.remindAboutMailbox('acct-a');
    await settle();
    expect(h.asked).toHaveLength(2);
  });

  it('survives a dialog that cannot be shown', async () => {
    h.throwOnDialog = true;
    inside(A);
    h.watcher!.failed(A, 'acct-a', openingFails(A));
    await settle();
    expect(h.log.join('\n')).toContain('could not be shown');
  });
});

describe('a file that may not be opened', () => {
  /** What the storage throws for a file it is refused. */
  const refusal = (name: string): unknown => { try { new Database(at(name)); return null; } catch (error) { return error; } };
  const cantOpen = Object.assign(new Error('unable to open database file'), { code: 'SQLITE_CANTOPEN' });
  const blocked = (name: string): void => { rmSync(at(name)); mkdirSync(at(name)); };

  // The named regression: "Could not load your folders", and not a word about the file.
  it('is named with its account and folder, and nothing is offered that changes it', async () => {
    blocked(A);
    h.answer = 0;
    // Tried again later: its rights can be put right while the app runs.
    expect(h.watcher!.failed(A, 'acct-a', refusal(A))).toBe(false);
    expect(h.watcher!.failed(A, 'acct-a', refusal(A))).toBe(false);
    await settle();
    expect(h.asked).toHaveLength(1); // once, however often it is tried
    expect(h.asked[0].message).toBe('Sarv Inbox could not open the mailbox for ada@example.test.');
    for (const said of [A, h.dir, 'permissions', 'Nothing was deleted or changed', 'other accounts keep working']) expect(h.asked[0].detail).toContain(said);
    expect(h.asked[0].detail).not.toMatch(/rebuild|download|start a new/i);
    expect(h.asked[0].buttons).toEqual(['OK']);
    expect([requests(), h.did, set()]).toEqual([null, [], []]);
    // Damaged as well, once it opens again: that is news.
    rmSync(at(A), { recursive: true });
    create(A);
    inside(A);
    h.answer = 1;
    expect(h.watcher!.failed(A, 'acct-a', openingFails(A))).toBe(true);
    await settle();
    expect(h.asked.at(-1)!.message).toContain('is damaged');
  });

  // Breaks: choosing the account does nothing at all, and the message is long closed.
  it('is said again when the user picks the account, and anew once it had opened in between', async () => {
    blocked(A);
    h.watcher!.failed(A, 'acct-a', refusal(A));
    await settle();
    h.watcher!.failed(A, 'acct-a', refusal(A));
    recovery.remindAboutMailbox('acct-a');
    await settle();
    expect(h.asked).toHaveLength(2);
    rmSync(at(A), { recursive: true });
    create(A);
    h.watcher!.opened(A, 'acct-a', []);
    blocked(A);
    h.watcher!.failed(A, 'acct-a', refusal(A));
    await settle();
    expect(h.asked).toHaveLength(3);
  });

  // Root may open everything, and Windows has no such rights.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)('is found by its rights, and a busy one stays silent', async () => {
    chmodSync(at(A), 0o000);
    const error = refusal(A);
    expect(recovery.diagnoseMailbox(A, 'acct-a', error)).toEqual({ file: A, trouble: 'refused', accountId: 'acct-a' });
    expect(recovery.diagnoseMailbox(A, 'acct-a', Object.assign(new Error('x'), { code: 'SQLITE_BUSY' }))).toBeNull();
    chmodSync(at(A), 0o600);
    // Every mailbox attaches the contact list: that one is to blame, not the mailbox.
    chmodSync(at(CONTACTS), 0o400);
    expect(recovery.diagnoseMailbox(A, 'acct-a', Object.assign(new Error('x'), { code: 'SQLITE_READONLY' }))).toEqual({ file: CONTACTS, trouble: 'refused', accountId: null });
    chmodSync(at(CONTACTS), 0o600);
  });

  it('is the contact list when only that one is out of reach, and is called so', async () => {
    blocked(CONTACTS);
    h.watcher!.failed(A, 'acct-a', cantOpen);
    await settle();
    expect(h.asked[0].message).toBe('Sarv Inbox could not open the contact list.');
    expect(h.asked[0].detail).toContain('Your mailboxes open again once the contact list does.');
    // Not there at all is not refused: the mailbox is the one that failed.
    rmSync(at(CONTACTS), { recursive: true });
    expect(recovery.diagnoseMailbox(A, 'acct-a', cantOpen)).toMatchObject({ file: A });
  });
});

describe('a mailbox that was here and is missing', () => {
  /** SQLite has just made a new file under this name. */
  const madeAnew = (name: string): void => { rmSync(at(name), { force: true }); create(name); };

  // The named regression: labels, filters, snoozes and a scheduled message of the account
  // were gone, and neither the user nor the log was told.
  it('is said once, with what does not come back, and the new one is remembered', async () => {
    core.meta.set('contact-recount:v1:acct-a', 'then');
    core.meta.set('contact-recount:v1:acct-b', 'then');
    h.watcher!.opened(A, 'acct-a', []);
    madeAnew(A);
    h.watcher!.opened(A, 'acct-a', [A]);
    await settle();
    expect(h.asked).toHaveLength(1);
    expect(h.asked[0].message).toBe('The mailbox for ada@example.test was missing from this computer.');
    for (const lost of ['downloads your mail again', 'do not come back', 'labels', 'snoozed', 'filters', 'scheduled', h.dir]) expect(h.asked[0].detail).toContain(lost);
    expect(h.asked[0].buttons).toEqual(['OK']);
    expect(h.log.join('\n')).toContain('was missing or empty');
    // What was done once over the old mail is done again over the new.
    expect(core.meta.has('contact-recount:v1:acct-a')).toBe(false);
    expect(core.meta.has('contact-recount:v1:acct-b')).toBe(true);
    // The next starts find what they expect.
    h.watcher!.opened(A, 'acct-a', []);
    await launch();
    h.watcher!.opened(A, 'acct-a', []);
    await settle();
    expect(h.asked).toHaveLength(1);
  });

  // Breaks: adding an account greets the user with a message about lost mail.
  it('is not a new account, nor a file that was replaced while it was there', async () => {
    h.watcher!.opened(A, 'acct-a', [A, CONTACTS]);
    madeAnew(A);
    h.watcher!.opened(A, 'acct-a', []); // encrypted anew, or a copy put back by hand
    await settle();
    expect(h.asked).toEqual([]);
    expect(core.meta.get(`mailbox_opened:${A}`)).toBe(readFileSync(at(A)).subarray(0, 16).toString('hex'));
  });

  it('is said for the contact list too, once for all accounts', async () => {
    core.meta.set('contact-recount:v1:acct-a', 'then');
    core.meta.set('contact-recount:v1:acct-b', 'then');
    h.watcher!.opened(A, 'acct-a', []);
    h.watcher!.opened(B, 'acct-b', []);
    madeAnew(CONTACTS);
    h.watcher!.opened(A, 'acct-a', [CONTACTS]);
    h.watcher!.opened(B, 'acct-b', [CONTACTS]); // was being opened at the same moment
    await settle();
    expect(h.asked.map((said) => said.message)).toEqual(['The contact list was missing from this computer.']);
    expect(h.asked[0].detail).toContain('Names, notes, favorites');
    expect(h.asked[0].detail).toContain('Your mail is not touched');
    expect([...core.meta.keys()].filter((key) => key.startsWith('contact-recount'))).toEqual([]);
  });

  // The account of the old single mailbox gets a file of its own when that one is gone.
  it('is found for the legacy mailbox, whose account opens another file', async () => {
    create('sarvinbox.db');
    h.primary = 'acct-a';
    h.watcher!.opened('sarvinbox.db', 'acct-a', []);
    rmSync(at(A));
    h.watcher!.opened(B, 'acct-b', [B]); // another account says nothing about it
    rmSync(at('sarvinbox.db'));
    create(A);
    h.watcher!.opened(A, 'acct-a', [A]);
    h.watcher!.opened(A, 'acct-a', []);
    await settle();
    expect(h.asked.map((said) => said.message)).toEqual(['The mailbox for ada@example.test was missing from this computer.']);
    expect(core.meta.has('mailbox_opened:sarvinbox.db')).toBe(false);
  });

  // Unreadable is not "was here": nothing is claimed that is not known.
  it('is not claimed when it cannot be read whether it was here', async () => {
    h.watcher!.opened(A, 'acct-a', []);
    madeAnew(A);
    core.fail.add('meta-read');
    h.watcher!.opened(A, 'acct-a', [A]);
    await settle();
    expect(h.asked).toEqual([]);
    expect(h.log.join()).toContain('could not note');
  });
});

describe('replacing a damaged mailbox', () => {
  /** The user agrees, and the app starts again. */
  async function agree(name: string, accountId: string | null): Promise<void> {
    h.answer = 0;
    h.watcher!.failed(name, accountId, openingFails(name));
    await settle();
    expect(h.did).toEqual(['restart']);
    h.did = [];
    h.asked = [];
  }

  it('moves the file aside at the next start, never deletes it, and says where it is', async () => {
    core.meta.set('contact-recount:v1:acct-a', 'then');
    core.meta.set('contact-recount:v1:acct-b', 'then');
    h.watcher!.opened(A);
    inside(A);
    const damaged = readFileSync(at(A));
    await agree(A, 'acct-a');
    expect(existsSync(at(A))).toBe(true); // still open in this process: not touched yet
    h.answer = 1;
    await launch();
    expect(existsSync(at(A))).toBe(false);
    expect(set()).toHaveLength(1);
    expect(readFileSync(at(set()[0])).equals(damaged)).toBe(true);
    expect(existsSync(at(B)) && existsSync(at(CONTACTS))).toBe(true);
    recovery.askAboutMailboxes();
    await settle();
    expect(h.asked[0].message).toContain('ada@example.test is being built again');
    expect(h.asked[0].detail).toContain(at(set()[0]));
    expect(h.did).toEqual([`show:${at(set()[0])}`]);
    // What was true of the old file is not of the new one; the other account keeps its own.
    expect(core.meta.has(`mailbox_opened:${A}`)).toBe(false);
    expect(core.meta.has('contact-recount:v1:acct-a')).toBe(false);
    expect(core.meta.has('contact-recount:v1:acct-b')).toBe(true);
    expect(JSON.parse(core.meta.get('mailbox_set_aside:acct-a')!)).toEqual(set());
    // Done once: the new mailbox is not moved at the start after that.
    create(A);
    await launch();
    expect(existsSync(at(A))).toBe(true);
    expect(set()).toHaveLength(1);
  });

  it('gives the legacy mailbox\'s account a file of its own', async () => {
    create('sarvinbox.db');
    inside('sarvinbox.db');
    await agree('sarvinbox.db', 'acct-a');
    await launch();
    expect(h.did).toEqual(['clear-primary']);
    expect(existsSync(at('sarvinbox.db'))).toBe(false);
  });

  it('starts a new contact list, and has every mailbox counted into it', async () => {
    core.meta.set('contact-recount:v1:acct-a', 'then');
    core.meta.set('contact-recount:v1:acct-b', 'then');
    inside(CONTACTS);
    await agree(A, 'acct-a').catch(() => undefined);
    h.watcher!.failed(A, 'acct-a', openingFails(CONTACTS));
    await settle();
    h.asked = [];
    await launch();
    recovery.askAboutMailboxes();
    await settle();
    expect(existsSync(at(CONTACTS))).toBe(false);
    expect(existsSync(at(A)) && existsSync(at(B))).toBe(true);
    expect([...core.meta.keys()].filter((key) => key.startsWith('contact-recount'))).toEqual([]);
    expect(h.asked[0].message).toBe('A new contact list was started.');
  });

  // Breaks (data loss): the user put a good copy back meanwhile, and it is moved away.
  it('never moves another file of the same name', async () => {
    copyFileSync(at(A), at('good copy'));
    inside(A);
    await agree(A, 'acct-a');
    rmSync(at(A));
    create(A);
    await launch();
    expect(existsSync(at(A))).toBe(true);
    expect(set()).toEqual([]);
    expect(requests()).toBeNull();
  });

  it('finishes a start that was cut off after the file was moved', async () => {
    h.watcher!.opened(A);
    inside(A);
    await agree(A, 'acct-a');
    const [{ aside }] = requests() as Array<{ aside: string }>;
    copyFileSync(at(A), at(aside));
    rmSync(at(A));
    await launch();
    expect(core.meta.has(`mailbox_opened:${A}`)).toBe(false);
    expect(requests()).toBeNull();
  });

  // Breaks: of two damaged accounts only one is rebuilt, because the app restarts before
  // the second question is answered; or it is started twice, once for each.
  it('replaces every mailbox that was agreed to, each with its own account', async () => {
    inside(A);
    inside(B);
    h.answer = 0;
    h.watcher!.failed(A, 'acct-a', openingFails(A));
    h.watcher!.failed(B, 'acct-b', openingFails(B));
    await settle();
    expect(h.asked.map((question) => question.message)).toEqual([expect.stringContaining('ada@example.test'), expect.stringContaining('bo@example.test')]);
    expect(h.did).toEqual(['restart']);
    await launch();
    expect(set()).toHaveLength(2);
    expect([existsSync(at(A)), existsSync(at(B))]).toEqual([false, false]);
    for (const [account, file] of [['acct-a', A], ['acct-b', B]]) {
      expect(JSON.parse(core.meta.get(`mailbox_set_aside:${account}`)!)).toEqual([expect.stringContaining(file)]);
    }
  });

  // Breaks: a file another program holds (Windows) is half moved, or taken for replaced.
  it('leaves a file where it is when it cannot be moved, and the user is asked again', async () => {
    h.watcher!.opened(A);
    inside(A);
    await agree(A, 'acct-a');
    const [{ aside }] = requests() as Array<{ aside: string }>;
    mkdirSync(join(at(aside), 'in the way'), { recursive: true });
    const damaged = readFileSync(at(A));
    await launch();
    expect(readFileSync(at(A)).equals(damaged)).toBe(true);
    expect(core.meta.has(`mailbox_opened:${A}`)).toBe(true);
    expect(core.meta.has('mailbox_set_aside:acct-a')).toBe(false);
    recovery.askAboutMailboxes();
    await settle();
    expect(h.asked).toEqual([]); // nothing was replaced, so nothing says it was
    h.watcher!.failed(A, 'acct-a', openingFails(A));
    await settle();
    expect(h.asked).toHaveLength(1);
  });

  // Breaks: the mailbox that was just built is moved aside at the next start as well.
  it('does not take the new mailbox when it could not be noted that the old one was replaced', async () => {
    inside(A);
    await agree(A, 'acct-a');
    core.fail.add('meta-write');
    await launch();
    core.fail.clear();
    expect(set()).toHaveLength(1);
    create(A);
    await launch();
    expect(existsSync(at(A))).toBe(true);
    expect(set()).toHaveLength(1);
  });

  it('says nothing about a file that is gone altogether', async () => {
    inside(A);
    await agree(A, 'acct-a');
    rmSync(at(A));
    await launch();
    recovery.askAboutMailboxes();
    await settle();
    expect(h.asked).toEqual([]);
  });

  // The rule of this file: what could not be read moves nothing.
  it('moves nothing when it cannot be read what was agreed, or that makes no sense', async () => {
    inside(A);
    await agree(A, 'acct-a');
    core.fail.add('meta-read');
    await launch();
    expect(set()).toEqual([]);
    core.fail.clear();
    const salt = readFileSync(at(A)).subarray(0, 16).toString('hex');
    for (const bad of ['not json', '{}', JSON.stringify([
      null,
      { file: 'sarvinbox-core.db', aside: 'sarvinbox-core.db.damaged-1', accountId: null, salt },
      { file: A, aside: `../${A}.damaged-1`, accountId: null, salt },
      { file: A, aside: `${A}.damaged-/../../x`, accountId: null, salt },
      { file: A, aside: `${A}.damaged-1`, accountId: 7, salt },
    ])]) {
      core.meta.set('mailbox_replace_requests', bad);
      await launch();
      expect(set()).toEqual([]);
      expect(existsSync(at(A))).toBe(true);
    }
  });

  // Breaks: "Not now" for one mailbox takes back the agreement for the other, or the app
  // restarts for a replacement nobody agreed to.
  it('restarts after the last question when one was agreed to, and not for none', async () => {
    inside(A);
    inside(B);
    for (const [answers, wanted] of [[[1, 1], null], [[0, 1], A], [[1, 0], B]] as const) {
      Object.assign(h, { did: [], asked: [], answers: [...answers] });
      core.meta.delete('mailbox_replace_requests');
      vi.resetModules();
      recovery = await import('../../../../electron/services/mailbox-recovery');
      recovery.startMailboxRecovery({ restartApp: async () => { h.did.push(`restart after ${h.asked.length}`); return true; } });
      h.watcher!.failed(A, 'acct-a', openingFails(A));
      h.watcher!.failed(B, 'acct-b', openingFails(B));
      await settle();
      expect(h.asked).toHaveLength(2);
      expect(h.did).toEqual(wanted ? ['restart after 2'] : []);
      expect(requests()).toEqual(wanted ? [expect.objectContaining({ file: wanted })] : null);
    }
  });

  // The user goes on writing a message: the app stays, and the agreement holds.
  it('waits for the next start when the user stays, or the system does not restart the app', async () => {
    for (const [how, said] of [['called off', []], ['refused', ['error:Sarv Inbox could not restart']]] as const) {
      Object.assign(h, { restart: how, did: [], answer: 0 });
      inside(A);
      await launch();
      h.watcher!.failed(A, 'acct-a', openingFails(A));
      await settle();
      expect(h.did).toEqual(['restart', ...said]);
      expect(existsSync(at(A))).toBe(true);
      const before = set().length;
      await launch();
      expect(existsSync(at(A))).toBe(false);
      expect(set()).toHaveLength(before + 1);
      create(A);
    }
  });

  // Breaks: a second mailbox that fails while the user is asked about an open message is
  // never mentioned, and choosing its account says nothing either.
  it('asks about a mailbox that fails while the restart is being asked about', async () => {
    inside(A);
    inside(B);
    let stay = (): void => {};
    const restarts = vi.fn(() => new Promise<boolean>((resolve) => { stay = () => resolve(false); }));
    await launch();
    recovery.startMailboxRecovery({ restartApp: restarts });
    h.answers = [0, 1];
    h.watcher!.failed(A, 'acct-a', openingFails(A));
    await settle();
    expect(restarts).toHaveBeenCalledTimes(1);
    h.watcher!.failed(B, 'acct-b', openingFails(B));
    await settle();
    expect(h.asked).toHaveLength(1); // one question at a time
    stay();
    await settle();
    expect(h.asked.map((question) => question.message)).toEqual([expect.stringContaining('ada@example.test'), expect.stringContaining('bo@example.test')]);
    expect(restarts).toHaveBeenCalledTimes(1); // "Not now" for the second asks for no restart
  });

  it('changes nothing when the agreement cannot be noted', async () => {
    inside(A);
    core.fail.add('meta-write');
    h.answer = 0;
    h.watcher!.failed(A, 'acct-a', openingFails(A));
    await settle();
    expect(h.did).toEqual(['error:Nothing was changed']);
    expect(set()).toEqual([]);
  });
});

describe('noting that a mailbox opened', () => {
  it('writes only what changed, and a failure to write is not the user\'s problem', () => {
    h.watcher!.opened(A);
    const salt = readFileSync(at(A)).subarray(0, 16).toString('hex');
    expect(core.meta.get(`mailbox_opened:${A}`)).toBe(salt);
    expect(core.meta.has(`mailbox_opened:${CONTACTS}`)).toBe(true);
    core.fail.add('meta-write');
    h.watcher!.opened(A); // nothing new, so nothing is written
    expect(h.log).toEqual([]);
    expect(() => h.watcher!.opened(B)).not.toThrow();
    expect(h.log.join()).toContain('could not note');
    h.watcher!.opened('sarvinbox-none.db');
    expect(core.meta.has('mailbox_opened:sarvinbox-none.db')).toBe(false);
  });
});
