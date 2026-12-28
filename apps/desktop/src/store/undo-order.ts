import type { PendingDelete, PendingSend } from './types';

let last = 0;

/** The place of something that can be undone among the others, in the order the user did them. */
export const nextUndoOrder = (): number => ++last;

/** What "u" takes back: whichever was done last of the message on its way and the deletes. */
export function undoneNext(state: { pendingSend: PendingSend | null; pendingDeletes: PendingDelete[] }): 'send' | 'delete' | null {
  const deleted = state.pendingDeletes.at(-1);
  if (!state.pendingSend) return deleted ? 'delete' : null;
  return deleted && deleted.undoOrder > state.pendingSend.undoOrder ? 'delete' : 'send';
}
