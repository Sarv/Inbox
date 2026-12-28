import type { LocalCalendarInvitationParticipation, LocalCalendarInvitationResponse, LocalCalendarUnsentResponse } from '../types/calendar-invitations';

/** The three answers to a meeting, as the buttons say them. */
export const RESPONSE_LABELS: Record<LocalCalendarInvitationResponse, string> = { accepted: 'Accept', tentative: 'Tentative', declined: 'Decline' };

const ANSWERED = { accepted: 'accepted', tentative: 'answered maybe', declined: 'declined' } as const;
/** An answer that no longer counts, because the organizer changed the time since. */
export function changedAfterAnswerText(answer: LocalCalendarInvitationResponse): string {
  return `The time changed after you ${ANSWERED[answer]}. Please answer again.`;
}

const NOT_READ = 'This invitation could not be read, so the meeting was not added to your Inbox calendar. Ask the organizer to send it again.';
const FROM_SOMEONE_ELSE = 'This invitation was not sent by the organizer it names, so the meeting was not added to your Inbox calendar.';
/** What a refused invitation means for the person reading the email, by the code main refused it with (`CalendarRefusalCode`). */
const REFUSED = new Map(Object.entries({
  TIME_ZONE_UNKNOWN: 'This meeting could not be added because its time zone is unknown. Ask the organizer.',
  TIME_FLOATING: 'This meeting could not be added because the invitation does not say which time zone its time is in. Ask the organizer.',
  TIME_INVALID: 'This meeting could not be added because its start or end time is missing or wrong. Ask the organizer.',
  RULE_UNSUPPORTED: 'This meeting could not be added because it repeats in a way Sarv Inbox cannot show yet.',
  RULE_END_INVALID: 'This meeting could not be added because the invitation does not say clearly when it stops repeating. Ask the organizer.',
  SERIES_CHANGE_UNSUPPORTED: 'This change to a repeating meeting could not be applied to your calendar. Check the time in this email.',
  NOT_IN_SERIES: 'This email is about a date that the repeating meeting on your calendar does not have. Your calendar was not changed.',
  SERIES_TOO_LONG: 'This repeating meeting is too long to be added to your Inbox calendar.',
  SERIES_TOO_MANY_CHANGES: 'This repeating meeting has too many changes to be added to your Inbox calendar.',
  ORGANIZER_NOT_SENDER: FROM_SOMEONE_ELSE, ORGANIZER_DELEGATED: FROM_SOMEONE_ELSE,
  NOT_AN_ATTENDEE: 'This account is not among the people invited, so the meeting was not added to your Inbox calendar.',
  ENTRY_UNSUPPORTED: NOT_READ, SEVERAL_MEETINGS: NOT_READ, EVENT_COUNT: NOT_READ, TOO_LARGE: NOT_READ, NOT_ICALENDAR: NOT_READ, METHOD_UNSUPPORTED: NOT_READ, IDENTITY_INVALID: NOT_READ, IDENTITY_CHANGED: NOT_READ,
  PARTICIPANTS_INVALID: NOT_READ, REVISION_INVALID: NOT_READ, STATUS_UNSUPPORTED: NOT_READ, EVENT_INVALID: NOT_READ, UNREADABLE: NOT_READ,
}));

/** For a cancellation that main did not take, whatever the reason: the card shows it above the reason, and nothing else there says it. */
export const SAYS_CANCELLED = 'This email says that the meeting is cancelled.';

/** Why main left an invitation out of the calendar, in words for its reader. Null when the refusal is not about the invitation. `method`: what the email calls itself. */
export function refusedInvitationText(code: string | undefined, method?: string | null): string | null {
  const kind = method?.toUpperCase();
  if (code === 'METHOD_UNSUPPORTED' && kind === 'REPLY') return 'This is an answer to a meeting invitation. Nothing changed on your calendar.';
  if (code === 'METHOD_UNSUPPORTED' && kind !== 'REQUEST' && kind !== 'CANCEL') return 'This is not a meeting invitation, so it was not added to your Inbox calendar by itself.';
  const text = code === undefined ? null : REFUSED.get(code) ?? null;
  if (kind === 'CANCEL' && text) {
    return text === FROM_SOMEONE_ELSE ? 'But its sender is not the organizer. Your calendar was not changed.'
      : code === 'NOT_IN_SERIES' ? text : 'This cancellation could not be read. Your calendar was not changed. Ask the organizer whether the meeting takes place.';
  }
  return text;
}

/** What the answers do for a meeting the user deleted from their calendar, and what its organizer still believes. */
export function deletedMeetingText(answer: LocalCalendarInvitationParticipation): string {
  if (answer === 'declined') return 'Accept or Tentative puts the meeting back in your calendar.';
  if (answer === 'needs-action') return 'Accept or Tentative puts the meeting back in your calendar. Decline only tells the organizer.';
  return `The organizer still has your answer (${RESPONSE_LABELS[answer]}). Decline tells them you are not coming. Accept or Tentative puts the meeting back in your calendar.`;
}

/** "I am coming" from the Outbox to a meeting the user has deleted since: the app does not send that, now or on a retry. */
export function answerKeptBackText(answer: LocalCalendarInvitationResponse): string {
  return `Your answer (${RESPONSE_LABELS[answer]}) will not be sent, because the meeting is not in your calendar.`;
}

/** Where an answer is that the organizer has not received. */
export function unsentResponseText({ response, state }: LocalCalendarUnsentResponse): string {
  const answer = `Your answer (${RESPONSE_LABELS[response]})`;
  if (state === 'waiting') return `${answer} is waiting in the Outbox. It will be sent when this account is connected.`;
  if (state === 'failed') return `${answer} was not sent. It is in the Outbox. Try again there.`;
  return `${answer} may not have been sent yet. Check the Outbox.`;
}
