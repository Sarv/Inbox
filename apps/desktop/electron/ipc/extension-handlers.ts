/**
 * Extension IPC Handlers
 *
 * Handles extension management and extension function calls.
 *
 * A failure answers with a fixed sentence per channel (`ipcFailure`), never
 * the caught error's message (CASA 6.2.1): an extension's loader, a registry
 * or a sandbox can quote a path, a server's reply or the extension's own text.
 *
 * Removed in 1.5.4 because nothing in the app called them (less IPC surface):
 * extension:isAvailable, extensions:capabilities, extensions:getRegistries,
 * extensions:getWorkflows.
 */

import type { ExtensionUIAction, PanelRequest, PanelResponse } from '@sarvinbox/core';
import { errorDiagnostic, FAILURE_CODES, lacksProgramFiles, parsePanelRequest, toPanelMessage } from '@sarvinbox/core';
import { ipcMain, dialog } from 'electron';

import { requireNamedOrActiveStorage } from '../services/account-target';
import { getAntivirusScanService } from '../services/antivirus-scan-service';
import { getExtensionCrashGuard } from '../services/extension-crash-guard';
import {
  fetchCatalog,
  getRegistryEntry,
  INSTALL_REFUSAL,
  installFromRegistry,
} from '../services/extension-marketplace';
import { dismissHeldBackCard, takeHeldProblems } from '../services/extension-ui-backend';
import { getExtensionManager, getMainWindow } from '../shared';
import { ipcFailure, logIpcFailure, publicErrorMessage } from '../utils/ipc-failure';

/** A capability id for a log line: the app's own job names look like `thread.summarize`. */
const capabilityForLog = (capability: unknown): string =>
  typeof capability === 'string' && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(capability) ? capability : '(invalid)';

/** What the install answers for each refusal the user must act on (`INSTALL_REFUSAL` codes). */
const INSTALL_REFUSAL_SENTENCES: Readonly<Record<string, string>> = {
  [INSTALL_REFUSAL.PERMISSIONS_CHANGED]:
    'This extension now asks for different permissions than the ones shown. Review them again. Nothing was installed.',
  [INSTALL_REFUSAL.ARCHIVE_MISMATCH]:
    'The downloaded extension is not the one the registry listed, so nothing was installed.',
  [INSTALL_REFUSAL.CHECKSUM_MISMATCH]:
    'The downloaded extension did not match its published checksum, so nothing was installed.',
  [INSTALL_REFUSAL.ARCHIVE_INCOMPLETE]:
    'The downloaded extension is missing a panel page it needs, so nothing was installed. Check for an update from its author.',
};

/** What a panel is told when its request failed for a reason the host did not word for the user. */
export const PANEL_SCANNER_UNAVAILABLE = 'Antivirus scanning is unavailable.';

/** What the Extensions page says of an installed copy that did not load when the app started. */
export const EXTENSION_DAMAGED = 'A file of this extension is missing, so it cannot run. Install it again.';
export const EXTENSION_NOT_LOADED = 'This extension could not be loaded, so it does not run. Restart Sarv Inbox, or install it again.';

/**
 * The last extension held back at launch was turned on again, turned off, updated or
 * removed by itself, not with "Turn extensions back on". That ends the hold just the
 * same: the notice is no longer true, and a hold that stayed held all of them back again
 * at the next start, which had nothing to do with a crash.
 */
function endHoldWhenNoneIsLeft(): void {
  const guard = getExtensionCrashGuard();
  if (!guard?.isHolding() || getExtensionManager()?.getHeldBack().length !== 0) return;
  guard.release();
  dismissHeldBackCard();
}

