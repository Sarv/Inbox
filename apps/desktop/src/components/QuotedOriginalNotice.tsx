import { PGP_FAILURE_MESSAGE } from '@sarvinbox/core/pgp-failure';
import { Loader2 } from 'lucide-react';

import type { QuotedOriginal } from '../hooks/useQuotedOriginal';

import { PGP_FAILURE_HINT } from './email-detail/pgp-view-model';
import { PgpNotice, PgpUnlockPrompt } from './PgpUnlockPrompt';

/**
 * An encrypted message under a reply or a forward that is not open yet, or does
 * not open. A forward without it would be a mail that says nothing, so it is not
 * sent; an answer can go without it, and the user reads that it does.
 */
export function QuotedOriginalNotice({ quoted: { status, reopen }, forward }: {
  quoted: Pick<QuotedOriginal<unknown>, 'status' | 'reopen'>;
  forward: boolean;
}) {
  if (status === 'ready') return null;
  if (status === 'opening') {
    return (
      <div role="status" className="flex items-center gap-2 border-b border-border px-4 py-2 text-xs text-muted-foreground">
        <Loader2 className="h-3.5 w-3.5 animate-spin" />
        Opening the encrypted message…
      </div>
    );
  }
  return (
    <div className="border-b border-border px-4 py-2" data-quoted-original={status}>
      {status === 'locked' ? (
        <PgpUnlockPrompt
          detail={forward
            ? 'The message you are forwarding is encrypted. Unlock your key to include its text and files.'
            : 'The message you are answering is encrypted. Unlock your key to quote it, or send your answer without it.'}
          recheck={reopen}
          autoFocus={false}
        />
      ) : (
        <PgpNotice
          title={forward ? 'This message cannot be forwarded yet' : 'Your answer goes without the original message'}
          detail={PGP_FAILURE_MESSAGE}
          hint={PGP_FAILURE_HINT}
        >
          <button type="button" onClick={() => void reopen()} className="mt-3 h-8 rounded-md border border-border px-3 text-sm hover:bg-accent">
            Try again
          </button>
        </PgpNotice>
      )}
    </div>
  );
}
