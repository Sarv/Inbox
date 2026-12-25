import type { AttachmentFile } from '../components/useCompose';

/**
 * The row a send puts into the open conversation at once, before main has
 * written its own Sent copy (compose-slice.ts `sendEmail`). It exists in this
 * window only: main knows neither its row id nor, until the send is in the
 * Outbox, a Message-ID for it.
 */

/** What only such a row carries: the message is written on it as it was sent, so its files are too. */
export interface JustSent {
  /** Gone with the row, when the conversation is read again. Never stored or sent to main. */
  sentFiles?: AttachmentFile[];
}

/** A row id minted for one of those rows. */
export const newOptimisticSentId = (): string => `sent-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;

/** Whether a row is one of those, so nothing about it can be asked of main. */
export const isOptimisticSentId = (id: string | null | undefined): boolean => /^sent-\d+-[a-z0-9]+$/.test(id ?? '');

/** Stands in for the Message-ID until main says what it is. */
export const newPendingMessageId = (): string => `<pending-${Date.now()}@local>`;

/**
 * Whether a Message-ID is that stand-in. It names nothing outside this window:
 * a reply that carries it as In-Reply-To is a conversation of its own at the
 * recipient, so it must never reach a draft or a send.
 */
export const isPendingMessageId = (messageId: string | null | undefined): boolean =>
  /^<?pending-\d+@local>?$/.test((messageId ?? '').trim());
