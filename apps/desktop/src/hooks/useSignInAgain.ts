import { useCallback, useState } from 'react';

import { useEmailStore } from '../store/email-store';

import { useOAuthSignIn } from './useOAuthSignIn';

/**
 * "Sign in again" for one mailbox that signs in through the browser: run the
 * provider's sign-in, then connect that mailbox with the result. Never a
 * password form, and never another account: a sign-in with a different address
 * leaves this one as it was, and says so.
 *
 * The account on screen reconnects at once. Any other gets the background check
 * now instead of at its next turn, because `imap:connect` fills only the
 * account on screen.
 */
export function useSignInAgain() {
  const { pending, start, cancel } = useOAuthSignIn();
  const [problem, setProblem] = useState<string | null>(null);

  const signInAgain = useCallback(async (account: { id: string; email: string; provider: string }) => {
    setProblem(null);
    const answer = await start(account.provider);
    if (!answer) return; // cancelled, or a newer attempt took over
    if (!answer.success || !answer.data) {
      setProblem(answer.error || 'The sign-in did not finish. Try again.');
      return;
    }
    if (answer.data.email.toLowerCase() !== account.email.toLowerCase()) {
      setProblem(`You signed in with a different address. Sign in as ${account.email} to receive its mail.`);
      return;
    }
    // Read now: the browser sign-in can take minutes, and the account on screen
    // may have changed meanwhile.
    const { accounts, activeAccountId, connect, runBackgroundSyncCycle } = useEmailStore.getState();
    const row = accounts.find((a) => a.id === account.id);
    if (!row) return;
    if (row.id !== activeAccountId) {
      await runBackgroundSyncCycle();
      return;
    }
    try {
      await connect(row.imapConfig, { accountId: row.id });
    } catch (error) {
      setProblem((error as Error).message);
    }
  }, [start]);

  return { pending: pending !== null, problem, signInAgain, cancel };
}
