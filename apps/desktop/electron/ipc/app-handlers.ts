/**
 * App IPC Handlers
 *
 * Handles app-level operations like version info and external links.
 */

import { readFileSync } from 'fs';
import { join } from 'path';

import { createLogger, errorDiagnostic, translationUrl, valueShapeForLog } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { TAKE_APP_COMMAND_CHANNEL, takeAppCommand } from '../menu/app-commands';
import { crashReportChoice, setCrashReportsEnabled } from '../sentry';
import {
  forgetRememberedLinkHosts,
  openAppBuiltUrl,
  openExternalUrl,
  rememberedLinkHostCount,
  windowOfSender,
  type ExternalLinkOutcome,
} from '../services/external-link-gate';
import { ipcFailure } from '../utils/ipc-failure';

const logger = createLogger('app-handlers');

// Read version from package.json
// Note: After bundling, __dirname is dist-electron/, so '..' goes to desktop/
const packageJson = JSON.parse(readFileSync(join(__dirname, '..', 'package.json'), 'utf-8'));
const APP_VERSION = packageJson.version;

export function getAppVersion(): string {
  return APP_VERSION;
}

/** What the renderer is told about one `app:openExternal` request. */
export interface OpenExternalResult {
  success: boolean;
  /** The user chose Cancel on the warning: nothing to report, nothing opened. */
  cancelled?: boolean;
  error?: string;
}

const OPEN_EXTERNAL_RESULTS: Record<ExternalLinkOutcome, OpenExternalResult> = {
  opened: { success: true },
  cancelled: { success: false, cancelled: true },
  refused: { success: false, error: 'Unsupported URL scheme' },
  busy: { success: false, error: 'Another link is waiting for an answer' },
  failed: { success: false, error: 'The link could not be opened' },
};

/** What a renderer is told about the sites that open without asking. */
export interface RememberedLinkSitesResult {
  success: boolean;
  data?: { count: number };
  error?: string;
}

const UNREADABLE_SITES = "The list of sites couldn't be read, so every link asks before it opens.";

function rememberedLinkSites(): RememberedLinkSitesResult {
  try {
    return { success: true, data: { count: rememberedLinkHostCount() } };
  } catch (error) {
    logger.warn('[App] The sites that open without asking could not be read:', errorDiagnostic(error));
    return { success: false, error: UNREADABLE_SITES };
  }
}

export function registerAppHandlers(): void {
  // Crash-report consent: the first-launch dialog and Settings → General →
  // Send crash reports. Main is the ONLY owner of the answer — the window
  // reads it here ('yes' | 'no' | 'unasked') and records an answer with a
  // boolean; it is applied at once and persisted for the next launch (Sentry
  // reads it before the window exists).
  ipcMain.handle('diagnostics:getCrashReports', () => ({ success: true, data: crashReportChoice() }));
  ipcMain.handle('diagnostics:setCrashReports', (_event, enabled: unknown) => {
    if (typeof enabled !== 'boolean') return { success: false, error: 'enabled must be a boolean' };
    try {
      setCrashReportsEnabled(enabled);
      logger.info(`[Diagnostics] crash reports ${enabled ? 'enabled' : 'disabled'}`);
      return { success: true };
    } catch (error) {
      // The write error's text names the file it could not write.
      return ipcFailure('diagnostics:setCrashReports', error, 'Your crash-report choice could not be saved. Try again.');
    }
  });

  /**
   * Get app version from package.json
   */
  ipcMain.handle('app:version', () => {
    return { success: true, data: APP_VERSION };
  });

  /**
   * Open a URL in the default browser (or mail handler), through the
   * external-link gate: the scheme allow-list, then a warning naming the host
   * unless the link is one the app wrote or a site the user chose "Don't ask
   * again" for. The renderer cannot skip it — this is the only way it opens one.
   */
  ipcMain.handle('app:openExternal', async (event, url: unknown): Promise<OpenExternalResult> =>
    OPEN_EXTERNAL_RESULTS[await openExternalUrl(url, windowOfSender(event))]);

  // The application menu's New Message or Settings…, fetched by the window (once).
  ipcMain.handle(TAKE_APP_COMMAND_CHANNEL, () => takeAppCommand());

  /**
   * The Translate menu item. The renderer sends only WHAT to translate (the
   * text, cut to TRANSLATE_MAX_CHARS, and a target language); main builds the
   * Google Translate address itself (`translationUrl`) and opens it without
   * the warning, because the user chose the app's own command. Anything that
   * is not a string, is over the limit, or is not a language tag is refused,
   * so no address of the renderer's choosing can ride through here. The text
   * is the message's: only its type and length may be logged.
   */
  ipcMain.handle('app:openTranslation', async (_event, text: unknown, targetLanguage: unknown): Promise<OpenExternalResult> => {
    const url = translationUrl(text, targetLanguage);
    if (!url) {
      logger.warn('[App] Refused a translation request:', valueShapeForLog(text), valueShapeForLog(targetLanguage));
      return { success: false, error: 'This message cannot be sent for translation' };
    }
    return OPEN_EXTERNAL_RESULTS[await openAppBuiltUrl(url)];
  });

  // Security → Trusted & blocked links: how many sites open without asking,
  // and "Forget all". The hosts themselves never cross to the renderer.
  ipcMain.handle('security:getRememberedLinkSites', (): RememberedLinkSitesResult => rememberedLinkSites());
  ipcMain.handle('security:forgetRememberedLinkSites', (): RememberedLinkSitesResult => {
    forgetRememberedLinkHosts();
    // Re-read rather than answer 0: a delete that did not land must not show
    // an empty list the next link would contradict.
    const after = rememberedLinkSites();
    logger.info(`[App] Forgot the sites that open without asking: cleared=${after.data?.count === 0}`);
    return after;
  });
}
