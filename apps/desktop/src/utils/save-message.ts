import { FAILURE_CODES } from '@sarvinbox/core/user-facing-error';

import { requestConfirm } from '../store/confirm-service';

/** For a call that never reached main; every other failure arrives with its own sentence. */
const SAVE_FAILED_MESSAGE = 'The message could not be saved. Try again.';

/**
 * "Download message": main fetches the original from the mail server, checks
 * the files inside, asks where to put it and writes the .eml. A failure is said
 * out loud, with a way to try again: a save that quietly does nothing is found
 * out only when the copy is needed.
 */
export async function saveMessage(emailId: string, accountId?: string | null): Promise<void> {
  for (;;) {
    let error = SAVE_FAILED_MESSAGE;
    try {
      const result = await window.electronAPI.emails.saveMessage(emailId, accountId ?? undefined);
      if (result.success || result.code === FAILURE_CODES.CANCELLED) return;
      error = result.error || error;
    } catch {
      // The call itself failed: the fixed sentence.
    }
    const again = await requestConfirm({
      title: 'Message not saved',
      message: error,
      confirmLabel: 'Try again',
      cancelLabel: 'Close',
      destructive: false,
    });
    if (!again) return;
  }
}
