/**
 * AI Categorization IPC Handlers
 *
 * Bridges the renderer process to the AICategorizationService
 * running in the main process.
 *
 * A failure answers with a fixed sentence (`ipcFailure`), never the caught
 * error's message (CASA 6.2.1): preparing a provider reads the key vault and
 * the OAuth token store, whose errors can name files or quote a server.
 *
 * `ai-categorization:startAuto`, `:stopAuto` and `:status` were removed (CASA
 * revalidation): nothing in the app called them. The unified pipeline is the
 * one automatic categorizer; a manual run is `ai-categorization:start`.
 */

import { FAILURE_CODES, createLogger, errorDiagnostic } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { AICategorizationService } from '../services/ai-categorization-service';
import { aiRefusalSentence, isAIEndpointRefusedError, prepareAIProviderConfig, reportAIEndpointRefused } from '../services/ai-provider-config';
import { getAICategorizationService, setAICategorizationService } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

const logger = createLogger('ai-categorization-handlers');

/**
 * ai-categorization:start's answer while a run is already going (code
 * ALREADY_IN_PROGRESS). A reloaded window comes back thinking nothing runs and
 * offers Start again: the code tells it to show the live run, not an error.
 */
export const AI_CATEGORIZATION_ALREADY_RUNNING_MESSAGE = 'Your emails are already being categorized.';

export function registerAICategorizationHandlers(): void {
  // Ensure singleton service exists
  function ensureService(): AICategorizationService {
    let service = getAICategorizationService();
    if (!service) {
      service = new AICategorizationService();
      setAICategorizationService(service);
    }
    return service;
  }

  /**
   * Start AI categorization processing
   */
  ipcMain.handle('ai-categorization:start', async (_event, config, mode, options) => {
    try {
      const service = ensureService();
      const status = service.getStatus();
      if (status.running) {
        return { success: false, error: AI_CATEGORIZATION_ALREADY_RUNNING_MESSAGE, code: FAILURE_CODES.ALREADY_IN_PROGRESS };
      }

      // Fill in the saved API key (the renderer never holds it) and attach the
      // fresh-bearer resolver for oauth-backed providers — main-only steps.
      const wrapped = await prepareAIProviderConfig(config);
      service.start(wrapped, mode, options).catch((err: unknown) => {
        logger.error('[AI Categorization IPC] Background processing error:', errorDiagnostic(err));
      });

      return { success: true };
    } catch (error) {
      // A refused provider address is the user's to fix: it also goes to the
      // Fix banner (which clears the renderer's "processing" state, waiting on
      // that channel). The answer is the fixed sentence for the refusal's
      // reason, never the message, and the log line names only the reason.
      if (isAIEndpointRefusedError(error)) {
        logger.warn(`[AI Categorization IPC] start refused: ${error.reason}`);
        reportAIEndpointRefused(error);
        return { success: false, error: aiRefusalSentence(error.reason) };
      }
      return ipcFailure('ai-categorization:start', error, 'Could not start categorizing your emails.');
    }
  });

  /**
   * Stop AI categorization processing
   */
  ipcMain.handle('ai-categorization:stop', async () => {
    try {
      const service = getAICategorizationService();
      if (service) {
        service.stop();
      }
      return { success: true };
    } catch (error) {
      return ipcFailure('ai-categorization:stop', error, 'Could not stop categorizing your emails.');
    }
  });

  logger.info('[IPC] AI categorization handlers registered');
}
