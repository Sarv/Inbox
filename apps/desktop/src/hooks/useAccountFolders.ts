import { useEffect, useState } from 'react';

import { useEmailStore } from '../store/email-store';

type PickerFolder = { id: string; path: string; name: string; specialUse?: string | null };

/**
 * One account's folders. The active account's are in the store; another one's
 * (mail opened or ticked in "All Inboxes") are asked for once `open`.
 * `failed` is not "no folders": a list that could not be read says so.
 */
export function useAccountFolders(accountId: string | null, open: boolean): { folders: PickerFolder[]; loading: boolean; failed: boolean; retry: () => void } {
  const activeFolders = useEmailStore((s) => s.folders) as PickerFolder[];
  const activeAccountId = useEmailStore((s) => s.activeAccountId);
  const foreign = !!accountId && accountId !== activeAccountId ? accountId : null;
  const [answer, setAnswer] = useState<{ accountId: string; folders: PickerFolder[] | null } | null>(null);
  const [attempt, setAttempt] = useState(0);

  useEffect(() => {
    if (!open || !foreign) return;
    let current = true;
    setAnswer(null);
    window.electronAPI.folders.list(foreign)
      .then((result) => { if (current) setAnswer({ accountId: foreign, folders: result.success && result.data ? result.data : null }); })
      .catch(() => { if (current) setAnswer({ accountId: foreign, folders: null }); });
    return () => { current = false; };
  }, [open, foreign, attempt]);

  const retry = () => setAttempt((n) => n + 1);
  if (!foreign) return { folders: activeFolders, loading: false, failed: false, retry };
  const own = answer?.accountId === foreign ? answer : null;
  return { folders: own?.folders ?? [], loading: !own, failed: !!own && !own.folders, retry };
}
