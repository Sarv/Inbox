import { ipcMain } from 'electron';

import { eraseLocalData, getLocalDataProfiles } from '../services/local-data-reset';
import { getMainWindow } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

/**
 * What a failed erase says when it failed for no reason the reset service
 * worded (its refusals are UserFacingErrors and keep their words). Honest
 * about the unknown: the failure may have come after part of the data went.
 */
export const LOCAL_DATA_ERASE_FAILED_MESSAGE = 'Local data could not be erased. Close any other Sarv Inbox windows, then try again; part of the data may already have been erased.';

/** Also covered by the global app-URL guard; require the exact main frame here. */
export function registerLocalDataHandlers(): void {
  const trustedWindow = (event: Electron.IpcMainInvokeEvent) => {
    const window = getMainWindow();
    return window && !window.isDestroyed() && event.sender === window.webContents
      && event.senderFrame === window.webContents.mainFrame ? window : null;
  };
  ipcMain.handle('localData:getProfiles', (event) => {
    if (!trustedWindow(event)) return { success: false, error: 'Local data settings must be opened in the main Inbox window.' };
    try { return { success: true, data: getLocalDataProfiles() }; }
    catch (error) { return ipcFailure('localData:getProfiles', error, 'Local profiles could not be checked.'); }
  });
  ipcMain.handle('localData:erase', async (event, request: unknown) => {
    const window = trustedWindow(event);
    if (!window) return { success: false, error: 'Local data settings must be opened in the main Inbox window.' };
    try { return { success: true, data: await eraseLocalData(request, window) }; }
    catch (error) { return ipcFailure('localData:erase', error, LOCAL_DATA_ERASE_FAILED_MESSAGE); }
  });
}
