import { UserFacingError } from '@sarvinbox/core';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

import { getDefaultAppService } from '../services/default-app-service';
import { getExternalOpenService } from '../services/external-open-service';
import { getMainWindow } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

/** What a default-app request says when it failed for no reason the services worded. */
export const DEFAULT_APP_REQUEST_FAILED_MESSAGE = 'The application request could not be completed.';

function authorize(event: IpcMainInvokeEvent): void {
  const window = getMainWindow();
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new UserFacingError('Default application requests must come from the main Sarv Inbox window.');
  }
}

/**
 * Every channel answers `{ success, data }`, or a failure (CASA 6.2.1): the
 * services' own sentences (UserFacingErrors: "Choose email or calendar…",
 * "macOS did not accept…") as written, anything else — a store or native
 * error, whose text can name a file or a command — as the fixed fallback.
 */
export function registerDefaultAppHandlers(): void {
  const register = (channel: string, run: (value: unknown) => unknown) => {
    ipcMain.handle(channel, async (event, value: unknown) => {
      try { authorize(event); return { success: true, data: await run(value) }; }
      catch (error) { return ipcFailure(channel, error, DEFAULT_APP_REQUEST_FAILED_MESSAGE); }
    });
  };
  register('defaultApps:getStatus', () => getDefaultAppService().getStatus());
  register('defaultApps:requestDefault', target => getDefaultAppService().requestDefault(target));
  register('defaultApps:openSettings', target => getDefaultAppService().openSettings(target));
  register('defaultApps:setPromptSuppressed', value => getDefaultAppService().setPromptSuppressed(value));
  register('defaultApps:getPendingOpen', () => getExternalOpenService().getPendingOpen());
  register('defaultApps:acknowledgeOpen', value => getExternalOpenService().acknowledgeOpen(value));
}
