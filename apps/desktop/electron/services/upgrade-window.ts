/**
 * "Updating your mailbox": a small window for the time a new version changes a
 * mailbox database. That work holds the main thread, before the main window exists,
 * so without it a click on the icon shows nothing for seconds, or minutes on a very
 * large mailbox. People then click again, or end the program half way.
 *
 * It is a page without script, bridge or network: it cannot do anything, and it has
 * to be painted before the upgrade begins, because main paints nothing meanwhile.
 */
import { statSync } from 'node:fs';
import { join } from 'node:path';

import { createLogger, errorDiagnostic } from '@sarvinbox/core';
import { app, BrowserWindow } from 'electron';

import { markUpgrading } from './single-child';

const logger = createLogger('upgrade-window');

/** Below this an upgrade takes a moment, and a window would only flash up. */
const LARGE_MAILBOX_BYTES = 64 * 1024 * 1024;
/** How long the upgrade waits for the window. It goes on without it after that. */
const PAINT_LIMIT_MS = 2_000;
/** From "show" to the picture being on screen, which nothing reports. */
const ON_SCREEN_MS = 150;

const PAGE = `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Sarv Inbox</title>
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">
<style>
:root { color-scheme: light dark; }
body { margin: 0; height: 100vh; display: flex; flex-direction: column; justify-content: center; padding: 0 28px; box-sizing: border-box;
  font: 13px/1.5 system-ui, sans-serif; background: #fff; color: #1f2937; cursor: default; user-select: none; }
h1 { margin: 0 0 6px; font-size: 15px; font-weight: 600; }
p { margin: 0; color: #4b5563; }
@media (prefers-color-scheme: dark) { body { background: #1f2023; color: #f3f4f6; } p { color: #c3c7ce; } }
</style></head><body><main role="status"><h1>Updating your mailbox</h1>
<p>This version of Sarv Inbox stores mail in a new way. A large mailbox can take a few minutes. Please leave Sarv Inbox open; it continues by itself.</p></main></body></html>`;

let notice: BrowserWindow | null = null;
/** While the notice is being put on screen: every upgrade it is about waits for that. */
let painting: Promise<void> | null = null;
/**
 * Upgrades that began and are not over. Several mailboxes can be opened at once, and
 * the mark and the notice are about all of them: they go with the last, not the first.
 */
let running = 0;
/**
 * The main window has come up in this run. From then on a notice goes with its
 * upgrade. Not "there is a main window": on macOS the user may have closed it, and
 * the notice would stay, with no window to come and take its place.
 */
let mainWindowSeen = false;

const delay = (ms: number): Promise<void> => new Promise((resolve) => { setTimeout(resolve, ms); });

async function show(): Promise<void> {
  try {
    const window = new BrowserWindow({
      width: 440,
      height: 170,
      title: 'Sarv Inbox',
      show: false,
      center: true,
      resizable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      // Closing it would look like stopping the upgrade, which it cannot do.
      closable: false,
      autoHideMenuBar: true,
      webPreferences: { sandbox: true, contextIsolation: true, nodeIntegration: false, javascript: false, devTools: false },
    });
    notice = window;
    // `closable` does nothing on Linux, and there this can be the only window: the app
    // would quit with it. destroy(), which removes it, does not ask here.
    window.on('close', (event) => { event.preventDefault(); });
    window.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const painted = new Promise<void>((resolve) => { window.once('ready-to-show', () => resolve()); });
    window.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(PAGE)}`).catch((error: unknown) => {
      logger.warn('[Upgrade] the notice did not load:', errorDiagnostic(error));
    });
    await Promise.race([painted, delay(PAINT_LIMIT_MS)]);
    if (window.isDestroyed()) return;
    // Beside the main window it must not take the keyboard from what is being typed.
    if (mainWindowSeen) window.showInactive();
    else window.show();
    await delay(ON_SCREEN_MS);
  } catch (error) {
    // The upgrade matters, the notice about it does not.
    logger.warn('[Upgrade] the notice could not be shown:', errorDiagnostic(error));
  }
}

function removeNotice(): void {
  const window = notice;
  notice = null;
  // Not close(): the window refuses that (see show).
  if (window && !window.isDestroyed()) window.destroy();
}

/**
 * The main window is on screen: the notice about the upgrades of this start has done
 * its work. One that is about an upgrade still going on (the window asks for every
 * account while it loads) stays, in front of the window that just came up.
 */
export function closeUpgradeWindow(): void {
  mainWindowSeen = true;
  if (running === 0) removeNotice();
  else if (notice && !notice.isDestroyed() && notice.isVisible()) notice.moveTop();
}

/**
 * Out of the way of a message about a startup that failed. Hidden, not destroyed:
 * on Windows and Linux the app quits with its last window, before the message.
 */
export function hideUpgradeWindow(): void {
  if (notice && !notice.isDestroyed()) notice.hide();
}

/** What a storage calls around an upgrade of the mailbox `dbFile`. */
export function mailboxUpgradeHooks(dbFile: string): { beforeUpgrade: () => void | Promise<void>; afterUpgrade: () => void } {
  return {
    beforeUpgrade: () => {
      // First, and whether or not there is a window: a second launch reads this.
      running += 1;
      markUpgrading(true);
      logger.info('[Upgrade] a mailbox is being upgraded');
      const bytes = statSync(join(app.getPath('userData'), dbFile), { throwIfNoEntry: false })?.size ?? 0;
      if (bytes < LARGE_MAILBOX_BYTES) return undefined;
      if (!notice || notice.isDestroyed()) painting = show().finally(() => { painting = null; });
      return painting ?? undefined;
    },
    afterUpgrade: () => {
      running -= 1;
      // Written anew for the ones that go on: the time a second launch allows starts now.
      markUpgrading(running > 0);
      // At startup it stays until the main window comes up in its place.
      if (running === 0 && mainWindowSeen) removeNotice();
    },
  };
}
