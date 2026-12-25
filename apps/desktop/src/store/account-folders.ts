/**
 * Which folder is what in every account whose mail this window shows.
 *
 * `folders` in the store is the list of the account on screen. All Inboxes and
 * the Inbox Agent show mail of the others too, and an action decides by the
 * message's OWN folder: judged by the active account's names, a deleted mail in
 * another account's "Papierkorb" counted as live, and Delete moved the live
 * mail of its conversation to Trash without a question.
 */
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { accountLogLabel } from '@sarvinbox/core/log-labels';
import { createLogger } from '@sarvinbox/core/logger';

import type { ClassifiableFolder } from '../config/folder-mapping';
import { noteAccountFolders } from '../utils/remote-images';

import { allInboxesAccountIds } from './inbox-scope';
import type { EmailStore } from './types';

const log = createLogger('AccountFolders');

type AccountFolder = ClassifiableFolder & { id: string };
/** The part of the store that says whose folders `folders` are. */
export interface OwnFoldersState {
  folders?: readonly AccountFolder[];
  activeAccountId?: string | null;
}

const known = new Map<string, readonly AccountFolder[]>();
/** One and the same, so a component that asks is not drawn again for an equal answer. */
const NONE: readonly AccountFolder[] = [];

/**
 * The folders of the account a message belongs to; without an id, of the one on
 * screen. None when that account's list could not be read yet: its mail is then
 * judged by the names servers use, never by another account's folders.
 */
export function foldersOfAccount(state: OwnFoldersState, accountId?: string | null): readonly AccountFolder[] {
  if (!accountId || accountId === state.activeAccountId) return state.folders ?? NONE;
  return known.get(accountId) ?? NONE;
}

/** Read an account's folders. A read that fails keeps what is known. */
async function readFoldersOf(accountId: string): Promise<void> {
  try {
    const answer = await window.electronAPI.folders.list(accountId);
    if (!answer?.success || !Array.isArray(answer.data)) return;
    known.set(accountId, answer.data as AccountFolder[]);
    noteAccountFolders(accountId, answer.data);
  } catch (error) {
    log.warn(`could not read the folders of ${accountLogLabel(accountId)}:`, errorDiagnostic(error));
  }
}

/** The other accounts whose mail can be on screen: those of All Inboxes, and the open conversation's. */
function othersOnScreen(state: EmailStore): string[] {
  const ids = [...allInboxesAccountIds(state.accounts ?? []), ...(state.threadAccountId ? [state.threadAccountId] : [])];
  return [...new Set(ids)].filter((id) => id !== state.activeAccountId);
}

/** Keep them read: when an account is added or chosen, All Inboxes is opened, or mail of another account is. */
export function followAccountFolders(store: { subscribe: (listener: (state: EmailStore, before: EmailStore) => void) => () => void }): () => void {
  return store.subscribe((state, before) => {
    const { accounts, activeAccountId, selectedVirtualFolder, threadAccountId } = state;
    if (accounts === before.accounts && activeAccountId === before.activeAccountId
      && selectedVirtualFolder === before.selectedVirtualFolder && threadAccountId === before.threadAccountId) return;
    const others = othersOnScreen(state);
    const isOpening = selectedVirtualFolder !== before.selectedVirtualFolder && selectedVirtualFolder === 'virtual-unified';
    const had = new Set(othersOnScreen(before));
    for (const id of others) if (isOpening || !had.has(id) || !known.has(id)) void readFoldersOf(id);
  });
}
