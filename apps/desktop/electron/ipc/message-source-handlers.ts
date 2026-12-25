/**
 * The original message: `emails:getRawSource` ("Show original") and
 * `emails:saveMessage` ("Download message", as an .eml file). The work is in
 * message-source-file.ts; here are the window, the dialog and the answers.
 */
import { FAILURE_CODES, UserFacingError } from '@sarvinbox/core';
import { dialog, ipcMain, type SaveDialogOptions } from 'electron';

import { getAntivirusScanService } from '../services/antivirus-scan-service';
import { getAttachmentOperationProtection, writeProtectedAttachment } from '../services/attachment-download-protection';
import { deferBodyPrefetch } from '../services/body-prefetch-scheduler';
import { loadMessageSource, saveMessageSource } from '../services/message-source-file';
import { getMainWindow } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

export const MESSAGE_SOURCE_FAILED_MESSAGE = 'Could not load the original message.';
export const MESSAGE_SAVE_FAILED_MESSAGE = 'The message could not be saved. Try again.';
const PROTECTION_UNAVAILABLE_MESSAGE = 'Attachment protection is unavailable. Try again.';
const NOT_FROM_APP_MESSAGE = 'Messages must be downloaded from Sarv Inbox.';

async function chooseSavePath(filename: string): Promise<string | null> {
  const window = getMainWindow();
  const options: SaveDialogOptions = {
    defaultPath: filename,
    filters: [{ name: 'Email message', extensions: ['eml'] }, { name: 'All Files', extensions: ['*'] }],
  };
  const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
  return result.canceled || !result.filePath ? null : result.filePath;
}

export function registerMessageSourceHandlers(): void {
  // The app keeps only a message's readable body, so its source is read from
  // the server (or from the sync engine's memory, when it was just opened).
  ipcMain.handle('emails:getRawSource', async (_event, emailId: string, accountId?: string) => {
    try {
      deferBodyPrefetch();
      return { success: true, data: (await loadMessageSource(emailId, accountId)).source };
    } catch (error) {
      return ipcFailure('emails:getRawSource', error, MESSAGE_SOURCE_FAILED_MESSAGE);
    }
  });

  ipcMain.handle('emails:saveMessage', async (event, emailId: string, accountId?: string) => {
    try {
      const window = getMainWindow();
      if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
        throw new UserFacingError(NOT_FROM_APP_MESSAGE);
      }
      const operations = getAttachmentOperationProtection();
      if (!operations) throw new UserFacingError(PROTECTION_UNAVAILABLE_MESSAGE);
      deferBodyPrefetch();
      const saved = await saveMessageSource({
        operations,
        scanFile: (extensionId, messageId, account, filename, options) =>
          getAntivirusScanService().scanAttachmentForDownload(extensionId, messageId, account, filename, options),
        chooseSavePath,
        writeContent: writeProtectedAttachment,
      }, emailId, accountId);
      return saved
        ? { success: true, filePath: saved.filePath, ...(saved.notScanned ? { notScanned: true } : {}) }
        : { success: false, error: 'Save cancelled', code: FAILURE_CODES.CANCELLED };
    } catch (error) {
      return ipcFailure('emails:saveMessage', error, MESSAGE_SAVE_FAILED_MESSAGE);
    }
  });
}
