import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { htmlToPlainText } from '@sarvinbox/core/html-text';
import { createLogger } from '@sarvinbox/core/logger';

import type { AttachmentFile } from '../components/useCompose';

import { isOptimisticSentId, type JustSent } from './optimistic-sent';

const logger = createLogger('EncryptedMessage');

/** A stored message that may be encrypted; the row of one holds a placeholder for its text and does not know its files. */
export interface MaybeEncrypted extends JustSent {
  id: string;
  accountId?: string;
  pgpStatus?: string | null;
  rawBody?: string | null;
  contentType?: string | null;
}

export type OpenedMessage =
  | { ok: true; contentType: 'html' | 'text'; body: string; files: AttachmentFile[] }
  | { ok: false; code: 'locked' | 'failed' };

const opening = new Map<string, Promise<OpenedMessage>>();

async function open({ id, accountId, contentType: writtenAs, rawBody, sentFiles }: MaybeEncrypted): Promise<OpenedMessage> {
  // Sent a moment ago: its row has the text as it was written, and main has no
  // row to open. Asked all the same, it said that the message cannot be opened.
  if (isOptimisticSentId(id)) {
    return { ok: true, contentType: writtenAs === 'html' ? 'html' : 'text', body: rawBody ?? '', files: sentFiles ?? [] };
  }
  try {
    const opened = await window.electronAPI.pgp.openDraft(id, accountId);
    if (opened.ok) {
      const { contentType, body, attachments } = opened;
      return { ok: true, contentType, body, files: attachments.map((file) => ({ ...file, type: 'attachment' })) };
    }
    // The code only ('locked' or 'failed'): main already logged the cause.
    logger.warn('An encrypted message could not be opened', { code: opened.code });
    return { ok: false, code: opened.code };
  } catch (error) {
    logger.warn('An encrypted message could not be opened', errorDiagnostic(error));
    return { ok: false, code: 'failed' };
  }
}

/**
 * The text and the files inside an encrypted message, for a composer: a draft
 * written on, or a message being quoted. Never throws. Two callers asking at
 * the same time (the quote and its files) share one opening.
 */
export function openEncryptedMessage(message: MaybeEncrypted): Promise<OpenedMessage> {
  const key = `${message.accountId ?? ''}\u0000${message.id}`;
  const running = opening.get(key) ?? open(message).finally(() => opening.delete(key));
  opening.set(key, running);
  return running;
}

/** `message` with what was inside it in place of the placeholder its row holds. */
export function withOpenedBody<T>(message: T, { contentType, body }: Extract<OpenedMessage, { ok: true }>): T & { contentType: 'html' | 'text'; rawBody: string; cleanBody: string } {
  return { ...message, contentType, rawBody: body, cleanBody: contentType === 'html' ? htmlToPlainText(body) : body };
}

/** What a row says in place of a text only its key can open; main's own words for it are in `cleanBody`. */
const ENCRYPTED_TEXT = 'Encrypted message';
const shownRows = new WeakMap<object, unknown>();

/**
 * A stored message as the reader may show it: an encrypted one without its
 * source.
 *
 * Mail this app sent encrypted keeps its whole source in `rawBody`, for main to
 * open; mail that arrived encrypted holds a placeholder there. Every view that
 * draws, prints, translates or summarises a body reads `rawBody`, so the first
 * kind showed its headers and thousands of characters of PGP text. Nothing in
 * the window needs the source: main opens a message by its id.
 *
 * The same row gives the same object back, so nothing is drawn again for it.
 */
export function withoutEncryptedSource<T extends { id: string; pgpStatus?: string | null; rawBody?: string | null; cleanBody?: string | null }>(message: T): T {
  // One sent a moment ago has its text as it was written, and no source.
  if (message.pgpStatus !== 'encrypted' || !message.rawBody || isOptimisticSentId(message.id)) return message;
  const text = message.cleanBody || ENCRYPTED_TEXT;
  if (message.rawBody === text) return message;
  const known = shownRows.get(message) as T | undefined;
  if (known) return known;
  const shown = { ...message, rawBody: text };
  shownRows.set(message, shown);
  return shown;
}
