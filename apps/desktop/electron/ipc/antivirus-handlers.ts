/**
 * Antivirus IPC handlers: scanner setup, the unscanned-attachment warning,
 * and the optional Sarv scanner sign-in.
 *
 * A failure answers with a fixed sentence (`ipcFailure`), never the caught
 * error's message (CASA 6.2.1). The setup services word what the user must
 * know (an unusable scanner address, a refused credential, a missing OS key
 * store, a cancelled sign-in) as `UserFacingError`s, which are shown as they
 * are; anything else reads the channel's own sentence below.
 */
import { UserFacingError, type ExtensionPermission } from '@sarvinbox/core';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

import { requireTargetAccountId } from '../services/account-target';
import { readRegistryAccounts } from '../services/accounts-registry';
import { cancelSarvScannerOAuth, completeSarvScannerOAuth, connectSarvScannerOAuth, getOnboardingScannerSetup } from '../services/antivirus-onboarding';
import { getAntivirusScanService, peekAntivirusScanService } from '../services/antivirus-scan-service';
import { enabledScannerSummaries, isScannerExtensionAvailable } from '../services/attachment-download-protection';
import { getPendingUnscannedAttachmentWarning, respondUnscannedAttachmentWarning } from '../services/attachment-unscanned-warning';
import { unscannedWarningPreferences } from '../services/attachment-warning-preferences';
import { getExtensionManager, getMainWindow } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

function authorizeWindow(event: IpcMainInvokeEvent): void {
  const window = getMainWindow();
  // Only the trusted app frame may configure uploads. Sandboxed extension
  // frames get the restricted panel bridge, never this credential-bearing API.
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new UserFacingError('Scanner setup must be opened from Sarv Inbox.');
  }
}

function authorize(event: IpcMainInvokeEvent, extensionId: string, permission: ExtensionPermission = 'security:scan-attachments'): void {
  authorizeWindow(event);
  const manager = getExtensionManager();
  const installed = typeof extensionId === 'string' ? manager?.getRegistry().get(extensionId) : undefined;
  if (!installed || !isScannerExtensionAvailable(manager, extensionId) || !installed.grantedPermissions.includes(permission)) {
    throw new UserFacingError('This extension is turned off or lacks the scanner permission.');
  }
}

export function registerAntivirusHandlers(): void {
  const register = (channel: string, fallback: string, run: (event: IpcMainInvokeEvent, id: string, ...args: any[]) => Promise<unknown>) => {
    ipcMain.handle(channel, async (event, id, ...args) => {
      try { authorize(event, id); return { success: true, data: await run(event, id, ...args) }; }
      catch (error) { return ipcFailure(channel, error, fallback); }
    });
  };
  register('antivirus:getSetup', 'Could not load the scanner setup.', (_event, id) => getAntivirusScanService().getTrustedSetup(id));
  register('antivirus:probe', 'Could not check the scanner.', (_event, id, endpoint, credential) => {
    if (typeof endpoint !== 'string' || endpoint.length > 2048 || (credential !== undefined && (typeof credential !== 'string' || credential.length > 8192))) {
      throw new UserFacingError('Provide a valid scanner address and credential.');
    }
    return getAntivirusScanService().probe(id, endpoint, credential);
  });
  register('antivirus:configure', 'Could not turn on scanning.', async (event, id, input) => {
    if (!input || typeof input !== 'object' || typeof input.challenge !== 'string' || typeof input.allowBody !== 'boolean') {
      throw new UserFacingError('Review scanner setup before enabling uploads.');
    }
    if (input.allowBody) authorize(event, id, 'security:scan-body');
    return getAntivirusScanService().configure(id, input);
  });
  register('antivirus:disable', 'Could not turn off scanning.', async (_event, id) => {
    await getAntivirusScanService().onExtensionDisabled(id);
    return getAntivirusScanService().getTrustedSetup(id);
  });
  // Read-only: the saved setup is checked against its scanner and left as it is.
  register('antivirus:testConnection', 'Could not test the scanner connection.', (_event, id) => getAntivirusScanService().testConnection(id));

  const registerWarning = (channel: string, fallback: string, run: (...args: unknown[]) => Promise<unknown> | unknown) => {
    ipcMain.handle(channel, async (event, ...args) => {
      try { authorizeWindow(event); return { success: true, data: await run(...args) }; }
      catch (error) { return ipcFailure(channel, error, fallback); }
    });
  };
  // Which scanners Security → Attachment scanning shows. Asked before any
  // scanner is set up (or when its code failed to load), so it needs only the
  // trusted frame, not a working, permitted extension.
  registerWarning('antivirus:listScanners', 'Could not load your scanners.', () =>
    enabledScannerSummaries(getExtensionManager(), id => peekAntivirusScanService()?.lastScanFailure(id) ?? null));
  registerWarning('antivirus:getPendingUnscannedWarning', 'Could not load the antivirus warning.', getPendingUnscannedAttachmentWarning);
  registerWarning('antivirus:respondUnscannedWarning', 'The antivirus warning could not be updated.', respondUnscannedAttachmentWarning);
  registerWarning('antivirus:getUnscannedWarningPreferences', 'Could not load your antivirus warning settings.', () => ({
    suppressedAccountIds: readRegistryAccounts().filter(account => unscannedWarningPreferences.read(account.id)).map(account => account.id),
  }));
  registerWarning('antivirus:resetUnscannedWarningPreference', 'Could not restore antivirus warnings. Try again.', (accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId) throw new UserFacingError('The attachment account is unavailable.');
    const targetAccountId = requireTargetAccountId(accountId);
    unscannedWarningPreferences.reset(targetAccountId);
  });

  // Optional first-run installation and credentials belong only to the trusted app frame.
  registerWarning('antivirus:getOnboardingSetup', 'Could not load the scanner setup.', getOnboardingScannerSetup);
  registerWarning('antivirus:connectSarvOAuth', 'Scanner sign-in failed. Retry or skip for now.', (accountId: unknown) => {
    if (typeof accountId !== 'string' || !accountId || accountId.length > 128) throw new UserFacingError('Connect a mailbox before setting up antivirus.');
    requireTargetAccountId(accountId);
    return connectSarvScannerOAuth(accountId);
  });
  registerWarning('antivirus:completeSarvOAuth', 'Antivirus could not be turned on. Retry or skip for now.', (input: unknown) => {
    if (!input || typeof input !== 'object') throw new UserFacingError('Review scanner privacy terms before enabling antivirus.');
    const request = input as { challenge?: unknown; accountId?: unknown; attachmentConsent?: unknown };
    if (typeof request.challenge !== 'string' || !request.challenge || request.challenge.length > 128 ||
      typeof request.accountId !== 'string' || !request.accountId || request.accountId.length > 128 || request.attachmentConsent !== true) {
      throw new UserFacingError('Review scanner privacy terms and select a mailbox before enabling antivirus.');
    }
    requireTargetAccountId(request.accountId);
    return completeSarvScannerOAuth({ challenge: request.challenge, accountId: request.accountId, attachmentConsent: true });
  });
  registerWarning('antivirus:cancelSarvOAuth', 'Could not cancel the scanner sign-in.', cancelSarvScannerOAuth);
}
