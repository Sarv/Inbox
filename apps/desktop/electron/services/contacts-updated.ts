import { getMainWindow } from '../shared';

/** Tell the window that contacts changed without the user doing it. */
export function notifyContactsUpdated(): void {
  try {
    const window = getMainWindow();
    if (window && !window.isDestroyed()) window.webContents.send('contacts:updated');
  } catch { /* the window may have closed after the database update */ }
}
