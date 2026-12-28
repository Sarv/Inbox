/**
 * Label IPC Handlers
 *
 * CRUD for user-defined labels (labels:*) plus emails:setLabel, which toggles a
 * label's name as a tag on an email (the same tag mechanism folders/flags use).
 * Local-only, like AI-category tags — no IMAP keyword sync.
 */

import { errorDiagnostic, failureCause, labelLogLabel, labelPath, createLogger, type Label, type LabelInput } from '@sarvinbox/core';
import { ipcMain } from 'electron';

import { resolveNamedOrActiveAccountTarget } from '../services/account-target';
import { FILED_LABEL_MESSAGE, setEmailLabel } from '../services/email-labels';
import { hasNoMailbox } from '../services/no-mailbox';
import { requireStorage } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

const logger = createLogger('label-handlers');

/** What a create or rename answers when the name is already taken (labels.name is UNIQUE). */
export const DUPLICATE_LABEL_MESSAGE = 'A label with this name already exists.';

/**
 * The sentence for a failed create or rename: a name already in use is
 * better-sqlite3's UNIQUE refusal, told by its code (never its text, which
 * names the table and column); anything else is `fallback`.
 */
const labelSaveFallback = (error: unknown, fallback: string): string =>
  errorDiagnostic(error).code === 'SQLITE_CONSTRAINT_UNIQUE' ? DUPLICATE_LABEL_MESSAGE : fallback;

/**
 * What the user is told when a renamed label was made on the mail server too:
 * the folder there is left alone, and from now on it is in the list of folders.
 */
export function keptFolderNotice(before: Label[], after: Label[]): string | undefined {
  const now = new Map(after.map((label) => [label.id, label]));
  const kept = before.filter((label) => label.syncedToServer && now.get(label.id)?.syncedToServer === false);
  if (kept.length === 0) return undefined;
  return kept.length === 1
    ? `The label has its new name in this app. The folder on the mail server is still called "${kept[0].name}" and is listed with your folders.`
    : 'The labels have their new names in this app. The folders on the mail server keep their old names and are listed with your folders.';
}

// Labels live in each account's own DB. Resolve the target account's storage
// (and engine, to mirror an opt-in label to the server) so the unified "All
// Inboxes" view can list/create labels for the account a message actually
// belongs to, not just the active one. STRICT: a label is keyed by its name,
// which can exist in every account, so a named account that cannot be resolved
// is an error the renderer sees — never a label listed from, created in, or
// tagged onto the ACTIVE mailbox instead. No id means the active account.

export function registerLabelHandlers(): void {
  ipcMain.handle('labels:list', async (_event, accountId?: string) => {
    try {
      if (!accountId && hasNoMailbox()) return { success: true, data: [] };
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      return { success: true, data: await storage.getLabels() };
    } catch (error) {
      return ipcFailure('labels:list', error, 'Could not load your labels.');
    }
  });

  ipcMain.handle('labels:create', async (_event, input: LabelInput, accountId?: string) => {
    try {
      // The engine belongs to the same account; it may not be connected —
      // handled below.
      const { storage, syncEngine: engine } = await resolveNamedOrActiveAccountTarget(accountId);
      const name = labelPath(input?.name || '');
      if (!name) return { success: false, error: 'Label name is required' };
      // Before anything is made on the server: a name it cannot have.
      const problem = await storage.labelNameProblem(name);
      if (problem) return { success: false, error: problem };
      // Opt-in: also CREATE the label as a folder on the mail server so it shows
      // in the provider's webmail. Best-effort — if the account isn't connected
      // or the server rejects it, the label is still created locally.
      let syncedToServer = false;
      if (input?.syncToServer) {
        try {
          if (engine?.isConnected?.()) {
            syncedToServer = await engine.createServerLabel(name);
          } else {
            logger.warn(`[labels] syncToServer requested for ${labelLogLabel(name)} but the account isn't connected — created local-only`);
          }
        } catch (e) {
          logger.warn(`[labels] server CREATE for ${labelLogLabel(name)} failed — created local-only: ${failureCause(e)}`);
        }
      }
      return { success: true, data: await storage.createLabel({ name, color: input.color }, syncedToServer) };
    } catch (error) {
      // A UNIQUE(name) violation surfaces here.
      return ipcFailure('labels:create', error, labelSaveFallback(error, 'Could not create the label.'));
    }
  });

  ipcMain.handle('labels:update', async (_event, id: string, updates: Partial<LabelInput>) => {
    try {
      const storage = requireStorage();
      const before = await storage.getLabels();
      const current = before.find((label) => label.id === id);
      if (!current) return { success: false, error: 'Label not found' };
      const wanted: Partial<LabelInput> = { color: updates?.color };
      // The settings page sends the name with a new colour, too.
      if (updates?.name !== undefined && updates.name.trim() !== current.name) {
        wanted.name = labelPath(updates.name);
        if (!wanted.name) return { success: false, error: 'Label name is required' };
      }
      const label = await storage.updateLabel(id, wanted);
      if (!label) return { success: false, error: 'Label not found' };
      const notice = wanted.name ? keptFolderNotice(before, await storage.getLabels()) : undefined;
      return { success: true, data: label, ...(notice ? { notice } : {}) };
    } catch (error) {
      return ipcFailure('labels:update', error, labelSaveFallback(error, 'Could not save the label.'));
    }
  });

  ipcMain.handle('labels:delete', async (_event, id: string) => {
    try {
      const storage = requireStorage();
      await storage.deleteLabel(id);
      return { success: true };
    } catch (error) {
      return ipcFailure('labels:delete', error, 'Could not delete the label.');
    }
  });

  /**
   * Toggle a label (by name) on an email — adds/removes the label name as a tag.
   */
  ipcMain.handle('emails:setLabel', async (_event, emailId: string, label: string, on: boolean, accountId?: string) => {
    try {
      // Route to the email's own account (unified "All Inboxes" rows can belong
      // to a non-active account) so the tag is written to the right DB — and
      // only there: an unavailable named account is an error, not the active DB.
      const { storage } = await resolveNamedOrActiveAccountTarget(accountId);
      if (!(label || '').trim()) return { success: false, error: 'Label is required' };
      const outcome = await setEmailLabel(storage, emailId, label, on);
      if (outcome === 'missing') return { success: false, error: 'Email not found' };
      if (outcome === 'filed') return { success: false, error: FILED_LABEL_MESSAGE };
      return { success: true };
    } catch (error) {
      return ipcFailure('emails:setLabel', error, 'Could not change the label on this email.');
    }
  });
}
