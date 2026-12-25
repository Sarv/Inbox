/**
 * Local calendar IPC handlers.
 *
 * A failure answers with a fixed sentence (`ipcFailure`), never the caught
 * error's message (CASA 6.2.1): an invitation parser quotes the invitation, a
 * database names its tables, the outbox's error can quote the mail server.
 * The calendar services word what the user must fix (a date, a time zone, a
 * changed invitation) as `UserFacingError`s, which are shown as they are.
 */
import { createLogger, errorDiagnostic, FAILURE_CODES, UserFacingError } from '@sarvinbox/core';
import { ipcMain, type IpcMainInvokeEvent } from 'electron';

import type { LocalCalendarInvitation, LocalCalendarInvitationEmailRequest, LocalCalendarInvitationResponseRequest } from '../../src/types/calendar-invitations';
import type { LocalCalendarAPI, LocalCalendar, LocalCalendarEventInput, LocalCalendarPreferences, LocalCalendarAvailabilityRequest, LocalCalendarRange, LocalCalendarSnapshot } from '../../src/types/local-calendar';
import { registryAccountEmail } from '../services/accounts-registry';
import { prepareCalendarFileImport } from '../services/calendar-file-import';
import { getCalendarMailSync } from '../services/calendar-mail-sync';
import { notifyCalendarChanged, withUnsentResponses } from '../services/calendar-response-delivery';
import { getLocalCalendarInvitationService } from '../services/local-calendar-invitations';
import { getLocalCalendarService } from '../services/local-calendar-service';
import { getOutboxQueueForAccount, notifyOutboxChanged } from '../services/outbox-service';
import { getMainWindow, getStorageFor } from '../shared';
import { ipcFailure } from '../utils/ipc-failure';

const logger = createLogger('calendar');

/** What a calendar channel answers when it failed for a reason not worded for the user. */
const CALENDAR_FAILED = 'The local calendar could not complete this request.';
/** An answer the mail server refused for good. The Outbox keeps it, and can send it once the cause is gone. */
export const RESPONSE_NOT_SENT = 'Your answer could not be sent. It is in the Outbox. Try again there.';
/** An answer the mail server got and never confirmed: it may be with the organizer already. */
export const RESPONSE_NOT_CONFIRMED = 'Your answer may already have been sent: the mail server did not confirm it. It is in the Outbox, where you can send it again or remove it.';

function authorize(event: IpcMainInvokeEvent): void {
  const window = getMainWindow();
  if (!window || event.sender !== window.webContents || event.senderFrame !== window.webContents.mainFrame) {
    throw new UserFacingError('Calendar requests must come from the main Sarv Inbox window.');
  }
}

/** Which of these events came from a mail invitation, and which email says so. The calendar is shown without it when that cannot be read. */
async function withEventSources(snapshot: LocalCalendarSnapshot): Promise<LocalCalendarSnapshot> {
  if (!snapshot.occurrences.length) return snapshot;
  try {
    const all = getLocalCalendarInvitationService().eventSources();
    const ids = [...new Set(snapshot.occurrences.flatMap(({ event }) => [event.id, event.parentEventId]))].filter((id): id is string => !!id && all.has(id));
    if (!ids.length) return snapshot;
    const sources = await withUnsentResponses(ids.map(id => all.get(id)!));
    return { ...snapshot, sources: Object.fromEntries(ids.map((id, index) => [id, sources[index]!])) };
  } catch (error) {
    logger.warn('Calendar shown without its invitations', errorDiagnostic(error));
    return snapshot;
  }
}

