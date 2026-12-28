import { answersAnotherDomain, askedForElsewhere, senderAddressOf, type AnsweredMessage } from '@sarvinbox/core/reply-address';
import { CornerUpRight } from 'lucide-react';

import { readRecipientText } from '../utils/recipient-text';

/**
 * Says that a reply goes where the message asks (Reply-To) and not to its sender.
 * Whoever wrote the message chose that address, so the user reads it before
 * sending, in a box they opened as in one the AI drafted. Worked out from the To
 * field as it stands: it goes when the user takes the address out.
 */
export function ReplyAddressNotice({ message, to }: { message: AnsweredMessage; to: string }) {
  const recipients = readRecipientText(to).recipients.map((person) => person.address);
  const elsewhere = askedForElsewhere(message, recipients);
  if (elsewhere.length === 0) return null;
  const warn = answersAnotherDomain(message, elsewhere);
  const sender = senderAddressOf(message);
  const alsoToSender = recipients.some((address) => address.toLowerCase() === sender.toLowerCase());
  return (
    <div
      role="note"
      className={`flex items-start gap-2 px-3 py-2 border-b text-xs break-words ${warn
        ? 'bg-amber-500/10 border-amber-500/30 text-amber-800 dark:text-amber-300'
        : 'bg-muted/20 border-border text-muted-foreground'}`}
    >
      <CornerUpRight className="h-3.5 w-3.5 flex-shrink-0 mt-px" />
      <span className="min-w-0 flex-1">
        This reply goes to <span className="font-semibold">{elsewhere.join(', ')}</span>, because the message asks for
        answers there.{!alsoToSender && ` It does not go to the sender, ${sender}.`}
      </span>
    </div>
  );
}
