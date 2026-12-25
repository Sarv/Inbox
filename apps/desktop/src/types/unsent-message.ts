import type { SendFollowUpRequest } from '@sarvinbox/core';

import type { LocalCalendarAvailability } from './local-calendar';

/** One message being written, as its composer holds it: the journal's entry (compose-journal.ts). */
export interface UnsentMessage {
  /** The composer that writes it; Undo and a restore go on with the same one. */
  composeId: string;
  /** Grows with every change, so a draft save clears only what it saved. */
  rev: number;
  mode: 'new' | 'reply' | 'replyAll' | 'forward';
  /** Written in the box under a message, not in the popup window. */
  inline?: boolean;
  to: string;
  cc: string;
  bcc: string;
  subject: string;
  htmlBody: string;
  /** Names and sizes only, never the bytes. */
  attachments: { filename: string; size: number }[];
  /** Pasted pictures were too large to keep. */
  picturesLeftOut?: boolean;
  accountId?: string;
  /** The chosen send-as address. */
  from?: string;
  /** The message being answered or passed on, by its local id. */
  sourceEmailId?: string;
  threadId?: string;
  /** The saved draft this text is newer than. */
  draftMessageId?: string;
  encrypt?: boolean;
  /** Signed or not, as chosen; left out when nobody chose. */
  sign?: boolean;
  readReceipt?: boolean;
  followUp?: SendFollowUpRequest;
  calendarAvailability?: LocalCalendarAvailability;
}

/** What the list of unsent messages shows before one is opened. An encrypted one says nothing of itself. */
export interface UnsentMessageSummary {
  composeId: string;
  mode: UnsentMessage['mode'];
  accountId?: string;
  savedAt: number;
  encrypted: boolean;
  subject?: string;
  to?: string;
}

/** An opened entry, with the saved draft its files can be loaded from. */
export interface OpenedUnsentMessage extends UnsentMessage {
  savedDraft?: {
    id: string;
    hasAttachments?: boolean;
    attachmentNames?: string | null;
    attachmentSizes?: string | null;
    pgpStatus?: 'encrypted' | 'signed' | null;
  };
}
