import { Loader2 } from 'lucide-react';
import { useEffect, useEffectEvent } from 'react';

import type { PgpComposeControls } from '../hooks/usePgpCompose';
import { listed } from '../utils/pgp-compose';

import { PgpNotice } from './PgpUnlockPrompt';

/** One sentence whatever the reason, a lookup that failed or one that has no answer yet (CASA 4.1.4). */
export const PGP_KEYS_NOT_CONFIRMED = 'No encryption key could be confirmed yet for everyone this message goes to.';

/** The same whether they have no key or it could not be found out. */
export const noKeyConfirmedFor = (emails: string[]): string =>
  `No encryption key could be confirmed for ${listed(emails)}. An encrypted message cannot go to them.`;

const CHECKING = 'Checking encryption keys…';
const NOT_SENT = 'Not sent yet';

/**
 * The same wait while the composer is minimized: what its bar says instead of
 * its title, or null. The question needs more room than the bar has, so the
 * composer opens again to ask it (`expand`).
 */
export function useMinimizedSendWait(waiting: PgpComposeControls['waiting'], expand: () => void): string | null {
  const open = useEffectEvent(expand);
  useEffect(() => { if (waiting && waiting !== 'checking') open(); }, [waiting]);
  return waiting && (waiting === 'checking' ? CHECKING : NOT_SENT);
}

/**
 * A pressed Send that waits until it is known whether the message goes out
 * encrypted. It never goes out in the clear because time ran out or a lookup
 * failed: the user is asked, and "Keep waiting" is the answer that happens by
 * itself. Where waiting brings nothing, the answer is to go back to the message.
 */
export function PgpSendWait({ pgp, onKeepWaiting }: {
  pgp: Pick<PgpComposeControls, 'waiting' | 'keepWaiting' | 'cancelSend' | 'sendUnencrypted' | 'state'>;
  /** Puts the cursor back into the message. */
  onKeepWaiting: () => void;
}) {
  if (!pgp.waiting) return null;
  if (pgp.waiting === 'checking') {
    return (
      <div role="status" className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        {CHECKING}
      </div>
    );
  }
  const missing = pgp.waiting === 'missing';
  return (
    <div className="border-b border-border px-4 py-2">
      <PgpNotice title={NOT_SENT} detail={missing ? noKeyConfirmedFor(pgp.state.missing) : PGP_KEYS_NOT_CONFIRMED}>
        <div className="mt-3 flex flex-wrap gap-2">
          <button
            type="button"
            autoFocus
            onClick={() => { (missing ? pgp.cancelSend : pgp.keepWaiting)(); onKeepWaiting(); }}
            className="h-8 rounded-md bg-primary px-3 text-sm font-medium text-primary-foreground"
          >
            {missing ? 'Back to the message' : 'Keep waiting'}
          </button>
          <button type="button" onClick={pgp.sendUnencrypted} className="h-8 rounded-md border border-border px-3 text-sm hover:bg-accent">
            Send without encryption
          </button>
        </div>
      </PgpNotice>
    </div>
  );
}
