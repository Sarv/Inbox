import { escapeHtml } from '@sarvinbox/core/html-escape';

import type { AttachmentFile } from '../components/useCompose';
import { showActionNotice } from '../store/action-notice';
import type { LocalCalendarAvailability } from '../types/local-calendar';

import { loadEmailAttachments, type AttachmentSource } from './compose-attachments';
import { openEncryptedMessage } from './encrypted-message';
import { withStoredNames } from './recipient-text';
import { sanitizeSignatureHtml } from './signatures';

/** Plain text as editor paragraphs, one per line — an empty line keeps its
 *  height. Escaped: `<bob@x.com>` is text, not a tag that vanishes. */
export const textToParagraphsHtml = (text: string): string =>
  text
    .split(/\r?\n/)
    .map((line) => `<p>${escapeHtml(line) || '&nbsp;'}</p>`)
    .join('');

/** Saved draft HTML as the editor may show it. The pictures of a quoted sender stay in it: the editor does not load them (`composer-image.ts`). */
export const savedDraftHtml = (html: string): string => sanitizeSignatureHtml(html);

/**
 * A plain draft row's body for the editor. The HTML the user wrote when the row
 * has it — its text part has lost the formatting, links and lists, and the next
 * save would write that loss over the good copy. A text draft's raw body can be
 * the whole message source, so only an HTML row's raw body is ever used as HTML.
 */
function plainDraftHtml(draft: SavedDraftRow): string {
  const { contentType, cleanBody } = draft;
  const html = draft.rawBody || draft.htmlBody;
  if (html && contentType && contentType !== 'text') return savedDraftHtml(html);
  if (cleanBody) return textToParagraphsHtml(cleanBody);
  // A row from before the type was kept: its HTML is all there is.
  return html && !contentType ? savedDraftHtml(html) : '';
}

/** A saved draft row, as the thread view and `drafts.findForThread` hand it over. */
export interface SavedDraftRow extends AttachmentSource {
  /** MIME Message-ID, distinct from the local email row id. */
  messageId?: string | null;
  message_id?: string | null;
  cleanBody?: string | null;
  rawBody?: string | null;
  htmlBody?: string | null;
  /** Which of the two bodies is the draft as written. */
  contentType?: string | null;
  pgpStatus?: 'encrypted' | 'signed' | null;
}

type DraftPeople = Partial<Record<'toAddress' | 'toNames' | 'ccAddress' | 'ccNames' | 'bccAddress' | 'bccNames', string | null>>;

/** Whom a saved draft goes to, with the names they were written with (one synced from the server keeps those apart); `otherwiseTo` when it names nobody in To. */
export const savedDraftRecipients = (draft: DraftPeople, otherwiseTo = ''): { to: string; cc: string; bcc: string } => ({
  to: withStoredNames(draft.toAddress, draft.toNames) || otherwiseTo,
  cc: withStoredNames(draft.ccAddress, draft.ccNames),
  bcc: withStoredNames(draft.bccAddress, draft.bccNames),
});

/** What a composer reopens a saved draft with. */
export interface SavedDraftContent {
  htmlContent: string;
  attachments: AttachmentFile[];
  /** Saved encrypted: the composer reopens with encryption on, so it stays encrypted. */
  pgpEncrypted: boolean;
  /** App-local scheduling proof; never part of the saved email body or MIME. */
  calendarAvailability?: LocalCalendarAvailability;
}

async function openEncryptedDraft(draft: SavedDraftRow): Promise<SavedDraftContent | null> {
  const opened = await openEncryptedMessage(draft);
  if (!opened.ok) return null;
  return {
    htmlContent: opened.contentType === 'html' ? savedDraftHtml(opened.body) : textToParagraphsHtml(opened.body),
    attachments: opened.files,
    pgpEncrypted: true,
  };
}

/**
 * A saved draft's body and files for the composer. An encrypted draft's row
 * holds only a placeholder, so it is decrypted by the main process instead;
 * null when that fails (no key, a locked key) — opening the placeholder as the
 * draft would let the next autosave overwrite the real one with it.
 */
export async function savedDraftContent(draft: SavedDraftRow): Promise<SavedDraftContent | null> {
  const getAvailability = window.electronAPI?.drafts?.getCalendarAvailability;
  const messageId = [draft.messageId, draft.message_id].find(value => typeof value === 'string' && value.trim().length > 0);
  let calendarAvailability: LocalCalendarAvailability | undefined;
  // Older bridge/test contexts and legacy rows have no app-local metadata API
  // or canonical Message-ID. Never substitute the unrelated local row id.
  if (getAvailability && messageId) {
    try {
      const result = await getAvailability(messageId, draft.accountId);
      if (!result?.success) throw new Error('Saved calendar check unavailable');
      calendarAvailability = result.data;
    } catch {
      showActionNotice('Could not load this draft’s saved calendar check. The draft was not opened. Please try again.');
      return null;
    }
  }
  const content = draft.pgpStatus === 'encrypted' ? await openEncryptedDraft(draft) : {
    htmlContent: plainDraftHtml(draft),
    attachments: await loadEmailAttachments(draft),
    pgpEncrypted: false,
  };
  if (!content) return null;
  return { ...content, ...(calendarAvailability ? { calendarAvailability } : {}) };
}
