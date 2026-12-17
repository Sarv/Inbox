import { Settings, ShieldAlert } from 'lucide-react';
import { useEffect, useState } from 'react';

import { useEmailStore } from '../store/email-store';

import { BannerBar } from './BannerBar';

/**
 * Non-blocking banner shown when the ACTIVE account's mail server would not
 * encrypt a STARTTLS session (CASA M-5), presents a certificate the account
 * has not approved (CASA 4.1.2), or is a remote server the account is set to
 * reach without encryption (None, CASA 4.1.2) — the incoming (IMAP) server, the sending
 * (SMTP) server, or both. Sarv Inbox stopped before sending the password, so
 * this is not a sign-in problem: the remedy is the account's Connection
 * security, or reviewing the certificate by reconnecting from the account
 * settings — or a different network, if someone on this one is interfering.
 * The local mailbox stays readable meanwhile, and outgoing mail waits in the
 * Outbox.
 *
 * "Account settings" deep-links to Settings → Accounts.
 */
const HEADLINES = {
  STARTTLS_UNAVAILABLE: {
    incoming: 'Not connected: the mail server would not use encryption.',
    outgoing: "Can't send: the outgoing mail server would not use encryption.",
  },
  CERTIFICATE_UNTRUSTED: {
    incoming: "Not connected: the mail server's certificate is not trusted.",
    outgoing: "Can't send: the outgoing mail server's certificate is not trusted.",
  },
  // Connection security None for a server that is not this computer (CASA 4.1.2).
  PLAINTEXT_NOT_ALLOWED: {
    incoming: 'Not connected: this account is set to connect without encryption.',
    outgoing: "Can't send: the outgoing mail server is set to connect without encryption.",
  },
} as const;

export function ConnectionSecurityBanner({ onFix }: { onFix: () => void }) {
  const issue = useEmailStore((s) => s.connectionSecurityIssue);
  const smtpIssue = useEmailStore((s) => s.smtpSecurityIssue);
  const incomingCode = useEmailStore((s) => s.connectionSecurityCode) ?? 'STARTTLS_UNAVAILABLE';
  const outgoingCode = useEmailStore((s) => s.smtpSecurityCode) ?? 'STARTTLS_UNAVAILABLE';
  const connected = useEmailStore((s) => s.connected);
  const [dismissed, setDismissed] = useState(false);

  // The incoming refusal only describes the account while it is not connected.
  const incoming = issue && !connected ? issue : null;

  // A new refusal (or a cleared one) shows the banner again next time.
  useEffect(() => { setDismissed(false); }, [incoming, smtpIssue]);

  if ((!incoming && !smtpIssue) || dismissed) return null;

  return (
    <BannerBar
      tone="danger"
      icon={<ShieldAlert className="h-4 w-4" />}
      dismissTitle={incoming
        ? 'Dismiss (account stays unsynced until it can connect securely)'
        : 'Dismiss (mail stays in the Outbox until it can be sent securely)'}
      onDismiss={() => setDismissed(true)}
      actions={
        <button
          onClick={onFix}
          className="flex items-center gap-1.5 px-2.5 py-1 rounded-md hover:bg-destructive/15 font-medium transition-colors flex-shrink-0"
        >
          <Settings className="h-3.5 w-3.5" />
          Account settings
        </button>
      }
    >
      {incoming ? (
        <>
          <span className="font-semibold">{HEADLINES[incomingCode].incoming}</span>{' '}
          <span className="opacity-90">{incoming} Your existing mail is still available.</span>
          {smtpIssue && <span className="opacity-90"> {outgoingCode === incomingCode ? 'Sending is refused the same way.' : smtpIssue}</span>}
        </>
      ) : (
        <>
          <span className="font-semibold">{HEADLINES[outgoingCode].outgoing}</span>{' '}
          <span className="opacity-90">{smtpIssue} Your messages wait in the Outbox until it can.</span>
        </>
      )}
    </BannerBar>
  );
}
