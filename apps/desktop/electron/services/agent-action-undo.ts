/**
 * Undo of one thing the AI did to one email, from the AI Activity log.
 *
 * The opposite change takes the same queued path the change itself took, on the
 * mailbox the email is in: changed only on this computer, the next sync puts the
 * email back where the AI had it, after the user was told it was undone.
 */
import { addTag, isInboxFolder, setEmailReadFlag, UserFacingError, type EmailRecord } from '@sarvinbox/core';
import type { SQLiteStorage } from '@sarvinbox/storage-node';

import { getSyncEngineForStorage } from '../shared';

import { changeAssistantReadFlags, changeAssistantStarFlags, type AssistantReadReceipt } from './assistant-mail-actions';
import { changeAssistantMailLocation } from './assistant-mail-moves';
import { changeEmailCategory } from './classification-actions';

/** `action_value` of an automatic action taken in test mode: it never left this computer, and neither does its Undo. */
export const TEST_MODE_ACTION = 'test-mode';

const UNDOABLE: ReadonlySet<string> = new Set(['read', 'star', 'archive', 'important']);

/** Whether {@link undoAgentAction} knows the opposite of this action. */
export function isUndoableAgentAction(actionType: string): boolean {
  return UNDOABLE.has(actionType);
}

async function inboxOf(storage: SQLiteStorage) {
  const inbox = (await storage.getFolders()).find(isInboxFolder);
  if (!inbox) throw new UserFacingError('The Inbox of this account is not available. Nothing was changed.');
  return inbox;
}

/**
 * Take the action back; throws, with the sentence for the user, when it could not be.
 * An email that is already as it was before (the user got there first) is no failure.
 */
export async function undoAgentAction(storage: SQLiteStorage, email: EmailRecord, action: { actionType: string; actionValue?: string | null }): Promise<void> {
  if (action.actionValue === TEST_MODE_ACTION) {
    if (action.actionType === 'read') await setEmailReadFlag(storage, email.id, false, 'agent undo read');
    if (action.actionType !== 'archive') return;
    const inbox = await inboxOf(storage);
    await storage.updateEmail(email.id, { folderId: inbox.id, tags: addTag(email.tags || '||', inbox.path) });
    return;
  }

  const engine = getSyncEngineForStorage(storage);
  const target = { storage, engine, assertCurrent: async () => {} };
  let receipt: AssistantReadReceipt | undefined;
  if (action.actionType === 'read') receipt = await changeAssistantReadFlags(target, [email.id], false);
  if (action.actionType === 'star') receipt = await changeAssistantStarFlags(target, [email.id], false);
  if (action.actionType === 'archive') receipt = await changeAssistantMailLocation(target, [email.id], { folderId: (await inboxOf(storage)).id });
  if (action.actionType === 'important') await changeEmailCategory(storage, engine, email.id, 'important', false);
  // Refused, with nothing changed: the account is not ready, or the server has not
  // confirmed the move yet, and without the email's new number there it cannot be asked.
  if (receipt?.failedIds.length) throw new UserFacingError('This cannot be undone yet. Try again once the account has synced.');
}
