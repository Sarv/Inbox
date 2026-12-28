import { ShieldAlert } from 'lucide-react';

import { holdsSuspectedSpam, type EmailThread } from '../../utils/thread-utils';
import { Tooltip } from '../Tooltip';

const NAME = 'Suspected spam';

/**
 * Says in the list what the open mail says in its warning: the spam filter
 * marked this mail, and it stays here because the user had it in hand already.
 * Nothing for mail that is in Spam, or that the user called "Not spam".
 */
export function SuspectedSpamMark({ thread }: { thread: Pick<EmailThread, 'emails' | 'folders'> }) {
  if (!holdsSuspectedSpam(thread)) return null;
  return (
    <Tooltip content={`${NAME}. Open the mail to see why.`} delayMs={40}>
      <span role="img" aria-label={NAME} className="inline-flex flex-shrink-0 items-center text-amber-600 dark:text-amber-400">
        <ShieldAlert className="h-4 w-4" aria-hidden="true" />
      </span>
    </Tooltip>
  );
}
