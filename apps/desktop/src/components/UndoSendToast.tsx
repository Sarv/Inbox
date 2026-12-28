import { useEmailStore } from '../store/email-store';
import { undoneNext } from '../store/undo-order';

import { UndoToastCard, useCountdownProgress } from './UndoToastCard';

/** The Undo button of a message on its way. Placed by CornerNotices. */
export function UndoSendToast() {
  const pendingSend = useEmailStore(s => s.pendingSend);
  const undoSend = useEmailStore(s => s.undoSend);
  const isNext = useEmailStore(s => undoneNext(s) === 'send');
  // Counts down the window this send was actually held for — see PendingSend.
  const progress = useCountdownProgress(pendingSend?.undoDelayMs ?? 0, pendingSend);

  if (!pendingSend) return null;

  return <UndoToastCard message="Sending email..." progress={progress} onUndo={undoSend} takesKey={isNext} />;
}
