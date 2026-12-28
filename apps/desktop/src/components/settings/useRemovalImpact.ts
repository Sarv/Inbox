import { useEffect, useState } from 'react';

import type { AccountRemovalImpact } from '../../../electron/services/account-removal-impact';

/** What a removal deletes: still being counted, not countable, or the numbers. */
export type RemovalImpact = 'counting' | 'unknown' | AccountRemovalImpact;

/**
 * Ask main what removing `accountId` deletes, each time the remove dialog opens
 * (`accountId` is null while it is closed). An answer that did not come is
 * 'unknown', never zero, and one for a dialog closed meanwhile is ignored.
 */
export function useRemovalImpact(accountId: string | null): RemovalImpact {
  const [answer, setAnswer] = useState<{ accountId: string; impact: RemovalImpact } | null>(null);

  useEffect(() => {
    setAnswer(null);
    if (!accountId) return;
    let current = true;
    const settle = (impact: RemovalImpact) => { if (current) setAnswer({ accountId, impact }); };
    const ask = window.electronAPI?.accounts?.removalImpact;
    if (!ask) settle('unknown');
    else ask(accountId).then((res) => settle((res?.success && res.data) || 'unknown'), () => settle('unknown'));
    return () => { current = false; };
  }, [accountId]);

  return answer && answer.accountId === accountId ? answer.impact : 'counting';
}
