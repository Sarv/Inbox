import { requestConfirm } from '../store/confirm-service';

import { checkAttachmentBeforeSend, type OutgoingForAttachmentCheck } from './attachment-reminder';
import { readRecipientText, recipientEntries } from './recipient-text';

/** A recipient field: its chips, and the text still in its box. */
export interface RecipientField {
  chips: string;
  typed: string;
}

export interface MessageToCheck {
  to: RecipientField;
  cc: RecipientField;
  bcc: RecipientField;
  /** The user's own text. */
  text: string;
  html: string;
  fileCount: number;
  /** A forward is worth sending without a word of one's own. */
  isForward?: boolean;
}

export interface SendProblem {
  /** What the user reads: beside the message, and on a Send button that is off. */
  text: string;
  /** Where the cursor goes: the field to correct, or the text. */
  field: 'to' | 'cc' | 'bcc' | 'text';
  /** Something was written that cannot be sent to. Send stays on, and says which when it is pressed. */
  wrong: boolean;
}

/** The part of a recipient field that no mail server would take, or null. */
function wrongPartOf({ chips, typed }: RecipientField): string | null {
  for (const entry of recipientEntries(chips)) {
    const { recipients, rest } = readRecipientText(entry);
    if (rest || recipients.length !== 1) return entry;
  }
  return readRecipientText(typed).rest || null;
}

const isEmpty = ({ chips, typed }: RecipientField): boolean => !chips.trim() && !typed.trim();

/**
 * Why this message cannot be sent as it is, or null. The one rule for the Send
 * button, its menu and Cmd/Ctrl+Enter, in every composer: each had its own, so a
 * mail to `broken@` closed the box and died in the Outbox, a mail with only a Cc
 * could not be sent, and the key sent an empty reply the button refused.
 */
export function findSendProblem(message: MessageToCheck): SendProblem | null {
  const fields = ['to', 'cc', 'bcc'] as const;
  for (const field of fields) {
    const wrong = wrongPartOf(message[field]);
    if (wrong) return { text: `\u201c${wrong}\u201d is not an email address. Correct it or take it out.`, field, wrong: true };
  }
  if (fields.every((field) => isEmpty(message[field]))) return { text: 'Add a recipient first.', field: 'to', wrong: false };
  const empty = !message.text.trim() && !/<img\b/i.test(message.html) && message.fileCount === 0;
  if (empty && !message.isForward) return { text: 'Write something or attach a file first.', field: 'text', wrong: false };
  return null;
}

const MEGABYTE = 1024 * 1024;
/** What the big mail services take, measured as the file travels: a third larger than it is on disk. */
export const LARGE_MESSAGE_BYTES = 25 * MEGABYTE;

export interface SendQuestions extends Omit<OutgoingForAttachmentCheck, 'attachmentCount'> {
  attachments: ReadonlyArray<{ size: number }>;
  /** The message passes on words that came encrypted, it would go in the clear, and the user never said so. */
  exposesEncrypted: boolean;
}

/** What the user is asked before a message goes, while the composer still holds it. False: they went back to it. */
export async function askBeforeSend({ attachments, exposesEncrypted, ...mail }: SendQuestions): Promise<boolean> {
  if (exposesEncrypted && !(await requestConfirm({
    title: 'Send without encryption?',
    message: 'This message quotes one that came encrypted. Sent like this, everyone who handles it on the way can read that text too.',
    confirmLabel: 'Send without encryption',
    cancelLabel: 'Go back',
    destructive: false,
  }))) return false;

  const travelling = attachments.reduce((total, { size }) => total + (size || 0), 0) * 4 / 3;
  if (travelling > LARGE_MESSAGE_BYTES && !(await requestConfirm({
    title: 'Send a very large message?',
    message: `With its files this message is about ${Math.round(travelling / MEGABYTE)} MB. Many mail servers refuse more than 25 MB, and Sarv Inbox may stop responding for a while as it sends it.`,
    confirmLabel: 'Send anyway',
    cancelLabel: 'Go back',
    destructive: false,
  }))) return false;

  return checkAttachmentBeforeSend({ ...mail, attachmentCount: attachments.length });
}
