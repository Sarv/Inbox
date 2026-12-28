import type { FilterRule, Label } from '@sarvinbox/core';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { findInboxFolder } from '@sarvinbox/core/folder-mapping';
import { createLogger } from '@sarvinbox/core/logger';

import type { ConfirmOptions } from '../components/ConfirmDialog';
import { useEmailStore } from '../store/email-store';
import { LABEL_VIEW_PREFIX } from '../store/list-rows';

import { deleteLabelQuestion } from './label-tree';

const log = createLogger('delete-label');

const DELETE_FAILED = 'Could not delete the label. Try again.';

/** The filters of the account, or null when they cannot be read, which is not "none". */
async function readFilters(): Promise<FilterRule[] | null> {
  try {
    const answer = await window.electronAPI.filters.list();
    return answer.success ? answer.data ?? [] : null;
  } catch {
    return null;
  }
}

/**
 * Delete a label for the sidebar and for Settings: ask (naming the filters that
 * use it), delete, and leave the label's list when that is what is open.
 * Answers why it is still there, or null when it is gone or the user said no.
 */
export async function askAndDeleteLabel(label: Label, confirm: (question: ConfirmOptions) => Promise<boolean>): Promise<string | null> {
  if (!await confirm(deleteLabelQuestion(label.name, await readFilters()))) return null;
  const answer = await window.electronAPI.labels.delete(label.id).catch((error: unknown) => {
    log.warn('a label could not be deleted:', errorDiagnostic(error));
    return { success: false, error: undefined };
  });
  await useEmailStore.getState().loadLabels();
  if (!answer.success) return answer.error || DELETE_FAILED;
  const { folders, selectedVirtualFolder, selectFolder } = useEmailStore.getState();
  if (selectedVirtualFolder === `${LABEL_VIEW_PREFIX}${label.name}`) {
    const inbox = findInboxFolder(folders);
    if (inbox) selectFolder(inbox.id);
  }
  return null;
}