export function registerCalendarHandlers(): void {
  const responding = new Set<string>();
  const register = (channel: string, run: (value: unknown) => unknown, changed = false) => {
    ipcMain.handle(channel, async (event, value: unknown) => {
      try {
        authorize(event);
        const data = await run(value);
        if (changed) notifyCalendarChanged();
        return { success: true, data };
      } catch (error) {
        return ipcFailure(channel, error, CALENDAR_FAILED);
      }
    });
  };
  const id = (value: unknown) => {
    if (typeof value !== 'string' || !value || value.length > 200) throw new UserFacingError('Choose a valid local calendar.');
    return value;
  };
  const invitationRequest = (value: unknown): LocalCalendarInvitationEmailRequest => {
    if (!value || typeof value !== 'object') throw new UserFacingError('Choose a meeting invitation.');
    const request = value as LocalCalendarInvitationEmailRequest;
    return { accountId: id(request.accountId), emailId: id(request.emailId) };
  };
  const linkedInvitation = async (request: LocalCalendarInvitationEmailRequest): Promise<LocalCalendarInvitation | null> => {
    const invitation = getLocalCalendarInvitationService().lookup(request);
    return invitation ? (await withUnsentResponses([invitation]))[0]! : null;
  };
  register('calendar:invitation', async value => {
    const request = invitationRequest(value);
    const previous = await linkedInvitation(request);
    if (previous) return previous;
    await getCalendarMailSync().process(request.accountId, request.emailId, true);
    return linkedInvitation(request);
  });
  register('calendar:respondToInvitation', async value => {
    const request = { ...invitationRequest(value), response: (value as LocalCalendarInvitationResponseRequest).response };
    if (!['accepted', 'tentative', 'declined'].includes(request.response)) throw new UserFacingError('Choose Accept, Tentative or Decline.');
    const service = getLocalCalendarInvitationService();
    const linked = service.lookup(request);
    if (!linked) throw new UserFacingError('This email has no linked meeting invitation.');
    const key = JSON.stringify([request.accountId, linked.id]);
    if (responding.has(key)) throw new UserFacingError('Your meeting response is already being sent.', { code: FAILURE_CODES.ALREADY_IN_PROGRESS });
    responding.add(key);
    try {
      if (!getStorageFor(request.accountId)) throw new UserFacingError('The invitation account is not available.', { code: FAILURE_CODES.ACCOUNT_UNAVAILABLE });
      const prepared = service.prepareResponse(request);
      if (registryAccountEmail(request.accountId).toLowerCase() !== prepared.accountEmail.toLowerCase()) throw new UserFacingError('The invitation account has changed. Refresh this email before responding.');
      const deliveryToken = service.reserveResponseDelivery({ invitationId: prepared.invitationId, versionToken: prepared.versionToken, response: request.response });
      const result = await getOutboxQueueForAccount(request.accountId).enqueueAndSend({
        accountId: request.accountId, from: prepared.accountEmail, to: [prepared.organizer],
        calendarInvitationResponse: { invitationId: prepared.invitationId, sequence: prepared.invitation.sequence, dtstampMs: prepared.invitation.dtstampMs, deliveryToken },
        subject: prepared.subject,
        body: `${prepared.accountEmail} ${request.response === 'accepted' ? 'accepted' : request.response === 'tentative' ? 'tentatively accepted' : 'declined'} ${prepared.invitation.title}.`,
        attachments: [{ filename: 'reply.ics', content: prepared.replyIcs, contentType: 'text/calendar; charset=utf-8; method=REPLY', encoding: 'utf-8' }],
      });
      notifyOutboxChanged();
      // The outbox's error can quote the mail server's reply: never shown (CASA 6.2.1).
      if (result.status === 'failed') throw new UserFacingError(result.maybeSent ? RESPONSE_NOT_CONFIRMED : RESPONSE_NOT_SENT);
      // The send itself records the answer (`recordResponseDelivered`), now or when it leaves the Outbox.
      return { invitation: await linkedInvitation(request) ?? prepared.invitation, delivery: result.status === 'success' ? 'sent' : 'queued' };
    } finally { responding.delete(key); }
  }, true);
  register('calendar:snapshot', value => withEventSources(getLocalCalendarService().snapshot(value as LocalCalendarRange)));
  register('calendar:saveCalendar', value => getLocalCalendarService().saveCalendar(value as Omit<LocalCalendar, 'id' | 'provider'> & { id?: string }), true);
  register('calendar:deleteCalendar', value => { getLocalCalendarService().deleteCalendar(id(value)); return null; }, true);
  // A meeting from an invitation keeps what its organizer sent; only the user's own fields are saved.
  register('calendar:saveEvent', value => getLocalCalendarInvitationService().saveInvitedEvent(value as LocalCalendarEventInput) ?? getLocalCalendarService().saveEvent(value as LocalCalendarEventInput), true);
  register('calendar:deleteEvent', value => {
    getLocalCalendarService().deleteEvent(value as Parameters<LocalCalendarAPI['deleteEvent']>[0]);
    return null;
  }, true);
  register('calendar:savePreferences', value => getLocalCalendarService().savePreferences(value as LocalCalendarPreferences), true);
  register('calendar:availability', value => getLocalCalendarService().availability(value as LocalCalendarAvailabilityRequest));
  register('calendar:importIcs', value => getLocalCalendarService().importIcs(value as Parameters<LocalCalendarAPI['importIcs']>[0]), true);
  register('calendar:importFileIcs', value => {
    const request = value as Parameters<LocalCalendarAPI['importFileIcs']>[0];
    return getLocalCalendarService().importIcs({ calendarId: id(request?.calendarId), text: prepareCalendarFileImport(request?.text) });
  }, true);
  register('calendar:snoozeReminder', value => getLocalCalendarService().snoozeReminder(value as Parameters<LocalCalendarAPI['snoozeReminder']>[0]));
  register('calendar:exportIcs', value => getLocalCalendarService().exportIcs(value as Parameters<LocalCalendarAPI['exportIcs']>[0]));
}