export function registerExtensionHandlers(): void {
  // ========== Capabilities ==========

  /**
   * Call whichever extension serves a capability.
   *
   * The app names the JOB ('thread.summarize'), never an extension. Which
   * extension answers is decided by the manifests currently installed, so
   * shipping a different summarizer, or none at all, needs no change here.
   *
   * `served: false` is the ordinary state of a fresh install, not an error —
   * the caller falls back to whatever it would have done without extensions.
   * A provider that exists and then FAILS does surface as an error, because
   * that one is a bug worth seeing.
   */
  ipcMain.handle('extensions:invoke', async (_event, capability: string, args?: unknown[]) => {
    try {
      if (typeof capability !== 'string' || !capability) {
        return { success: false, error: 'A capability id is required' };
      }
      const extensionManager = getExtensionManager();
      if (!extensionManager) {
        return { success: true, data: { served: false } };
      }
      const result = await extensionManager.invokeCapability(
        capability,
        Array.isArray(args) ? args : []
      );
      return { success: true, data: result };
    } catch (error) {
      return ipcFailure(
        `extensions:invoke ${capabilityForLog(capability)}`,
        error,
        'The extension could not complete this request.'
      );
    }
  });

  /**
   * A reader acted on an extension's notification card (copied a field,
   * dismissed it, opened the message, or the countdown ran out).
   *
   * The renderer reports WHAT happened and never decides what it means: the
   * extension that raised the card is recovered from the namespaced id in the
   * main process, and the extension's own handler runs in its sandbox. A card
   * whose extension has since been disabled resolves to `false` rather than
   * failing, so a stale card in the window cannot produce an error dialog.
   */
  ipcMain.handle(
    'extensions:cardAction',
    async (_event, notificationId: string, action: Omit<ExtensionUIAction, 'notificationId'>) => {
      try {
        if (typeof notificationId !== 'string' || !notificationId || !action?.action) {
          return { success: false, error: 'A notification id and an action are required' };
        }
        const extensionManager = getExtensionManager();
        if (!extensionManager) {
          return { success: true, data: false };
        }
        const delivered = await extensionManager.dispatchNotificationAction(notificationId, action);
        return { success: true, data: delivered };
      } catch (error) {
        return ipcFailure('extensions:cardAction', error, 'The extension could not handle that action.');
      }
    }
  );

  // ========== Extension Management Handlers ==========

  /**
   * List all installed extensions
   */
  ipcMain.handle('extensions:list', async () => {
    try {
      const extensionManager = getExtensionManager();
      if (!extensionManager) {
        return { success: true, data: [] };
      }
      const extensions = extensionManager.getInstalledExtensions();
      return { success: true, data: extensions };
    } catch (error) {
      return ipcFailure('extensions:list', error, 'Could not load your extensions.');
    }
  });

  /**
   * Get extension info by ID
   */
  ipcMain.handle('extensions:getInfo', async (_event, extensionId: string) => {
    try {
      const extensionManager = getExtensionManager();
      if (!extensionManager) {
        return { success: false, error: 'Extension manager not initialized' };
      }

      const info = extensionManager.getExtensionInfo(extensionId);
      const registry = extensionManager.getRegistry();
      const loaded = registry.getLoaded(extensionId);

      const installed = registry.get(extensionId);
      if (!info && !loaded && !installed) {
        return { success: false, error: 'This extension is not installed.' };
      }
      // On the list, but nothing of it could be loaded when the app started: it looked switched on and did nothing.
      if (!info && !loaded && installed) {
        return {
          success: true,
          data: {
            manifest: null, state: 'error', enabled: installed.enabled, path: installed.path, workflowIds: [],
            error: await lacksProgramFiles(installed.path) ? EXTENSION_DAMAGED : EXTENSION_NOT_LOADED,
          },
        };
      }

      // With a panel it loads although its program is gone, and would look healthy.
      const damaged = !!installed?.enabled && !!loaded && await lacksProgramFiles(loaded.path);
      const result = {
        manifest: loaded?.manifest || null,
        state: damaged ? 'error' : info?.state || 'unloaded',
        // The list of installed extensions says whether it is on. The runtime record only
        // knows about starts and stops, and went on saying "on" after it was turned off.
        enabled: installed?.enabled ?? false,
        path: loaded?.path || info?.path || '',
        error: damaged ? EXTENSION_DAMAGED : info?.error,
        problems: info?.problems,
        activatedAt: info?.activatedAt,
        workflowIds: info?.workflowIds || [],
      };

      return { success: true, data: result };
    } catch (error) {
      return ipcFailure('extensions:getInfo', error, "Could not load this extension's details.");
    }
  });

  /**
   * Enable an extension
   */
  ipcMain.handle('extensions:enable', async (_event, extensionId: string) => {
    try {
      const extensionManager = getExtensionManager();
      if (!extensionManager) {
        return { success: false, error: 'Extension manager not initialized' };
      }
      await extensionManager.enableExtension(extensionId);
      endHoldWhenNoneIsLeft();
      return { success: true };
    } catch (error) {
      return ipcFailure('extensions:enable', error, 'Could not turn on the extension.');
    }
  });

  /**
   * Disable an extension
   */
  ipcMain.handle('extensions:disable', async (_event, extensionId: string) => {
    try {
      const extensionManager = getExtensionManager();
      if (!extensionManager) {
        return { success: false, error: 'Extension manager not initialized' };
      }
      await extensionManager.disableExtension(extensionId);
      endHoldWhenNoneIsLeft();
      return { success: true };
    } catch (error) {
      return ipcFailure('extensions:disable', error, 'Could not turn off the extension.');
    }
  });

  /**
   * Uninstall an extension
   */
  ipcMain.handle('extensions:uninstall', async (_event, extensionId: string) => {
    try {
      const extensionManager = getExtensionManager();
      if (!extensionManager) {
        return { success: false, error: 'Extension manager not initialized' };
      }
      await extensionManager.uninstallExtension(extensionId);
      endHoldWhenNoneIsLeft();
      return { success: true };
    } catch (error) {
      return ipcFailure('extensions:uninstall', error, 'Could not uninstall the extension.');
    }
  });

  /**
   * Open dialog to select and install an extension
   */
  ipcMain.handle('extensions:selectAndInstall', async () => {
    try {
      const extensionManager = getExtensionManager();
      const mainWindow = getMainWindow();

      if (!extensionManager) {
        return { success: false, error: 'Extension manager not initialized' };
      }

      const result = await dialog.showOpenDialog(mainWindow!, {
        properties: ['openDirectory'],
        title: 'Select Extension Folder',
        message: 'Select a folder containing a Sarv Inbox extension',
      });

      if (result.canceled || result.filePaths.length === 0) {
        return { success: false, error: 'No folder selected', code: FAILURE_CODES.CANCELLED };
      }

      const extensionPath = result.filePaths[0];
      const installed = await extensionManager.installExtension(extensionPath, { undoIfItCannotStart: true });
      endHoldWhenNoneIsLeft();

      return { success: true, data: installed };
    } catch (error) {
      return ipcFailure('extensions:selectAndInstall', error, 'Could not install the extension from that folder.');
    }
  });

  // ========== Marketplace ==========

  /**
   * The Browse tab: everything the configured registries offer, merged with
   * what is installed and checked against this app version.
   */
  ipcMain.handle('extensions:browse', async (_event, options?: { force?: boolean }) => {
    try {
      const catalog = await fetchCatalog({ force: options?.force === true });
      return { success: true, data: catalog };
    } catch (error) {
      return ipcFailure('extensions:browse', error, 'Could not read the extension registry.');
    }
  });

  /**
   * One extension's full record, for the permission prompt.
   *
   * The Browse list is drawn from a thin index that carries no download URL and
   * no digest; the prompt shows the digest, so it asks for the rest of the
   * record here, for the one extension the user clicked.
   */
  ipcMain.handle('extensions:registryDetail', async (_event, extensionId: string) => {
    try {
      if (typeof extensionId !== 'string') {
        return { success: false, error: 'An extension id is required' };
      }
      const entry = await getRegistryEntry(extensionId);
      return { success: true, data: entry };
    } catch (error) {
      return ipcFailure('extensions:registryDetail', error, 'Could not load the details of this extension.');
    }
  });

  /**
   * Install an extension the user has just approved in the permission prompt.
   *
   * `permissions` is the list the renderer actually showed them. The main
   * process re-checks it against the registry, so an extension whose
   * permissions changed between the prompt being drawn and Install being
   * clicked is refused rather than silently granted the new set.
   */
  ipcMain.handle(
    'extensions:installFromRegistry',
    async (_event, extensionId: string, permissions: string[]) => {
      try {
        if (typeof extensionId !== 'string' || !Array.isArray(permissions)) {
          return { success: false, error: 'An extension id and the approved permissions are required' };
        }
        const installed = await installFromRegistry(extensionId, permissions);
        endHoldWhenNoneIsLeft();
        return { success: true, data: installed };
      } catch (error) {
        // A refusal the user must act on (permissions changed, wrong or
        // tampered archive) has its own sentence; its message names registry
        // data, so only its code is read.
        const { code } = errorDiagnostic(error);
        const refusal = code ? INSTALL_REFUSAL_SENTENCES[code] : undefined;
        if (refusal) {
          logIpcFailure('extensions:installFromRegistry', error);
          return { success: false, error: refusal, code };
        }
        return ipcFailure('extensions:installFromRegistry', error, 'Could not install the extension.');
      }
    }
  );

  // ========== Panels ==========

  /**
   * Cards about extensions that are not working, raised before the window was
   * listening. Asked for once by the card stack when it mounts.
   */
  ipcMain.handle('extensions:takeHeldProblems', () => takeHeldProblems());

  /**
   * The extensions whose code was not started this launch because the app kept dying while
   * starting extensions. Their approvals and data are untouched; this is only code.
   */
  ipcMain.handle('extensions:getHeldBack', () => getExtensionManager()?.getHeldBack() ?? []);

  /** The reader turned them back on. If they bring the app down again, they are held again. */
  ipcMain.handle('extensions:startHeldBack', async () => {
    try {
      getExtensionCrashGuard()?.release();
      await getExtensionManager()?.startHeldBack();
      dismissHeldBackCard();
      return { success: true };
    } catch (error) {
      return ipcFailure('extensions:startHeldBack', error, 'Could not start the extensions that were held back.');
    }
  });

  /**
   * Every panel the app should offer right now.
   */
  ipcMain.handle('extensions:listPanels', async () => {
    try {
      const extensionManager = getExtensionManager();
      if (!extensionManager) {
        return { success: true, data: [] };
      }
      return { success: true, data: extensionManager.listPanels() };
    } catch (error) {
      return ipcFailure('extensions:listPanels', error, 'Could not load the extension panels.');
    }
  });

  /**
   * One request from a panel iframe.
   *
   * The renderer relays; it decides nothing. The payload is re-validated here
   * rather than trusted, because it originated in extension-authored code that
   * runs in the reader's window — `parsePanelRequest` is what stops a malformed
   * or invented request reaching the host at all.
   *
   * `currentMessageId` is the renderer saying WHICH message is open, never what
   * it contains: the row is read from storage here and reduced to the subset a
   * panel may see. The two ids say which message is on screen, in which account.
   */
  ipcMain.handle(
    'extensions:panelRequest',
    async (
      _event,
      extensionId: string,
      payload: unknown,
      context?: { currentMessageId?: string; currentAccountId?: string }
    ): Promise<PanelResponse> => {
      const request: PanelRequest | undefined = parsePanelRequest(payload);
      if (!request) {
        // No requestId to answer with — the payload was not a request at all.
        return { requestId: '', ok: false, error: 'Malformed panel request' };
      }

      const extensionManager = getExtensionManager();
      if (!extensionManager) {
        return { requestId: request.requestId, ok: false, error: 'Extensions are not running' };
      }

      if (request.method.startsWith('security.')) {
        // This context comes from the app's panel frame. A panel request's
        // params never choose a message or its owning account for a scan.
        try {
          getAntivirusScanService().setMessageContext(
            extensionId, context?.currentMessageId, context?.currentAccountId
          );
        } catch (error) {
          // The panel is told in fixed words; what failed goes to app.log.
          logIpcFailure('extensions:panelRequest security context', error);
          return { requestId: request.requestId, ok: false, error: publicErrorMessage(error, PANEL_SCANNER_UNAVAILABLE) };
        }
      }

      return extensionManager.servePanelRequest(extensionId, request, {
        getCurrentMessage: async () => {
          const messageId = context?.currentMessageId;
          if (!messageId) return null;
          // The account of the message on screen, which need not be the active one.
          const storage = await requireNamedOrActiveStorage(context?.currentAccountId);
          const email = await storage.getEmail(messageId);
          return email ? toPanelMessage(email) : null;
        },
      });
    }
  );
}
