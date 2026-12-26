import type { MeetingLink } from '@sarvinbox/core/meeting-link';
import { Video } from 'lucide-react';

import { openExternalLink } from '../../utils/open-external';

/**
 * Joins an online meeting in the browser. The link was written by whoever sent
 * the invitation, so it goes through main's external-link gate, which names the
 * site before it opens.
 */
export function JoinMeetingButton({ link }: { link: MeetingLink }) {
  return <div className="flex flex-wrap items-center gap-2">
    <button type="button" aria-label={`Join ${link.service} meeting`} onClick={() => { openExternalLink(link.url); }} className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2"><Video aria-hidden="true" className="h-4 w-4" />Join</button>
    <span aria-hidden="true" className="text-xs text-muted-foreground">{link.service}</span>
  </div>;
}
