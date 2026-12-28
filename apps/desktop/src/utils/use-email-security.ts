import { useMemo } from 'react';

import { assessEmailSecurity, assessMessageSecurity, type SecurityAssessment } from './email-security';
import { useLinkRules } from './security-rules';
import { useTrustedSenders } from './trusted-senders';

type AssessmentInput = Omit<Parameters<typeof assessEmailSecurity>[0], 'rules' | 'trustedSender'> & {
  /**
   * The message's account — its own, else the reading pane's (pane-account.ts
   * `messageAccountOf`); none = the active one. Whose "Trust this sender" list
   * counts: in All Inboxes the active account's list says nothing about
   * another account's mail, and the remote-image decision already asks the
   * message's own account.
   */
  accountId?: string | null;
  /**
   * The stored message's id. With it the verdict is decided once per message
   * and inputs and shared by every view and every mount that asks
   * (`assessMessageSecurity`), instead of once per component instance — a
   * chat bubble that remounts, the shield beside the sender and the thread's
   * banner all reuse it. Without it, it is decided per instance as before.
   */
  emailId?: string | null;
};

/**
 * `assessEmailSecurity` against the reader's live trust/block rules and the
 * senders they trust in the message's account, re-run when any of them
 * changes. The single way a component asks "how safe is this message", so the
 * shield, the warning banner and anything that hides itself on risky mail
 * always read the same level.
 */
export function useEmailSecurity(input: AssessmentInput): SecurityAssessment {
  const { sets } = useLinkRules();
  const trustedSender = useTrustedSenders(input.accountId).isTrusted(input.fromAddress);
  const { emailId, fromName, fromAddress, html, bodyLoaded, authStatus, spamScore, spamReasons, spamUserVerdict, bimi } = input;
  const hasBimi = 'bimi' in input;
  return useMemo(
    () => {
      const asked = {
        fromName, fromAddress, html, bodyLoaded, authStatus, spamScore, spamReasons, spamUserVerdict, rules: sets, trustedSender,
        // Passing `bimi: undefined` is not the same as omitting it — the
        // library reads a present key as "the brand lookup has answered".
        ...(hasBimi ? { bimi } : {}),
      };
      return emailId ? assessMessageSecurity(emailId, asked) : assessEmailSecurity(asked);
    },
    [emailId, fromName, fromAddress, html, bodyLoaded, authStatus, spamScore, spamReasons, spamUserVerdict, bimi, hasBimi, sets, trustedSender],
  );
}
