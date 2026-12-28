import { isPendingMessageId } from './optimistic-sent';

/** Everything the inline reply box needs from the mail being answered. */
export interface ReplySource {
  id: string;
  /** Real RFC Message-ID — the In-Reply-To, so the reply (and its draft) threads natively. */
  messageId?: string;
  /** Groups the saved draft into this thread (avoids orphaned drafts). */
  threadId?: string;
  /** Owning account — the reply goes out from (and drafts into) it. */
  accountId?: string;
  subject: string;
  fromAddress: string;
  fromName: string | null;
  toAddress: string;
  ccAddress: string | null;
  /** The names of those two, each one comma-joined list (recipient-text.ts `withStoredNames`). */
  toNames?: string | null;
  ccNames?: string | null;
  /** Where the sender asked for answers: every Reply-To address, as an address list. */
  replyTo?: string | null;
  date: number;
  cleanBody: string | null;
  /** The body as it came: HTML, or text when `contentType` says so. */
  rawBody: string | null;
  contentType?: string | null;
  /** 'encrypted' keeps the reply encrypted by default. */
  pgpStatus?: 'encrypted' | 'signed' | null;
}

/**
 * What the draft of a reply names as its parent: the message's Message-ID as it is
 * stored, else its row id. Never the stand-in of a message sent a moment ago
 * (isPendingMessageId): nobody else could tell which message that is.
 */
export function answeredIdOf({ id, messageId }: Pick<ReplySource, 'id' | 'messageId'>): string {
  return messageId && !isPendingMessageId(messageId) ? messageId : id;
}

/**
 * What a reply names as its parent (In-Reply-To): the message's real Message-ID, in
 * the angle brackets the header needs. The row id only when that is all there is.
 */
export function inReplyToOf(message: Pick<ReplySource, 'id' | 'messageId'>): string {
  const answered = answeredIdOf(message);
  return answered === message.id || answered.startsWith('<') ? answered : `<${answered}>`;
}

/**
 * Whether an answer to this message has to stay encrypted: the message is, or any
 * other of the conversation it belongs to. A conversation that was private once
 * must not go on in the clear because one message in it lacks the mark.
 */
export function answersEncryptedConversation(
  answered: { id: string; threadId?: string | null; pgpStatus?: string | null },
  conversation: ReadonlyArray<{ id: string; threadId?: string | null; pgpStatus?: string | null }> | null | undefined,
): boolean {
  if (answered.pgpStatus === 'encrypted') return true;
  const rows = conversation ?? [];
  const isOpen = rows.some((row) => row.id === answered.id || (!!answered.threadId && row.threadId === answered.threadId));
  return isOpen && rows.some((row) => row.pgpStatus === 'encrypted');
}

interface RepliableEmail extends Omit<ReplySource, 'subject' | 'toAddress' | 'messageId' | 'threadId'> {
  subject?: string | null;
  toAddress?: string | null;
  messageId?: string | null;
  threadId?: string | null;
}

/**
 * The one mapping from a mail row to the reply box's input. The message view
 * and the thread list each copied these fields by hand — the way the forward
 * box once lost its attachments — and neither carried the OpenPGP status, so a
 * reply to encrypted mail did not default to encrypted.
 */
export function toReplySource(email: RepliableEmail): ReplySource {
  return {
    id: email.id,
    messageId: email.messageId ?? undefined,
    threadId: email.threadId ?? undefined,
    accountId: email.accountId,
    subject: email.subject || '',
    fromAddress: email.fromAddress,
    fromName: email.fromName,
    toAddress: email.toAddress || '',
    ccAddress: email.ccAddress,
    toNames: email.toNames,
    ccNames: email.ccNames,
    replyTo: email.replyTo,
    date: email.date,
    cleanBody: email.cleanBody,
    rawBody: email.rawBody,
    contentType: email.contentType,
    pgpStatus: email.pgpStatus,
  };
}
