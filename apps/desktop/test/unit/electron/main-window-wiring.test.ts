import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * How main.ts wires the main window's security boundary — a source guard,
 * because main.ts cannot be imported by a test (it starts the app). The
 * modules it wires are tested on their own (main-window-preferences,
 * navigation-guards, navigation-policy); this pins that main.ts really uses
 * them, with the one app URL (CASA M-6).
 */

const source = readFileSync(new URL('../../../electron/main.ts', import.meta.url), 'utf8');

/** The file with `//` and `/* *\/` comments removed, so prose can't match. */
const code = source
  .replace(/\/\*[\s\S]*?\*\//g, '')
  .split('\n')
  .map((line) => line.replace(/(^|[^:])\/\/.*$/, '$1'))
  .join('\n');

describe('main.ts main-window wiring', () => {
  // Breaks: the app URL drifts between the window, its guards and the two
  // protocol handlers — or production falls back to "any file:" again.
  it('builds the app URL once, from the bundled entry, and loads exactly that file', () => {
    expect(code).toContain("const APP_ENTRY_FILE = join(__dirname, '../dist/index.html');");
    expect(code).toContain('const APP_URL = VITE_DEV_SERVER_URL ?? pathToFileURL(APP_ENTRY_FILE).href;');
    expect(code).toContain('mainWindow.loadFile(APP_ENTRY_FILE);');
    expect(code).toContain('registerAttachmentProtocol(APP_URL);');
    expect(code).toContain('registerPanelProtocol(APP_URL, resolvePanelExtensionDir);');
  });

  // Breaks (CASA L-3): a shipped app takes VITE_DEV_SERVER_URL — from a shell
  // or a planted .env in the launch directory — loads that server with the full
  // preload bridge, and counts it as the app; or it reads a planted .env at all.
  it('takes the dev server URL and .env only in a dev bundle', () => {
    expect(code).toContain("const VITE_DEV_SERVER_URL = devServerUrlFor({ envUrl: process.env['VITE_DEV_SERVER_URL'], releaseBundle: isReleaseBundle(), isDev });");
    expect(code.match(/VITE_DEV_SERVER_URL'\]/g)).toHaveLength(1);
    expect(code).toContain('if (!isReleaseBundle()) loadDotEnv(defaultDotEnvPaths());');
    expect(code.match(/loadDotEnv\(/g)).toHaveLength(1);
  });

  // Breaks (CASA L-1): a listener registered before the guard — Sentry's,
  // log:forward, or any handler — answers senders other than the app window;
  // or the guard never learns the app URL and refuses the app itself.
  it('guards ipcMain before anything registers, against the main window and the app URL', () => {
    const guard = code.indexOf('installIpcSenderGuard(ipcMain, {');
    expect(guard).toBeGreaterThan(-1);
    expect(code.match(/installIpcSenderGuard\(/g)).toHaveLength(1);
    expect(code.indexOf('initSentryMain();')).toBeGreaterThan(guard);
    expect(code.indexOf("ipcMain.on('log:forward'")).toBeGreaterThan(guard);
    expect(code.indexOf('registerAllHandlers();')).toBeGreaterThan(guard);
    expect(code.slice(0, guard)).not.toMatch(/ipcMain\.(handle|on|once|addListener)\(/);
    expect(code).toContain('mainWindow: getMainWindow,');
    expect(code).toContain('appUrl: () => ipcAppUrl,');
    const appUrl = code.indexOf('const APP_URL = ');
    expect(code.indexOf('ipcAppUrl = APP_URL;')).toBeGreaterThan(appUrl);
  });

  // Breaks: a panel that does not load stays an empty box, because main keeps to itself that it failed.
  it('tells the window which panel did not load', () => {
    expect(code).toMatch(/watchPanelLoads\(mainWindow\.webContents, \(extensionId\) => \{\s*if \(!mainWindow\.isDestroyed\(\)\) mainWindow\.webContents\.send\('extensions:panelFailed', \{ extensionId \}\);\s*\}\);/);
  });

  // Breaks: the scanner extension's missing files are put back only after it was loaded without them, or never.
  it('mends the scanner extension before the extensions are loaded', () => {
    const mend = code.indexOf("await mendScannerExtension(join(extensionsBaseDir, 'extensions'));");
    expect(mend).toBeGreaterThan(-1);
    expect(code.indexOf('await extensionManager.initialize({')).toBeGreaterThan(mend);
  });

  // Breaks (CASA L-2): the session keeps Electron's grant-everything default
  // (microphone, clipboard read, notifications for any frame), or the policy
  // is installed only after the window has loaded.
  it('installs the permission policy on the session with the app URL, before the window', () => {
    const policy = code.indexOf('installPermissionPolicy(session.defaultSession, APP_URL, {');
    expect(policy).toBeGreaterThan(-1);
    expect(code.match(/installPermissionPolicy\(/g)).toHaveLength(1);
    const startupWindow = code.indexOf('createWindow();', code.indexOf('registerAllHandlers();'));
    expect(startupWindow).toBeGreaterThan(policy);
    expect(code).not.toMatch(/setPermission(Request|Check)Handler\(/);
  });

  // Breaks: the window is built with hand-written preferences that drop the
  // sandbox / isolation / no-drag-drop-navigation settings.
  it('takes its webPreferences from mainWindowWebPreferences', () => {
    expect(code).toContain('webPreferences: mainWindowWebPreferences({');
    expect(code.match(/webPreferences:/g)).toHaveLength(1);
  });

  // Breaks: the navigation guards are not installed, or not with the app URL,
  // and a local HTML page can replace the app or the email frame.
  it('installs the navigation guards on the window with the app URL', () => {
    expect(code).toContain('installNavigationGuards(mainWindow.webContents, APP_URL, leaveWindow);');
    expect(code).not.toContain("'will-navigate'");
    expect(code).not.toContain("'will-frame-navigate'");
  });

  // Breaks (CASA 5.1.2): a web address leaves the window — a window-open
  // request or a navigation the policy sends to the browser — without the
  // external-link gate, so a link from a message opens with no warning; or an
  // inline window-open handler with its own scheme check comes back.
  it('sends every address leaving the window through the external-link gate', () => {
    expect(code).toContain('openExternal: (url: string) => openExternalUrl(url, mainWindow),');
    expect(code).toContain('installWindowOpenGuard(mainWindow.webContents, leaveWindow);');
    expect(code).not.toContain('setWindowOpenHandler(');
    expect(code).not.toContain('shell.openExternal(');
    expect(code).not.toMatch(/\bshell\b/);
  });

  // Breaks: extension code runs in-process with full Node in main, the fallback the
  // CLI and tests use, because nothing told the host about the sandbox; or `network:fetch`
  // has no way out and an extension holding it is told the network is unavailable.
  it('runs extensions in the confined sandbox, with the gated network', () => {
    expect(code).toContain('createChannel: createSandboxChannel,');
    expect(code).toContain('networkBackend: createExtensionNetworkBackend(),');
    expect(code).not.toContain('utilityProcess');
  });

  // Breaks: a crash loop has no way out, because extensions start before the window. Or it
  // fires in a dev run, which restarts by signal all day, and turns extensions off.
  it('guards extension startup against a crash loop, in release builds only', () => {
    expect(code).toContain('const crashGuard = isReleaseBundle()');
    expect(code).toContain('watchForCleanExit(crashGuard, { app, autoUpdater, powerMonitor, process });');
    expect(code).toContain('decideHold: (idsWithCode) => crashGuard?.decide(idsWithCode) ?? false,');
    // Cleared before anything can start: the watcher has to be in place first.
    expect(code.indexOf('watchForCleanExit(crashGuard')).toBeLessThan(code.indexOf('extensionManager.initialize('));
    expect(code).toContain('heldBackNotice(names)');
  });

  // Breaks: what the user is writing is lost when the window closes, the app
  // quits, Windows logs off or an update restarts it (shutdown-order.test.ts has
  // the order itself); or a second way to end the app goes round all of it.
  it('ends through the shutdown order, whatever ends it', () => {
    expect(code).toMatch(/setMainWindow\(mainWindow\);\s*keepMessagesWhenClosing\(mainWindow\);\s*watchWindowForCleanExit\(mainWindow\);/);
    expect(code).toContain('watchForUpdateRestart(autoUpdater);');
    expect(code).toContain('registerShutdownHandlers();');
    expect(code.match(/app\.on\('before-quit'/g)).toHaveLength(1);
    expect(code).toMatch(/app\.on\('before-quit', \(event\) => \{\s*if \(teardownDone\) return;\s*event\.preventDefault\(\);\s*void quitInOrder\(\{/);
    expect(code).toContain('erased: isLocalDataResetRestarting(),');
    expect(code).toContain('disconnect: closeEverything,');
    expect(code.match(/process\.exit\(/g)).toHaveLength(1);
    // Electron's own updater object: electron-updater's never emits before-quit-for-update.
    expect(code).toMatch(/import \{[^}]*\bautoUpdater\b[^}]*\} from 'electron';/);
  });

  // Breaks: a signal is heard at module load, which Electron replaces (see endOnSignals),
  // or a development restart is taken for the user's own quit and ends the dev server.
  it('ends on a signal through the one place that listens in time', () => {
    expect(code).toContain('endOnSignals(() => { quitInitiatedBySignal = true; });');
    expect(code).not.toMatch(/process\.on(ce)?\(\s*(sig|'SIG)/);
  });

  // Breaks (W1): the Outbox is never told that the window is closed, and what
  // becomes of a message sent just before is told to a window that is gone.
  it('tells the Outbox that the window was closed', () => {
    expect(code).toMatch(/mainWindow\.on\('closed', \(\) => \{[^}]*noteOutboxWindowGone\(\);/);
  });

  // Breaks: Electron REPLACES the scheme lists on each call, so a second call would strip
  // the attachment and panel schemes; and an unregistered sandbox scheme has no origin,
  // so its Worker cannot start.
  it('registers the sandbox scheme in the one call, before the app is ready', () => {
    expect(code.match(/protocol\.registerSchemesAsPrivileged\(/g)).toHaveLength(1);
    const call = code.slice(code.indexOf('protocol.registerSchemesAsPrivileged('));
    expect(call.slice(0, call.indexOf(');'))).toContain('SANDBOX_SCHEME_PRIVILEGES');
    expect(code.indexOf('protocol.registerSchemesAsPrivileged(')).toBeLessThan(code.indexOf('app.whenReady()'));
  });
});
