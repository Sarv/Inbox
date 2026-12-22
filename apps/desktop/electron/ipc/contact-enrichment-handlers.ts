/**
 * Contact enrichment IPC handlers (main side).
 *
 * The scheduler lives in the main process — it knows which contacts are
 * eligible and paces the crawl. But the LLM call lives in the renderer
 * (that's where the AI provider config is). This bridge plumbs the
 * two together:
 *
 *   main  →  renderer   `contact-enrichment:run-batch`  (trigger work)
 *   renderer → main     `contact-enrichment:report-progress`   (per-contact result)
 *   renderer → main     `contact-enrichment:report-batch-done` (queue drained)
 *   renderer → main     `contact-enrichment:set-ready`         (renderer can take batches)
 *
 * The scheduler awaits `report-batch-done` before starting the next
 * tick's batch, so we never have two batches in flight at once.
 *
 * `contact-enrichment:trigger-now` was removed (CASA revalidation): nothing in
 * the app called it. The scheduler runs on its own ticks.
 */

import { ipcMain } from 'electron';

import {
  reportContactEnrichmentProgress,
  reportBatchDone,
  setEnrichmentRendererReady,
} from '../services/contact-enrichment-scheduler';

export function registerContactEnrichmentHandlers(): void {
  ipcMain.handle(
    'contact-enrichment:report-progress',
    async (_event, payload: { contactId: string; ok: boolean; reason?: string | null; batchId?: string }) => {
      reportContactEnrichmentProgress(payload);
      return { success: true };
    },
  );

  ipcMain.handle('contact-enrichment:report-batch-done', async (_event, payload?: { batchId?: string; continue?: boolean }) => {
    reportBatchDone(payload);
    return { success: true };
  });

  ipcMain.handle('contact-enrichment:set-ready', async (_event, ready: boolean, sessionId?: string, providerRevision?: string) => {
    setEnrichmentRendererReady(ready === true, sessionId, providerRevision);
    return { success: true };
  });
}
