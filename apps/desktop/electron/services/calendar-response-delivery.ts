/**
 * What became of the user's answer to a meeting (accept, maybe, decline).
 *
 * The answer is an email. It counts once the mail server took it, however much
 * later that is and whoever sent it (the click, a retry from the Outbox, a
 * restart), so it is recorded where every send passes: `sendEmailFromMain`.
 * Until then it is only a row in the account's Outbox, and what the user is
 * told is read from that row: a discarded answer is one nobody will ever get.
 */
import { accountLogLabel, createLogger, errorDiagnostic, type SendEmailOptions } from '@sarvinbox/core';

import type { LocalCalendarInvitationResponse, LocalCalendarUnsentResponse } from '../../src/types/calendar-invitations';
import { getMainWindow, getStorageFor } from '../shared';

import { getLocalCalendarInvitationService, type UnsentAnswer, type UnsentAnswers } from './local-calendar-invitations';

const log = createLogger('calendar');

/** Tells the window to read the calendar again. */
export function notifyCalendarChanged(): void {
  try { getMainWindow()?.webContents.send('calendar:changed'); } catch { /* Saved already: a closed window reads it when it opens. */ }
}

/**
 * Records an answer the mail server just accepted, once. Never throws: the mail
 * is out, and a failure reported here would send it again.
 */
export function recordResponseDelivered(accountId: string, response: NonNullable<SendEmailOptions['calendarInvitationResponse']>): void {
  try {
    if (getLocalCalendarInvitationService().recordDeliveredResponse({ accountId, invitationId: response.invitationId, deliveryToken: response.deliveryToken })) notifyCalendarChanged();
  } catch (error) {
    log.warn('A meeting answer was sent but could not be saved on the calendar', accountLogLabel(accountId), errorDiagnostic(error));
  }
}

type OutboxState = Map<string, 'waiting' | 'failed'> | 'unreadable';

/** The meeting answers in one account's Outbox, by delivery token. */
async function answersInOutbox(accountId: string): Promise<OutboxState> {
  try {
    const storage = getStorageFor(accountId);
    // Not open is not empty: the answer may well be in it.
    if (!storage) return 'unreadable';
    const states = new Map<string, 'waiting' | 'failed'>();
    for (const row of await storage.getAllSends()) {
      const token = (row.payload as SendEmailOptions | null)?.calendarInvitationResponse?.deliveryToken;
      // Accepted by the server already: only its copy in Sent is owed.
      if (token && !row.smtpAccepted) states.set(token, row.status === 'failed' ? 'failed' : 'waiting');
    }
    return states;
  } catch (error) {
    log.warn('The Outbox could not be read for meeting answers', accountLogLabel(accountId), errorDiagnostic(error));
    return 'unreadable';
  }
}

type Answered = UnsentAnswers & { accountId: string; answerBeforeChange?: LocalCalendarInvitationResponse };

/**
 * The same values for the window: an answer still on its way says where it is,
 * and one the user took out of the Outbox is not mentioned at all, not even
 * when the organizer changed the time since: nobody was given it.
 */
export async function withUnsentResponses<T extends Answered>(values: T[]): Promise<Array<Omit<T, keyof UnsentAnswers> & { unsentResponse?: LocalCalendarUnsentResponse }>> {
  const outboxes = new Map<string, OutboxState>();
  for (const { accountId, unsentAnswer, unsentBeforeChange } of values) if ((unsentAnswer ?? unsentBeforeChange) && !outboxes.has(accountId)) outboxes.set(accountId, await answersInOutbox(accountId));
  const inOutbox = (accountId: string, answer: UnsentAnswer | undefined): LocalCalendarUnsentResponse | undefined => {
    const outbox = answer && outboxes.get(accountId);
    const state = outbox === 'unreadable' ? 'unknown' as const : outbox?.get(answer!.deliveryToken);
    return state && { response: answer!.response, state };
  };
  return values.map(({ unsentAnswer, unsentBeforeChange, ...value }) => {
    const unsentResponse = inOutbox(value.accountId, unsentAnswer);
    const before = inOutbox(value.accountId, unsentBeforeChange);
    return { ...value, ...(before ? { answerBeforeChange: before.response } : {}), ...(unsentResponse ? { unsentResponse } : {}) };
  });
}
