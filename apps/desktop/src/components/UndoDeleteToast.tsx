import { useCallback } from 'react';

import { useEmailStore } from '../store/email-store';
import { UNDO_DELETE_MS } from '../store/slices/email-actions-slice';
import type { PendingDelete } from '../store/types';
import { undoneNext } from '../store/undo-order';

import { UndoToastCard, useCountdownProgress } from './UndoToastCard';

function SingleDeleteToast({ entry, takesKey, onUndo }: { entry: PendingDelete; takesKey: boolean; onUndo: (emailId: string) => void }) {
  const progress = useCountdownProgress(UNDO_DELETE_MS, entry.emailId);

  return (
    <UndoToastCard message="Email deleted" progress={progress} onUndo={() => onUndo(entry.emailId)} takesKey={takesKey} />
  );
}

/** The Undo button of each delete, the newest on top. Placed by CornerNotices. */
export function UndoDeleteToast() {
  const pendingDeletes = useEmailStore(s => s.pendingDeletes);
  const undoDelete = useEmailStore(s => s.undoDelete);
  const isNext = useEmailStore(s => undoneNext(s) === 'delete');

  const handleUndo = useCallback((emailId: string) => {
    void undoDelete(emailId);
  }, [undoDelete]);

  if (pendingDeletes.length === 0) return null;

  return (
    <div className="flex flex-col-reverse gap-2">
      {pendingDeletes.map(entry => (
        <SingleDeleteToast key={entry.emailId} entry={entry} onUndo={handleUndo} takesKey={isNext && entry === pendingDeletes.at(-1)} />
      ))}
    </div>
  );
}
