import type { AttachmentFile } from '../components/useCompose';
import { leaveSavedDraftAlone } from '../hooks/useDraftAutosave';
import { useEmailStore } from '../store/email-store';
import type { OpenedUnsentMessage } from '../types/unsent-message';

import { loadEmailAttachments, nameOfAttachment } from './compose-attachments';
import { openEncryptedMessage, withOpenedBody } from './encrypted-message';
import { composeForwardDraft, toForwardSource, type ForwardSource } from './forward-quote';
import { openMailScreen } from './open-mail-screen';
import { savedDraftContent, savedDraftHtml } from './saved-draft-content';

/** The message it answers or passes on, from its own mailbox; null when it is not there any more. */
async function sourceOf({ sourceEmailId, threadId, accountId }: OpenedUnsentMessage): Promise<(ForwardSource & { threadId?: string }) | null> {
  if (!sourceEmailId) return null;
  const whole = await window.electronAPI.emails.fetchBody(sourceEmailId, accountId).catch(() => null);
  // Not connected yet: the stored row still says which conversation it is.
  const row = whole?.success && whole.data ? whole.data
    : threadId ? (await window.electronAPI.emails.getThread(threadId, accountId).catch(() => null))?.data
      ?.find((email: { id: string }) => email.id === sourceEmailId) : null;
  // The reply box needs the row whole (its Message-ID, its conversation).
  return row ? { ...row, ...toForwardSource(row), accountId } : null;
}

/** `source` with its real text: the row of an encrypted message holds a placeholder. Null when it does not open. */
async function readable(source: ForwardSource): Promise<ForwardSource | null> {
  if (source.pgpStatus !== 'encrypted') return source;
  const opened = await openEncryptedMessage(source);
  return opened.ok ? withOpenedBody(source, opened) : null;
}

/** The files it had, from its saved draft and from the forwarded message; `missing` names those neither still has. */
async function filesOf(message: OpenedUnsentMessage, source: ForwardSource | null): Promise<{ files: AttachmentFile[]; missing: string[] }> {
  const { savedDraft, accountId, mode } = message;
  const files: AttachmentFile[] = [];
  const missing: string[] = [];
  if (message.attachments.length === 0) return { files, missing };
  const found = [
    ...(!savedDraft ? [] : savedDraft.pgpStatus === 'encrypted'
      ? (await savedDraftContent({ ...savedDraft, accountId }))?.attachments ?? []
      : await loadEmailAttachments({ ...savedDraft, accountId })),
    ...(source && mode === 'forward' ? await loadEmailAttachments(source) : []),
  ];
  for (const { filename, size } of message.attachments) {
    const at = found.findIndex((file) => nameOfAttachment(file) === filename && file.size === size);
    if (at >= 0) files.push(...found.splice(at, 1));
    else missing.push(filename);
  }
  return { files, missing };
}

/**
 * Open a message kept while it was being written, as it was left: in the box
 * under its message or in the popup, from the account it was written in. The
 * journal keeps it until the reopened composer saved, sent or discarded it.
 *
 * Returns what could not be brought back, one sentence each.
 */
export async function restoreUnsentMessage(message: OpenedUnsentMessage): Promise<string[]> {
  const source = await sourceOf(message);
  const { files, missing } = await filesOf(message, source);
  const complete = missing.length === 0 && !message.picturesLeftOut;
  if (!complete) leaveSavedDraftAlone(message.composeId);
  const html = savedDraftHtml(message.htmlBody);
  const draft = {
    to: message.to, cc: message.cc, bcc: message.bcc, subject: message.subject,
    htmlContent: html,
    attachments: files,
    replyToEmail: source, mode: message.mode, isInline: false,
    composeId: message.composeId,
    // Less than the saved draft holds: kept beside it, not written over it.
    draftMessageId: complete ? message.draftMessageId : undefined,
    threadId: message.threadId, accountId: message.accountId, from: message.from,
    unsaved: true,
    pgpChoice: { encrypt: message.encrypt, sign: message.sign },
    pgpEncrypted: message.encrypt, readReceipt: message.readReceipt, followUp: message.followUp,
    calendarAvailability: message.calendarAvailability,
  };
  const notes: string[] = [];
  const store = useEmailStore.getState();
  if (message.inline && source) {
    openMailScreen(() => {
      store.openThread(source.id, source.threadId ?? source.id, message.accountId);
      store.reopenMessage({ ...draft, isInline: true });
    });
  } else if (message.mode === 'forward' || !source) {
    // As a draft from Drafts opens: a message of its own, the original under the note.
    const original = source && await readable(source);
    if (source && !original) notes.push('The encrypted message you were forwarding could not be opened, so it is not included.');
    store.reopenMessage({
      ...draft,
      htmlContent: original ? savedDraftHtml(composeForwardDraft(original, html)) : html,
      mode: 'new', replyToEmail: undefined,
      // Its words are in the message now: they go on encrypted unless the user says otherwise.
      pgpEncrypted: message.encrypt || source?.pgpStatus === 'encrypted',
    });
  } else {
    store.reopenMessage(draft);
  }

  return [
    ...notes,
    ...(message.sourceEmailId && !source
      ? [message.mode === 'forward' ? 'The message you were forwarding could not be found, so it is not included.' : 'The message you were answering could not be found. This opened as a new message.'] : []),
    ...(message.picturesLeftOut
      ? [`The pictures in this message were too large to keep.${message.draftMessageId ? ' They are still in its saved draft.' : ''}`] : []),
    ...(missing.length > 0 ? [`Attach again before you send: ${missing.join(', ')}.`] : []),
  ];
}
