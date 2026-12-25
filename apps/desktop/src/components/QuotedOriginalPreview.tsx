import { MoreHorizontal } from 'lucide-react';
import { useMemo, useState } from 'react';

import { useEmailStore } from '../store/email-store';
import { paneAccountOf } from '../utils/pane-account';
import { remoteImageFactsOf } from '../utils/remote-images';

import { SandboxedEmailBody } from './SandboxedEmailBody';
import { IconButton } from './Tooltip';

/** What the preview needs to know about the message being replied to or forwarded. */
type OriginalMessage = Parameters<typeof remoteImageFactsOf>[0];

/**
 * The read-only "Original Message" under a reply or forward being written.
 *
 * It is the original sender's HTML, tracking pixels and all, so its remote
 * images follow the same decision as reading that message
 * (`shouldAutoLoadRemoteImages`, with the message's own account). It used to
 * render with blocking off: opening the composer fetched the pixels in every
 * mode, "Block" included. One component for every composer, so they cannot
 * drift apart again.
 */
export function QuotedOriginalPreview({ html, original, compact = false }: {
  html: string;
  original: OriginalMessage;
  /** In the box under a message: smaller, and long quotes scroll in themselves. */
  compact?: boolean;
}) {
  const paneAccountId = useEmailStore(paneAccountOf);
  const remoteImagesFrom = useMemo(() => remoteImageFactsOf(original, paneAccountId), [original, paneAccountId]);
  return (
    <div className={`flex-shrink-0 border-t border-border bg-muted/20 ${compact ? 'max-h-60 overflow-y-auto' : ''}`}>
      <div className={`${compact ? 'px-3 py-1.5' : 'px-4 py-2'} text-xs text-muted-foreground font-medium border-b border-border bg-muted/30`}>
        Original Message
      </div>
      <SandboxedEmailBody html={html} className={compact ? 'px-3 py-2 text-xs' : 'px-4 py-2 text-sm'} remoteImagesFrom={remoteImagesFrom} />
    </div>
  );
}

/** The same in the box under a message, folded away until the user asks: the message itself stands right above. */
export function QuotedOriginalToggle({ html, original }: { html: string; original: OriginalMessage }) {
  const [shown, setShown] = useState(false);
  return (
    <div className="border-t border-border">
      <div className="px-3 py-1">
        <IconButton
          tooltip={shown ? 'Hide the original message' : 'Show the original message'}
          icon={<MoreHorizontal className="h-4 w-4 text-muted-foreground" />}
          size="xs"
          aria-expanded={shown}
          onClick={() => setShown(!shown)}
        />
      </div>
      {shown && <QuotedOriginalPreview html={html} original={original} compact />}
    </div>
  );
}
