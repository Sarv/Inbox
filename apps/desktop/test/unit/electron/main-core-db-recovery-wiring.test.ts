import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * Where main.ts looks at the core database, as a source guard, because main.ts
 * cannot be imported by a test (it starts the app). The check itself is tested in
 * core-db-recovery.test.ts.
 */
const code = readFileSync(new URL('../../../electron/main.ts', import.meta.url), 'utf8')
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
  .join('\n');

describe('main.ts core database check', () => {
  // Breaks: a damaged account list opens as an app without accounts, because a
  // database was opened (or made) before anybody looked, or the answer was ignored.
  it('stops the start before any database is opened', () => {
    const keyStore = code.indexOf('if (!await ensureSecureStorageForStartup({ restart: relaunchForSecureStorage })) return;');
    const check = code.indexOf('if (!await ensureCoreDbForStartup({ restart: relaunchForSecureStorage })) return;');
    const firstDatabase = code.indexOf('await initializeStorage();');
    expect(keyStore).toBeGreaterThan(-1);
    expect(check).toBeGreaterThan(keyStore);
    expect(firstDatabase).toBeGreaterThan(check);
    expect(code.match(/ensureCoreDbForStartup\(/g)).toHaveLength(1);
  });

  // Breaks: a damaged mailbox is moved while it is open (Windows refuses it, elsewhere
  // the app goes on writing into the moved file), or the first one to fail is not seen.
  it('moves agreed mailboxes aside, and watches, before the first mailbox opens', () => {
    const check = code.indexOf('ensureCoreDbForStartup(');
    const watch = code.indexOf('startMailboxRecovery({ restartApp: () => restartInOrder(relaunchForSecureStorage) });');
    const replace = code.indexOf('replaceDamagedMailboxes();');
    expect(watch).toBeGreaterThan(check);
    expect(replace).toBeGreaterThan(watch);
    expect(code.indexOf('await initializeStorage();')).toBeGreaterThan(replace);
    expect(code.match(/replaceDamagedMailboxes\(\)/g)).toHaveLength(1);
  });

  // Breaks: one mailbox that is damaged or may not be opened stops the app for every
  // account, or a busy one is taken for damaged and the app starts without it.
  it('starts without a legacy mailbox only when that one cannot be read', () => {
    const open = code.slice(code.indexOf('async function initializeStorage'), code.indexOf('setStorage(storage);'));
    expect(open).toContain('await openMailbox(storage, PRIMARY_DB_FILE, loadPrimaryAccountId());');
    expect(open).toContain('if (!isDatabaseDamage(error) && !isFileRefused(error)) throw error;');
  });

  // Breaks: what was found out before the window came up is never said.
  it('asks once a window is there', () => {
    const window = code.slice(code.indexOf('function createWindow()'), code.indexOf('async function initializeStorage'));
    expect(window).toContain('askAboutMailboxes();');
  });

  // Breaks: the "Updating your mailbox" notice stays for good, or hides why the app did not start.
  it('takes the upgrade notice away with the main window, and out of the way of a failure', () => {
    expect(code).toMatch(/mainWindow\.once\('ready-to-show', \(\) => \{\s*mainWindow\.show\(\);\s*closeUpgradeWindow\(\);/);
    const failed = code.slice(code.indexOf('Failed to initialize app:'));
    expect(failed.indexOf('hideUpgradeWindow();')).toBeGreaterThan(0);
    expect(failed.indexOf('hideUpgradeWindow();')).toBeLessThan(failed.indexOf('await reportStartupInitializationFailure('));
  });

  // Breaks: the icon clicked again during a long upgrade opens a second main window,
  // before the first exists and before anything answers it.
  it('answers a second launch with a window only once startup made its own', () => {
    expect(code).toContain('isReady: externalOpenReady });');
    expect(code).toMatch(/createWindow\(\);\s*externalOpenReady = true;/);
  });

  // Breaks: the window forgets its place, a crashed one cannot be replaced (its name is
  // taken), or on Windows and Linux the app quits while one replaces the other.
  it('keeps the place of the window, and makes room for a new one', () => {
    const create = code.slice(code.indexOf('function createWindow(): void {'));
    expect(create).toMatch(/^function createWindow\(\): void \{\s*removeOldMainWindow\(getMainWindow\(\)\);\s*const mainWindow = new BrowserWindow\(\{\s*\.\.\.MAIN_WINDOW_PLACE,/);
    expect(code).toMatch(/app\.on\('window-all-closed', \(\) => \{\s*if \(isReplacingMainWindow\(\)\) return;/);
  });

  // Breaks: the menu items are built and not in the menu, or a click on macOS with no
  // window open is kept for a window that nobody opens.
  it('puts New Message and Settings in the menu, and opens a window for them', () => {
    const menu = code.slice(code.indexOf('const runAppCommand'), code.indexOf("process.env['ELECTRON_DISABLE_SECURITY_WARNINGS']"));
    expect(menu).toMatch(/keepAppCommand\(command\);\s*showExternalOpenWindow\(\);\s*getMainWindow\(\)\?\.webContents\.send\(APP_COMMAND_CHANNEL\);/);
    expect(menu.match(/^ {6}fileMenu,$/gm)).toHaveLength(2);
    expect(menu).toContain('settingsItem(runAppCommand),');
    expect(menu).not.toContain("role: 'fileMenu'");
  });
});
