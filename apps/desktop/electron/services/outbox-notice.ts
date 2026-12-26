import { createLogger, failureCause } from '@sarvinbox/core';
import { Notification } from 'electron';

import { getMainWindow } from '../shared';
import { restoreAndFocusWindow } from '../utils/window-focus';

import { notificationShouldBeSilent } from './notification-service';

const logger = createLogger('outbox-notice');

/** The notice for a send the Outbox gave up on: fixed words, nothing from the message. */
export const SEND_GIVEN_UP_NOTICE = {
  title: 'A message was not sent',
  body: 'Sarv Inbox has stopped trying to send it. Open the Outbox to see why and try again.',
};

/** The notice for a waiting message that went out, but not to everybody on it. */
export const SEND_PARTLY_REFUSED_NOTICE = {
  title: 'A message did not reach everyone',
  body: 'The server refused some of its recipients. Open the Outbox to see who did not get it.',
};

/** The notice for a message the server got and never confirmed: only the user may send it again. */
export const SEND_MAYBE_SENT_NOTICE = {
  title: 'A message may already have been sent',
  body: 'The mail server did not confirm it. Open the Outbox to send it again or remove it.',
};

/**
 * Tell the user, through the system, that a waiting message was given up on.
 * Nobody is looking at a send that was scheduled or being retried, and until
 * now its only trace was a count beside the Outbox.
 */
export const notifySendGivenUp = (): void => showNotice(SEND_GIVEN_UP_NOTICE);

/** The same for one the server took for some of its recipients only. */
export const notifySendPartlyRefused = (): void => showNotice(SEND_PARTLY_REFUSED_NOTICE);

/** The same for one that may have reached them: the server has it and did not confirm it. */
export const notifySendMaybeSent = (): void => showNotice(SEND_MAYBE_SENT_NOTICE);

/** Never throws: a notice that cannot be shown must not disturb the queue. */
function showNotice(text: { title: string; body: string }): void {
  try {
    if (!Notification.isSupported()) return;
    const notice = new Notification({ ...text, silent: notificationShouldBeSilent() });
    notice.on('click', () => restoreAndFocusWindow(getMainWindow()));
    notice.show();
  } catch (error) {
    logger.warn(`[Outbox] Could not show the notice for a message that was not sent (${failureCause(error)})`);
  }
}
