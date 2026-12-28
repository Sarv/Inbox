import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

/**
 * An account added today, from its password to its sending settings, and the saved
 * data damaged before the app was started again. The real handlers, registry,
 * credential vault, core database, backup and restore, on real files.
 *
 * What breaks if this file fails (LT-045): the dialog promises "your accounts, saved
 * sign-ins and settings", and the account comes back without its password, or unable
 * to send.
 */

const h = vi.hoisted(() => ({ dir: '', handlers: new Map<string, (...args: unknown[]) => Promise<unknown>>() }));
vi.mock('electron', () => ({
  app: { getPath: () => h.dir, getName: () => 'Sarv Inbox Test', isPackaged: false, on: () => {}, quit: () => {} },
  dialog: {},
  ipcMain: { handle: (name: string, handler: (...args: unknown[]) => Promise<unknown>) => h.handlers.set(name, handler), on: () => {} },
  safeStorage: {
    isEncryptionAvailable: () => true, getSelectedStorageBackend: () => 'gnome_libsecret',
    encryptString: (text: string) => Buffer.from(`v11${text}`), decryptString: (bytes: Buffer) => bytes.toString().slice(3),
  },
  systemPreferences: {},
}));
vi.mock('../../../../electron/services/db-key-store', async (importOriginal) => ({
  DbKeyFileError: (await importOriginal<typeof import('../../../../electron/services/db-key-store')>()).DbKeyFileError,
  getDbEncryptionKey: () => 'a'.repeat(64),
  isDbKeyMissing: () => false,
}));
vi.mock('@sarvinbox/core', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@sarvinbox/core')>()),
  createLogger: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {}, trace: () => {} }),
}));

import { heavyTestTimeout } from '../../../../../../packages/core/src/test-support/heavy-test-timeout';
import { registerAccountsHandlers } from '../../../../electron/ipc/accounts-handlers';
import { registerSecureCredentialsHandlers } from '../../../../electron/ipc/secure-credentials-handlers';
import { noteVerifiedAccount } from '../../../../electron/services/account-add-proof';
import { readRegistryAccounts } from '../../../../electron/services/accounts-registry';
import { backupCoreDb, closeCoreDb, getCoreDb } from '../../../../electron/services/core-db';
import { ensureCoreDbForStartup } from '../../../../electron/services/core-db-recovery';
import { getAccountSecrets } from '../../../../electron/services/secure-credential-store';

// Real files, and a key derived for each connection: slow on a busy machine.
vi.setConfig({ testTimeout: heavyTestTimeout(800) });

const ID = 'acct-ada-example-test--imap-example-test';
const ROW = {
  id: ID, email: 'ada@example.test', smtpConfig: null as object | null, smtpConfigured: false,
  imapConfig: { host: 'imap.example.test', port: 993, username: 'ada@example.test' },
};
const SENDS = { ...ROW, smtpConfig: { host: 'smtp.example.test', port: 465, username: 'ada@example.test' }, smtpConfigured: true };
/** What the window asks of main. */
const call = (channel: string, ...args: unknown[]) => expect(h.handlers.get(channel)!({}, ...args)).resolves.toMatchObject({ success: true });
/** The user goes on working for a while. */
const later = () => vi.advanceTimersByTime(60_000);

/** The file is damaged, and the next start offers the backup, which the user takes. */
async function restoreAfterDamage(): Promise<string> {
  closeCoreDb();
  const file = join(h.dir, 'sarvinbox-core.db');
  const bytes = readFileSync(file);
  bytes.fill(0x5a, 4096);
  writeFileSync(file, bytes);
  let said = '';
  await ensureCoreDbForStartup({ showDialog: async ({ detail }) => { said = detail ?? ''; return { response: 0 }; } });
  return said;
}

beforeEach(async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  h.dir = mkdtempSync(join(tmpdir(), 'core-db-new-account-'));
  registerAccountsHandlers();
  registerSecureCredentialsHandlers();
  // The first start of a new installation: a backup without accounts.
  getCoreDb();
  backupCoreDb();
  // The account signs in, its password is saved, its row is written.
  noteVerifiedAccount(ROW.imapConfig.username, ROW.imapConfig.host);
  await call('secureCreds:set', ID, { imap: { password: 'mailbox password', host: 'imap.example.test' } });
  await call('accounts:save', [ROW]);
  later();
});
afterEach(() => {
  closeCoreDb();
  vi.useRealTimers();
  rmSync(h.dir, { recursive: true, force: true });
});

it('comes back with its password when sending was not set up yet', async () => {
  expect(await restoreAfterDamage()).toContain('and has 1 account.');
  expect(readRegistryAccounts()).toMatchObject([{ id: ID, smtpConfigured: false }]);
  expect(await getAccountSecrets(ID)).toMatchObject({ imap: { password: 'mailbox password' } });
});

it('comes back able to send once sending was set up', async () => {
  await call('secureCreds:set', ID, { smtp: { password: 'sending password', host: 'smtp.example.test' } });
  await call('accounts:save', [SENDS]);
  later();
  await restoreAfterDamage();
  expect(readRegistryAccounts()).toMatchObject([{ id: ID, smtpConfigured: true, smtpConfig: { host: 'smtp.example.test' } }]);
  expect(await getAccountSecrets(ID)).toMatchObject({ imap: { password: 'mailbox password' }, smtp: { password: 'sending password' } });
});

// The keychain was locked when sending was set up; the password is saved on a later try.
it('comes back with a sending password that could only be saved later', async () => {
  await call('accounts:save', [SENDS]);
  later();
  await call('secureCreds:set', ID, { smtp: { password: 'sending password', host: 'smtp.example.test' } });
  later();
  await restoreAfterDamage();
  expect(await getAccountSecrets(ID)).toMatchObject({ smtp: { password: 'sending password' } });
});
