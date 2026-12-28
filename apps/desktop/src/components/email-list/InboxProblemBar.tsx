import { AlertTriangle } from 'lucide-react';
import { useState } from 'react';

import { useEmailStore } from '../../store/email-store';
import { inboxProblemInView } from '../../store/inbox-scope';

/**
 * Said above Inbox and All Inboxes while mail could not be read: which accounts
 * are missing, or that nothing could be loaded. The rows that were read, and
 * those from before, stay in the list below it.
 */
export function InboxProblemBar() {
  const problem = useEmailStore(inboxProblemInView);
  const [trying, setTrying] = useState(false);
  if (!problem) return null;

  const tryAgain = async () => {
    setTrying(true);
    try {
      await useEmailStore.getState()._reloadCurrentView();
    } finally {
      setTrying(false);
    }
  };

  return (
    <div role="alert" className="flex items-center gap-2 px-3 py-2 border-b border-border bg-amber-500/10 text-xs text-foreground">
      <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
      <span className="min-w-0 break-words">{problem}</span>
      <button
        type="button"
        disabled={trying}
        onClick={() => { void tryAgain(); }}
        className="ml-auto shrink-0 rounded-md border border-input px-2 py-1 hover:bg-accent transition-colors disabled:opacity-50"
      >
        Try again
      </button>
    </div>
  );
}
