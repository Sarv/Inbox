import { failureCause } from '@sarvinbox/core/error-diagnostic';
import { createLogger } from '@sarvinbox/core/logger';

const log = createLogger('Compose');

/**
 * A send main did not make over an attachment (its `code: 'attachment'`): the
 * user said Cancel to main's question about a file (a program, or one whose
 * contents don't match its type), or an attachment carried no file content.
 * Nothing was queued, and the composer comes back with the message. Its
 * message is a plain note from main, shown as written: the user's own choice
 * is not a failure.
 */
export class AttachmentNotSentError extends Error {
  constructor(note: string) {
    super(note);
    this.name = 'AttachmentNotSentError';
  }
}

/**
 * Log a failed email send and surface it to the user via an alert. Shared by
 * every compose surface (new compose, inline reply, inline forward) so the
 * message and logging stay consistent. An {@link AttachmentNotSentError} is
 * not a failure: its note is shown as written.
 *
 * The log line names the KIND of failure only: a send's error text (the mail
 * server's reply, such as "550 <bob@…>: no such user") can quote the
 * recipients, and the renderer's errors reach app.log. The user still sees the
 * full text in the dialog.
 */
export const reportSendFailure = (error: unknown): void => {
  if (error instanceof AttachmentNotSentError) {
    log.info('Not sent: an attachment was declined or unreadable');
    alert(error.message);
    return;
  }
  log.error(`Failed to send email (${failureCause(error)})`);
  // NEVER dereference the rejection value directly: an IPC `Promise.reject(null)`
  // made `(error as Error).message` throw a TypeError from inside this handler,
  // which escaped the compose catch and showed the user NO dialog at all — a send
  // that failed silently. Fall back to the stringified value, then a generic
  // reason, so there is always something on screen.
  const reason = (error as Error | null | undefined)?.message
    || (typeof error === 'string' ? error : '')
    || 'Unknown error';
  alert(`Failed to send email: ${reason}`);
};
