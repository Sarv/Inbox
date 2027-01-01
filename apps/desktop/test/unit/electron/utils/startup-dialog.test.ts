import { existsSync, mkdtempSync, readFileSync, rmSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';

import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The line that says why Sarv Inbox did not start, in app.log while the dialog
 * that says it is still open. A dialog without a window holds the main process
 * until it is answered, so a line that only waits for the log's own stream is
 * lost when the app is ended from outside then: Force Quit, a shutdown, a kill.
 *
 * The real file logger and its real stream, in a temporary userData folder. The
 * dialogs read the file the moment they open, as a blocked process leaves it.
 */
const h = vi.hoisted(() => ({
  userData: '',
  /** What app.log held when each dialog opened. */
  seen: [] as string[],
  box: vi.fn(),
  errorBox: vi.fn(),
}));
vi.mock('electron', () => ({
  app: { getPath: () => h.userData, getName: () => 'Sarv Inbox Test', isPackaged: false, on: vi.fn(), quit: vi.fn(), relaunch: vi.fn(), whenReady: async () => undefined },
  dialog: { showMessageBox: h.box, showErrorBox: h.errorBox },
  safeStorage: {},
}));

const appLog = () => (existsSync(join(h.userData, 'app.log')) ? readFileSync(join(h.userData, 'app.log'), 'utf8') : '');
const CONSOLE_METHODS = ['log', 'info', 'warn', 'error', 'debug'] as const;
const originals = Object.fromEntries(CONSOLE_METHODS.map((method) => [method, console[method]]));

beforeAll(async () => {
  h.userData = mkdtempSync(join(tmpdir(), 'sarvinbox-startup-dialog-'));
  const logger = await import('../../../../electron/utils/file-logger');
  logger.muteTerminalOutput();
  logger.initFileLogger();
});

beforeEach(() => {
  h.seen.length = 0;
  h.box.mockReset().mockImplementation(async () => { h.seen.push(appLog()); return { response: 1 }; });
  h.errorBox.mockReset().mockImplementation(() => { h.seen.push(appLog()); });
});

afterAll(() => {
  // The logger patches the global console in place and never restores it.
  Object.assign(console, originals);
  rmSync(h.userData, { recursive: true, force: true });
});

describe('the log of a start that stops at a dialog', () => {
  // Breaks: a bug report about "needs secure storage" comes with an app.log that ends before the reason.
  it('has the reason when the key store cannot be used', async () => {
    const { ensureSecureStorageForStartup } = await import('../../../../electron/services/secure-storage-startup');
    console.info('a line just before');
    expect(await ensureSecureStorageForStartup({ platform: 'linux', checkStorage: () => false })).toBe(false);
    expect(h.box).toHaveBeenCalledOnce();
    expect(h.seen[0]).toContain('[Security] Startup stopped: unavailable.');
  });

  // Breaks: app.log says "authorization: [REDACTED]" where macOS said why the keychain
  // stays shut: what stands after "authorization:" is taken for a credential.
  it('has what macOS answered about the keychain, readable', async () => {
    const { ensureSecureStorageForStartup } = await import('../../../../electron/services/secure-storage-startup');
    expect(await ensureSecureStorageForStartup({
      platform: 'darwin', foregroundMac: async () => undefined,
      checkMac: async () => ({ state: 'locked', status: 0, flags: 0 }),
      authorizeMac: async () => ({ outcome: 'unavailable', status: -25320 }),
    })).toBe(false);
    expect(h.box).toHaveBeenCalledOnce();
    expect(h.seen[0]).toContain('[Security] Native Keychain access: unavailable; OSStatus -25320.');
  });

  // Breaks: the same, where the first dialog cannot be shown and the plain error box takes its place.
  it('has both lines when only the error box can be shown', async () => {
    const { ensureSecureStorageForStartup } = await import('../../../../electron/services/secure-storage-startup');
    h.box.mockRejectedValue(new Error('no display'));
    console.info('a line just before');
    expect(await ensureSecureStorageForStartup({ platform: 'win32', checkStorage: () => false })).toBe(false);
    expect(h.errorBox).toHaveBeenCalledOnce();
    expect(h.seen[0]).toContain('[Security] The startup recovery dialog could not be shown.');
  });

  // Breaks: "could not open its saved data" leaves no trace of which of its causes it was.
  it('has the reason when the saved data cannot be opened', async () => {
    const { ensureCoreDbForStartup } = await import('../../../../electron/services/core-db-recovery');
    console.info('a line just before');
    expect(await ensureCoreDbForStartup({ inspect: () => ({ state: 'unavailable' }) })).toBe(false);
    expect(h.box).toHaveBeenCalledOnce();
    expect(h.seen[0]).toContain('[CoreDB] startup stopped: unavailable');
  });

  // Breaks: an app whose database module does not load says so on screen only.
  it('has the reason when the database module does not load', async () => {
    const { ABI_FAILURE_TITLE, ensureNativeSqliteLoadable } = await import('../../../../electron/services/native-abi-guard');
    console.info('a line just before');
    expect(ensureNativeSqliteLoadable({ probe: () => ({ ok: false, cause: new Error('no such module') }), releaseBundle: true })).toBe(false);
    expect(h.errorBox).toHaveBeenCalledOnce();
    expect(h.seen[0]).toContain(ABI_FAILURE_TITLE);
  });
});
