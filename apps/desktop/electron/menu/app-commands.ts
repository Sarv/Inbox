/**
 * "New Message" and "Settings…" in the application menu, with the keys every mail
 * program has for them (Cmd/Ctrl+N, Cmd/Ctrl+,).
 *
 * Main cannot do either itself: the window owns the composer and the settings. So a
 * click is kept here, the window is told that there is something to fetch, and it
 * fetches it when it can act on it. That way it is not lost on macOS, where the menu
 * is there without a window and one has to be opened and loaded first.
 *
 * Free of runtime Electron imports, like view-menu.ts, so that the suite can build
 * and click the templates.
 */

export type AppCommand = 'new-message' | 'settings';

/** Tells the window that a command waits. Carries nothing: the window fetches it. */
export const APP_COMMAND_CHANNEL = 'app:menuCommand';
/** Fetches the waiting command, once. */
export const TAKE_APP_COMMAND_CHANNEL = 'app:takeMenuCommand';

/** A window that took longer than this to be ready must not surprise the user with a composer. */
const WAITS_MS = 60_000;

let waiting: { command: AppCommand; since: number } | null = null;

/** The last click counts: two clicks while the window loads open one thing. */
export function keepAppCommand(command: AppCommand, now = Date.now()): void {
  waiting = { command, since: now };
}

export function takeAppCommand(now = Date.now()): AppCommand | null {
  const taken = waiting;
  waiting = null;
  return taken && now - taken.since <= WAITS_MS ? taken.command : null;
}

type Dispatch = (command: AppCommand) => void;

/** In the app menu on macOS, in File elsewhere, as each system expects. */
export const settingsItem = (dispatch: Dispatch): Electron.MenuItemConstructorOptions => ({
  // The ellipsis is the platform convention for "this opens something".
  label: 'Settings…',
  accelerator: 'CommandOrControl+,',
  click: () => dispatch('settings'),
});

/** The File menu: New Message, and what Electron's own `fileMenu` role has on this system. */
export const buildFileMenu = (
  dispatch: Dispatch,
  platform: NodeJS.Platform = process.platform,
): Electron.MenuItemConstructorOptions => ({
  label: 'File',
  submenu: [
    { label: 'New Message', accelerator: 'CommandOrControl+N', click: () => dispatch('new-message') },
    { type: 'separator' },
    ...(platform === 'darwin'
      ? [{ role: 'close' } as const]
      : [settingsItem(dispatch), { type: 'separator' } as const, { role: 'quit' } as const]),
  ],
});
