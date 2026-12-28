import type { EmailRecord } from '@sarvinbox/core';
import { errorDiagnostic } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

import { needsAttachmentMetadata } from '../utils/attachment-metadata';
import { toForwardSource } from '../utils/forward-quote';
import { toReplySource } from '../utils/reply-source';

import { clearActionNotice, showActionNotice } from './action-notice';
import { useEmailStore } from './email-store';

const log = createLogger('PopupAnswer');

/** How long a message may load before the user is told that it does. */
const SLOW_LOAD_MS = 500;
export const LOADING_WHOLE_MESSAGE = 'Loading the whole message…';
export const WHOLE_MESSAGE_FAILED = 'The whole message could not be loaded, so nothing was opened. Check your connection and try again.';

/** The press whose answer still counts: a newer one replaces it. */
let latestRequest = 0;

/**
 * Open a reply or a forward of `email` in its own window, with the whole
 * message and from the account the message is in.
 *
 * A row of the list has a preview of the text and no files. A forward built
 * from one went out with the first lines and without the contract the user
 * meant to send, so what is missing is loaded first, and when it cannot be
 * loaded nothing opens.
 */
export async function openAnswerPopup(mode: 'reply' | 'replyAll' | 'forward', email: EmailRecord): Promise<void> {
  const request = ++latestRequest;
  const before = useEmailStore.getState();
  // A conversation's rows may not say whose they are; the store knows.
  const accountId = email.accountId ?? before._accountIdFor(email.id) ?? before.activeAccountId ?? undefined;
  const open = (whole: EmailRecord) => {
    const own = { ...whole, accountId };
    useEmailStore.getState().openCompose(mode, mode === 'forward' ? toForwardSource(own) : toReplySource(own));
  };
  // Only a forward carries the files on, so only a forward waits for their names.
  if (email.rawBody && (mode !== 'forward' || !needsAttachmentMetadata(email))) { open(email); return; }

  let told = false;
  const slow = setTimeout(() => { told = true; showActionNotice(LOADING_WHOLE_MESSAGE); }, SLOW_LOAD_MS);
  let whole: EmailRecord | undefined;
  try {
    const result = await window.electronAPI.emails.fetchBody(email.id, accountId);
    if (result.success && result.data) whole = { ...email, ...result.data };
    else log.warn(`The message was not loaded for a ${mode}${result.code ? ` (${result.code})` : ''}`);
  } catch (error) {
    log.warn(`The message was not loaded for a ${mode}`, errorDiagnostic(error));
  } finally {
    clearTimeout(slow);
  }

  // The user has moved on: opened another mail, another composer, or pressed again.
  const now = useEmailStore.getState();
  const movedOn = request !== latestRequest || now.compose !== before.compose
    || now.selectedEmailId !== before.selectedEmailId || now.highlightedEmailId !== before.highlightedEmailId;
  if (movedOn) return;
  if (!whole) { showActionNotice(WHOLE_MESSAGE_FAILED); return; }
  if (told) clearActionNotice();
  open(whole);
}
