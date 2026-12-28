// @vitest-environment happy-dom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CalendarInviteBanner } from '../../../../../src/components/email-detail/CalendarInviteBanner';
import type { LocalCalendarInvitation } from '../../../../../src/types/calendar-invitations';
import { act, cleanup, fire, render, settle, type Mounted } from '../../../../helpers/render';

const invite = [
  'BEGIN:VCALENDAR', 'VERSION:2.0', 'PRODID:-//Sarv Inbox//test//EN',
  'BEGIN:VEVENT', 'UID:synthetic-event', 'DTSTAMP:20260801T000000Z',
  'DTSTART:20261006T100000Z', 'DTEND:20261006T110000Z',
  'SUMMARY:Synthetic review', 'LOCATION:Test room',
  'ORGANIZER:mailto:organizer@example.invalid',
  'ATTENDEE:mailto:first@example.invalid', 'ATTENDEE:mailto:second@example.invalid',
  'END:VEVENT', 'END:VCALENDAR',
].join('\r\n');

const api = {
  getCalendarInvite: vi.fn(),
  openCalendarInvite: vi.fn(),
  setCalendarAdded: vi.fn(),
};
let mounted: Mounted;
const mount = (props: Partial<React.ComponentProps<typeof CalendarInviteBanner>> = {}) => {
  mounted = render(<CalendarInviteBanner emailId="email-1" accountId="account-1" calendarIcs={invite} {...props} />);
  return mounted;
};
const addButton = () => mounted.all('button').find((button) => button.textContent?.includes('Open in calendar app'))!;
const add = async () => { fire(addButton(), 'click'); await settle(); };

beforeEach(() => {
  api.getCalendarInvite.mockReset().mockResolvedValue({ success: true, ics: null });
  api.openCalendarInvite.mockReset().mockResolvedValue({ success: true });
  api.setCalendarAdded.mockReset().mockResolvedValue({ success: true });
  (window as unknown as { electronAPI: unknown }).electronAPI = { emails: api };
  vi.spyOn(console, 'error').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); });

describe('Inbox calendar invitation actions', () => {
  const meeting: LocalCalendarInvitation = {
    id: 'i1', accountId: 'account-1', accountEmail: 'first@example.invalid', uid: 'synthetic-event', organizer: 'organizer@example.invalid',
    eventId: 'event-local', calendarId: 'local', title: 'Synthetic review', startMs: Date.parse('2026-10-06T10:00Z'), endMs: Date.parse('2026-10-06T11:00Z'),
    timeZone: 'UTC', allDay: false, recurrence: false, response: 'needs-action', cancelled: false, sequence: 0, dtstampMs: 0, versionToken: 'v1',
  };
  const invitation = vi.fn(); const respondToInvitation = vi.fn(); const changed = new Set<() => void>(); const outboxChanged = new Set<() => void>();
  const answerButtons = () => ['Accept', 'Tentative', 'Decline'].map(label => { const button = mounted.all('button').find(item => item.textContent === label) as HTMLButtonElement; return [label, button.disabled, button.getAttribute('aria-pressed')]; });
  beforeEach(() => {
    changed.clear(); outboxChanged.clear(); invitation.mockReset().mockResolvedValue({ success: true, data: meeting });
    respondToInvitation.mockReset().mockResolvedValue({ success: true, data: { invitation: { ...meeting, response: 'accepted' }, delivery: 'sent' } });
    (window as unknown as { electronAPI: unknown }).electronAPI = { emails: api, outbox: { onChanged: (listener: () => void) => { outboxChanged.add(listener); return () => outboxChanged.delete(listener); } }, calendar: { invitation, respondToInvitation, onChanged: (listener: () => void) => { changed.add(listener); return () => changed.delete(listener); } } };
  });
  const clickResponse = async (label: string) => { fire(mounted.all('button').find(button => button.textContent === label)!, 'click'); await settle(); };

  it('shows a tentative hold without sending until the user responds', async () => {
    mount(); await settle();
    expect(mounted.container.textContent).toContain('Awaiting your response');
    expect(invitation).toHaveBeenCalledWith({ emailId: 'email-1', accountId: 'account-1' });
    expect(respondToInvitation).not.toHaveBeenCalled(); expect(api.openCalendarInvite).not.toHaveBeenCalled();
    await clickResponse('Accept');
    expect(respondToInvitation).toHaveBeenCalledExactlyOnceWith({ accountId: 'account-1', emailId: 'email-1', response: 'accepted' });
    expect(mounted.container.textContent).toContain('Response sent to the organizer.');
  });
  // Changed deliberately (CAL-D3): an answer still in the Outbox used to read "Declined · Availability is free".
  // Breaks: the user believes the organizer knows, while the answer has not left this computer.
  it('says that a queued answer has not been sent, and frees availability once it has', async () => {
    const waiting = { ...meeting, unsentResponse: { response: 'declined' as const, state: 'waiting' as const } };
    respondToInvitation.mockResolvedValueOnce({ success: true, data: { invitation: waiting, delivery: 'queued' } });
    mount(); await settle(); await clickResponse('Decline');
    expect(mounted.container.textContent).toContain('Your answer has not been sent yet');
    expect(mounted.container.textContent).toContain('Your answer (Decline) is waiting in the Outbox. It will be sent when this account is connected.');
    expect(mounted.container.textContent).not.toContain('Response sent to the organizer.');
    // Chosen already; the other two can still be.
    expect(answerButtons()).toEqual([['Accept', false, 'false'], ['Tentative', false, 'false'], ['Decline', true, 'true']]);
    invitation.mockResolvedValue({ success: true, data: { ...meeting, response: 'declined' } });
    act(() => { for (const listener of outboxChanged) listener(); }); await settle();
    expect(mounted.container.textContent).toContain('Declined · Availability is free');
    expect(mounted.container.textContent).not.toContain('Outbox');
  });
  // Breaks: an answer that was turned away, or discarded in the Outbox, still reads as given.
  it.each([
    [{ response: 'accepted', state: 'failed' }, 'Your answer (Accept) was not sent. It is in the Outbox. Try again there.'],
    [{ response: 'accepted', state: 'unknown' }, 'Your answer (Accept) may not have been sent yet. Check the Outbox.'],
    [undefined, ''],
  ] as const)('asks for an answer while the last one is %j', async (unsentResponse, text) => {
    invitation.mockResolvedValue({ success: true, data: { ...meeting, unsentResponse } });
    mount(); await settle();
    expect(mounted.container.textContent).toContain('Awaiting your response');
    expect(mounted.find('[role="status"]')?.textContent ?? '').toBe(text);
    expect(answerButtons().map(([, disabled]) => disabled)).toEqual([false, false, false]);
  });
  // Breaks: "Response sent" stays under a meeting that was moved since, and reads as the answer to its new time.
  it('takes "Response sent" back when the organizer changes the time', async () => {
    respondToInvitation.mockResolvedValue({ success: true, data: { invitation: { ...meeting, response: 'accepted' }, delivery: 'sent' } });
    mount(); await settle(); await clickResponse('Accept');
    expect(mounted.container.textContent).toContain('Response sent to the organizer.');
    invitation.mockResolvedValue({ success: true, data: { ...meeting, answerBeforeChange: 'accepted' } }); act(() => changed.forEach(listener => listener())); await settle();
    expect(mounted.container.textContent).toContain('Please answer again.');
    expect(mounted.container.textContent).not.toContain('Response sent');
  });
  // Breaks: the card of a moved meeting looks like one the user never answered.
  it('says that the time changed after the answer, until they answer again', async () => {
    const note = 'The time changed after you accepted. Please answer again.';
    const show = async (extra: Partial<LocalCalendarInvitation>) => { invitation.mockResolvedValue({ success: true, data: { ...meeting, answerBeforeChange: 'accepted', ...extra } }); cleanup(); mount(); await settle(); return mounted.container.textContent!; };
    expect(await show({})).toContain(note);
    expect(await show({ response: 'accepted' })).not.toContain(note);
    expect(await show({ unsentResponse: { response: 'accepted', state: 'waiting' } })).not.toContain(note);
    expect(await show({ cancelled: true })).not.toContain(note);
    expect(await show({ occurrenceStartMs: meeting.startMs })).not.toContain(note);
  });

  describe('a meeting the user deleted from the calendar', () => {
    const { eventId: _event, calendarId: _calendar, ...gone } = meeting;
    const show = async (extra: Partial<LocalCalendarInvitation> = {}) => { invitation.mockResolvedValue({ success: true, data: { ...gone, ...extra } }); cleanup(); mount(); await settle(); return mounted.container.textContent!; };

    // Breaks: the card says "Added to Inbox calendar" about a meeting that is not there, or offers an answer that can only fail.
    it('says so, and what each answer does', async () => {
      const text = await show();
      expect(text).toContain('Not in your Inbox calendar: it was deleted there');
      expect(text).not.toContain('Added to Inbox calendar');
      expect(text).not.toContain('View in calendar');
      expect(text).toContain('Accept or Tentative puts the meeting back in your calendar. Decline only tells the organizer.');
      expect(answerButtons().map(([, disabled]) => disabled)).toEqual([false, false, false]);
      expect(respondToInvitation).not.toHaveBeenCalled();
    });

    // Breaks: a meeting accepted and then deleted cannot be put back, or the user thinks deleting it told the organizer.
    it('offers the answer already given again, and says that the organizer still has it', async () => {
      const text = await show({ response: 'accepted' });
      expect(text).toContain('The organizer still has your answer (Accept). Decline tells them you are not coming.');
      expect(answerButtons()).toEqual([['Accept', false, 'true'], ['Tentative', false, 'false'], ['Decline', false, 'false']]);
    });

    // Breaks: after Decline the card still asks for an answer, or offers to decline twice.
    it('reads as declined once it is', async () => {
      const text = await show({ response: 'declined' });
      expect(text).toContain('Declined · Not in your Inbox calendar');
      expect(text).toContain('Accept or Tentative puts the meeting back in your calendar.');
      expect(answerButtons()).toEqual([['Accept', false, 'false'], ['Tentative', false, 'false'], ['Decline', true, 'true']]);
      // Still on its way: where the answer is matters more than what the buttons do.
      const waiting = await show({ unsentResponse: { response: 'declined', state: 'waiting' } });
      expect(waiting).toContain('Your answer (Decline) is waiting in the Outbox.');
      expect(waiting).not.toContain('Decline only tells the organizer');
    });

    // Breaks: the card promises to send an Accept that is never sent to a meeting deleted since, or sends the user to a retry that can only fail.
    it.each(['waiting', 'failed'] as const)('says that a %s "I am coming" is not sent', async (state) => {
      const text = await show({ unsentResponse: { response: 'accepted', state } });
      expect(text).toContain('Your answer (Accept) will not be sent, because the meeting is not in your calendar.');
      expect(text).toContain('Accept or Tentative puts the meeting back in your calendar. Decline only tells the organizer.');
      expect(text).not.toMatch(/when this account is connected|Try again there/);
      expect(answerButtons()).toEqual([['Accept', false, 'false'], ['Tentative', false, 'false'], ['Decline', false, 'false']]);
      // Whether it left before the meeting was deleted is not known.
      expect(await show({ unsentResponse: { response: 'accepted', state: 'unknown' } })).toContain('may not have been sent yet');
    });

    // Breaks: a meeting its organizer cancelled is offered for an answer because it is not on the calendar.
    it('is not offered when the organizer cancelled it, or for one meeting of a series', async () => {
      expect(await show({ cancelled: true })).toContain('Meeting cancelled');
      expect(mounted.find('[aria-label="Respond to invitation"]')).toBeNull();
      expect(await show({ occurrenceStartMs: meeting.startMs })).toContain('or a later update may have replaced it');
      expect(mounted.container.textContent).not.toContain('puts the meeting back');
    });
  });

  describe('a meeting that repeats', () => {
    const weekly = { frequency: 'weekly' as const, interval: 1, weekDays: [2], count: 5 };
    const show = async (extra: Partial<LocalCalendarInvitation>, calendarIcs = invite) => { invitation.mockResolvedValue({ success: true, data: { ...meeting, ...extra } }); cleanup(); mount({ calendarIcs }); await settle(); return mounted.container.textContent!; };

    // Breaks: the user accepts five dates while the card shows one.
    it('says so as the calendar does', async () => {
      const own = Intl.DateTimeFormat().resolvedOptions().timeZone;
      expect(await show({ repeats: weekly, recurrence: true, timeZone: own })).toContain('Every week on Tue, 5 times');
      // On another clock than the user's the day may be another one: none is named (see onOwnClock).
      expect(await show({ repeats: weekly, recurrence: true, timeZone: own === 'Asia/Tokyo' ? 'UTC' : 'Asia/Tokyo' })).toContain('Every week, 5 times');
      expect(await show({})).not.toContain('Every');
    });

    // Breaks: an older email of the series still promises the dates its organizer has changed since.
    it('takes the calendar\'s word over the email\'s', async () => {
      const ics = invite.replace('DTSTART:', 'RRULE:FREQ=DAILY;COUNT=3\r\nDTSTART:');
      const text = await show({ repeats: weekly, recurrence: true }, ics);
      expect(text).toContain('Every week');
      expect(text).not.toContain('Every day');
      expect(await show({ occurrenceStartMs: meeting.startMs, recurrence: true }, ics)).not.toContain('Every');
    });

    // Breaks: an invitation the calendar refused says nothing about its other dates.
    it.each([
      ['RRULE:FREQ=WEEKLY;COUNT=5;BYDAY=TU', /Every week(?: on Tue)?, 5 times/],
      ['RRULE:FREQ=DAILY;INTERVAL=2;UNTIL=20261020T100000Z', /Every 2 days, until .*2026/],
      ['RRULE:FREQ=YEARLY', /Repeats/],
      ['RDATE:20261007T100000Z', /Repeats/],
    ])('reads it from the email when the calendar did not take it (%s)', async (rule, text) => {
      invitation.mockResolvedValue({ success: false, error: 'No.', code: 'ORGANIZER_NOT_SENDER' });
      mount({ calendarIcs: invite.replace('DTSTART:', `${rule}\r\nDTSTART:`) }); await settle();
      expect(mounted.container.textContent).toMatch(text);
    });
  });

  // Breaks: "Added to calendar" stands above "was not added to your calendar", and the user cannot tell which is true.
  it('names the two calendars apart on one card', async () => {
    invitation.mockResolvedValue({ success: false, error: 'No.', code: 'ORGANIZER_NOT_SENDER' });
    mount({ calendarAdded: true }); await settle();
    const text = mounted.container.textContent!;
    expect(text).toContain('Opened in your calendar app');
    expect(text).toContain('so the meeting was not added to your Inbox calendar.');
    expect(text).not.toContain('Added to calendar');
  });

  it('opens the existing local event and preserves the main calendar view', async () => {
    const listener = vi.fn(); window.addEventListener('sarvinbox:calendar-open', listener);
    mount(); await settle(); await clickResponse('View in calendar');
    expect(listener).toHaveBeenCalledOnce(); expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ eventId: meeting.eventId, startMs: meeting.startMs });
    window.removeEventListener('sarvinbox:calendar-open', listener);
  });
  describe('an invitation the calendar did not take', () => {
    const cancel = invite.replace('BEGIN:VEVENT', 'METHOD:CANCEL\r\nBEGIN:VEVENT');
    const refused = async (code: string | undefined, ics = invite, error = 'This time zone is not known. Choose another one.') => {
      invitation.mockResolvedValue({ success: false, error, ...(code ? { code } : {}) });
      cleanup(); mount({ calendarIcs: ics }); await settle(); return mounted.container.textContent!;
    };

    // Breaks: the reader is told to choose another time zone in somebody else's invitation.
    it('says what it means for the reader', async () => {
      expect(await refused('TIME_ZONE_UNKNOWN')).toContain('This meeting could not be added because its time zone is unknown. Ask the organizer.');
      expect(mounted.container.textContent).not.toContain('Choose another timezone');
      expect(addButton()).toBeDefined();
      // A first invitation is not "a change to a repeating meeting" (LT-126).
      expect(await refused('SERIES_TOO_MANY_CHANGES')).toContain('This repeating meeting has too many changes to be added to your Inbox calendar.');
      // Said once, not once more by the card itself.
      expect(await refused('TIME_ZONE_UNKNOWN', invite.replace('DTSTART:20261006T100000Z', 'DTSTART;TZID=Moon/Base:20261006T100000'))).not.toContain('Sarv Inbox does not know');
      // Not about the invitation: main's own sentence.
      expect(await refused(undefined, invite, 'The local calendar could not complete this request.')).toContain('The local calendar could not complete this request.');
      expect(await refused('NOT_READY', invite, 'Waiting for the invitation account to connect.')).toContain('Waiting for the invitation account to connect.');
    });

    // Breaks: anyone can make a meeting read as cancelled in the user's mail.
    it('does not call a meeting cancelled on the word of a stranger', async () => {
      const text = await refused('ORGANIZER_NOT_SENDER', cancel);
      expect(text).toContain('its sender is not the organizer. Your calendar was not changed.');
      expect(text).not.toContain('Cancelled');
      expect(mounted.find('.line-through')).toBeNull();
      expect(addButton()).toBeUndefined();
      // Nor while main has not answered yet.
      invitation.mockReturnValue(new Promise(() => { /* never */ })); cleanup(); mount({ calendarIcs: cancel });
      expect(mounted.container.textContent).not.toContain('Cancelled');
      // The organizer's own word, taken by main.
      invitation.mockResolvedValue({ success: true, data: { ...meeting, cancelled: true } }); cleanup(); mount({ calendarIcs: cancel }); await settle();
      expect(mounted.container.textContent).toContain('Cancelled');
    });

    // Breaks: the cancellation of a meeting lands in Spam or fails its checks, and the
    // card shows its title and time as if it took place, with not one word on what the email says.
    it.each([
      ['FOLDER_NOT_READ', cancel, 'Invitations in Spam, Trash, Sent or Drafts do not update your calendar.'],
      ['AUTHENTICATION_FAILED', cancel, 'This invitation failed email authentication.'],
      ['AUTHENTICATION_FAILED', invite.replace('END:VEVENT', 'STATUS:CANCELLED\r\nEND:VEVENT'), 'This invitation failed email authentication.'],
      ['ORGANIZER_NOT_SENDER', cancel, 'But its sender is not the organizer.'],
      ['NOT_IN_SERIES', cancel, 'Your calendar was not changed.'],
      [undefined, cancel, 'The local calendar could not complete this request.'],
    ])('says that the email is a cancellation, whatever refused it (%s)', async (code, ics, reason) => {
      const text = await refused(code, ics, reason);
      expect(text.split('This email says that the meeting is cancelled.')).toHaveLength(2);
      expect(text).toContain(reason);
      // Still not a fact: the title is not struck out.
      expect(text).not.toContain('Cancelled'); expect(mounted.find('.line-through')).toBeNull();
    });

    // Breaks: every refused invitation reads as a cancellation, or one that main took says it twice.
    it('says so only of a cancellation the calendar does not have', async () => {
      const says = 'This email says that the meeting is cancelled.';
      expect(await refused('FOLDER_NOT_READ')).not.toContain(says);
      const show = async (data: LocalCalendarInvitation | null) => { invitation.mockResolvedValue({ success: true, data }); cleanup(); mount({ calendarIcs: cancel }); await settle(); return mounted.container.textContent!; };
      expect(await show({ ...meeting, cancelled: true })).not.toContain(says);
      // Nothing to take off: the meeting never was on this calendar.
      expect(await show(null)).toContain(says);
    });

    // Breaks: an answer that could not be sent is explained with the refusal of an older email.
    it('shows a failed answer in its own words after a refusal is over', async () => {
      await refused('TIME_ZONE_UNKNOWN');
      invitation.mockResolvedValue({ success: true, data: meeting }); act(() => changed.forEach(listener => listener())); await settle();
      respondToInvitation.mockResolvedValueOnce({ success: false, error: 'Your answer could not be sent.' }); await clickResponse('Accept');
      expect(mounted.container.textContent).toContain('Your answer could not be sent.');
      expect(mounted.container.textContent).not.toContain('time zone is unknown');
    });
  });

  // Breaks: "View in calendar" says "This event is no longer available" because the first meeting of the series was moved or cancelled.
  it('opens the first meeting that is on the calendar', async () => {
    const firstShownMs = meeting.startMs! + 7 * 86_400_000;
    invitation.mockResolvedValue({ success: true, data: { ...meeting, recurrence: true, firstShownMs } });
    const listener = vi.fn(); window.addEventListener('sarvinbox:calendar-open', listener);
    mount(); await settle(); await clickResponse('View in calendar');
    expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ eventId: meeting.eventId, startMs: firstShownMs });
    window.removeEventListener('sarvinbox:calendar-open', listener);
  });
  it('renders a cancellation without DTSTART from its linked event metadata', async () => {
    invitation.mockResolvedValue({ success: true, data: { ...meeting, cancelled: true } });
    mount({ calendarIcs: 'BEGIN:VCALENDAR\r\nMETHOD:CANCEL\r\nBEGIN:VEVENT\r\nUID:synthetic-event\r\nEND:VEVENT\r\nEND:VCALENDAR' }); await settle();
    expect(mounted.container.textContent).toContain('Meeting cancelled · Inbox calendar updated');
    expect(mounted.find('[aria-label="Respond to invitation"]')).toBeNull();
  });
  // Breaks: an email that moves one meeting offers an answer that would go out for the whole series, or shows the old time.
  it.each([
    ['moved', {}, 'One meeting of the series changed · Inbox calendar updated', true],
    ['of a declined series', { response: 'declined' as const }, 'One meeting of a series you declined changed', true],
    ['no longer there', { eventId: undefined }, 'Not in your Inbox calendar: it was deleted there, or a later update may have replaced it', false],
  ])('shows one meeting of a series (%s) at its new time, without an answer', async (_name, extra, text, linked) => {
    const startMs = Date.parse('2026-10-07T15:00Z');
    invitation.mockResolvedValue({ success: true, data: { ...meeting, startMs, endMs: startMs + 3_600_000, occurrenceStartMs: meeting.startMs, ...extra } });
    const listener = vi.fn(); window.addEventListener('sarvinbox:calendar-open', listener);
    mount(); await settle();
    expect(mounted.container.textContent).toContain(text);
    expect(mounted.container.textContent).toMatch(/Oct(ober)? 7|7 Oct(ober)?/);
    expect(mounted.find('[aria-label="Respond to invitation"]')).toBeNull();
    expect(mounted.container.textContent!.includes('To answer for this meeting only, reply to the email.')).toBe(linked);
    const view = mounted.all('button').find(button => button.textContent === 'View in calendar');
    if (linked) { fire(view!, 'click'); expect((listener.mock.calls[0]![0] as CustomEvent).detail).toEqual({ eventId: meeting.eventId, startMs }); } else expect(view).toBeUndefined();
    window.removeEventListener('sarvinbox:calendar-open', listener);
  });
  it('shows delivery errors without changing participation', async () => {
    respondToInvitation.mockResolvedValueOnce({ success: false, error: 'Account is unavailable' });
    mount(); await settle(); await clickResponse('Accept');
    expect(mounted.find('[role="alert"]')?.textContent).toContain('Account is unavailable');
    expect(mounted.container.textContent).toContain('Awaiting your response');
  });
});

describe('joining an online meeting from the email', () => {
  const online = (lines: string) => invite.replace('LOCATION:Test room', lines);
  const joinButton = () => mounted.all('button').find(button => button.textContent === 'Join') ?? null;
  // Breaks: the invitation shows the meeting's link as cut-off text that cannot be clicked.
  it.each([
    ['place', 'LOCATION:https://zoom.us/j/123'], ['notes', 'DESCRIPTION:Dial in at https://zoom.us/j/123.'], ['link field', 'URL:https://zoom.us/j/123'], ['conference field', 'X-GOOGLE-CONFERENCE:https://zoom.us/j/123'],
  ])('opens the link in the %s through the link warning', (_name, lines) => {
    const openExternal = vi.fn(); Object.assign(window.electronAPI, { app: { openExternal } });
    mount({ calendarIcs: online(lines) });
    expect(joinButton()?.getAttribute('aria-label')).toBe('Join Zoom meeting');
    fire(joinButton(), 'click');
    expect(openExternal).toHaveBeenCalledExactlyOnceWith('https://zoom.us/j/123');
  });
  it('offers no Join without a known link, or when the meeting is cancelled', () => {
    mount(); expect(joinButton()).toBeNull(); mounted.unmount();
    mount({ calendarIcs: online('LOCATION:https://zoom.us/j/123\r\nSTATUS:CANCELLED') }); expect(joinButton()).toBeNull();
  });
});

describe('optional antivirus calendar opening', () => {
  // Breaks: accepting a missing-setup warning hands an unchecked generated ICS
  // to the calendar app without retaining its unscanned state on the card.
  it('marks an accepted unscanned calendar import and keeps normal added behavior', async () => {
    api.openCalendarInvite.mockResolvedValueOnce({ success: true, notScanned: true });
    mount();
    expect(api.getCalendarInvite).not.toHaveBeenCalled();
    await add();
    expect(api.openCalendarInvite).toHaveBeenCalledExactlyOnceWith('email-1', 'account-1');
    expect(api.setCalendarAdded).toHaveBeenCalledExactlyOnceWith('email-1', true, 'account-1');
    expect(mounted.container.textContent).toContain('Opened in your calendar app');
    expect(mounted.find('[role="status"]')?.textContent).toBe('Not scanned for viruses.');
  });

  // Breaks: ordinary imports or truthy malformed reply flags are advertised as
  // accepted unscanned imports without a host warning decision.
  it.each([undefined, false, 'true'])('requires the exact host unscanned flag (%s)', async (notScanned) => {
    api.openCalendarInvite.mockResolvedValueOnce({ success: true, notScanned });
    mount();
    await add();
    expect(mounted.container.textContent).toContain('Opened in your calendar app');
    expect(mounted.find('[role="status"]')).toBeNull();
  });

  // Breaks: failed or cancelled host operations persist an added marker or
  // display a successful unscanned notice, hiding the existing error.
  it.each([
    { success: false, error: 'Download cancelled.', notScanned: true },
    { success: false, error: 'Calendar import blocked: save or open the calendar attachment after scanning it.', notScanned: true },
    { success: false, noHandler: true, notScanned: true },
    { success: false },
  ])('keeps errors and cancellation separate from successful imports (%j)', async (reply) => {
    api.openCalendarInvite.mockResolvedValueOnce(reply);
    mount();
    await add();
    expect(api.setCalendarAdded).not.toHaveBeenCalled();
    expect(mounted.find('[role="status"]')).toBeNull();
    expect(addButton()).toBeTruthy();
    expect(mounted.container.textContent).toContain(reply.noHandler ? 'No calendar app is set up' : reply.error || 'Could not open the invite.');
  });

  // Breaks: an IPC rejection leaves the action disabled or hides its normal
  // generic failure, or exposes the raw exception through the card.
  it('keeps a rejected import retryable without an unscanned result', async () => {
    api.openCalendarInvite.mockRejectedValueOnce(new Error('private-path'));
    mount();
    await add();
    expect(mounted.container.textContent).toContain('Could not open the invite.');
    expect(mounted.container.textContent).not.toContain('private-path');
    expect((addButton() as HTMLButtonElement).disabled).toBe(false);
    expect(mounted.find('[role="status"]')).toBeNull();
  });

  // Breaks: clearing our added marker leaves a stale warning attached to a
  // later import, or stops the existing clear-and-retry workflow.
  it('clears the previous unscanned notice with the added marker and retries normally', async () => {
    api.openCalendarInvite.mockResolvedValueOnce({ success: true, notScanned: true });
    mount();
    await add();
    fire(mounted.byLabel('Clear the opened-in-calendar-app mark'), 'click');
    expect(api.setCalendarAdded).toHaveBeenLastCalledWith('email-1', false, 'account-1');
    expect(mounted.find('[role="status"]')).toBeNull();
    await add();
    expect(mounted.container.textContent).toContain('Opened in your calendar app');
    expect(mounted.find('[role="status"]')).toBeNull();
  });

  // Breaks: a late import result attributes an unscanned file from the previous
  // mailbox/message to the card now displayed in All Inboxes.
  it.each([
    { emailId: 'email-2', accountId: 'account-1' },
    { emailId: 'email-1', accountId: 'account-2' },
  ])('keeps late unscanned notices bound to their owner (%j)', async (target) => {
    let finish!: (result: unknown) => void;
    api.openCalendarInvite.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    mount();
    fire(addButton(), 'click');
    mounted.rerender(<CalendarInviteBanner {...target} calendarIcs={invite} />);
    finish({ success: true, notScanned: true });
    await settle();
    expect(mounted.find('[role="status"]')).toBeNull();
    expect(mounted.container.textContent).not.toContain('Opened in your calendar app');
    expect((addButton() as HTMLButtonElement).disabled).toBe(false);
    expect(api.setCalendarAdded).toHaveBeenCalledExactlyOnceWith('email-1', true, 'account-1');
  });

  // Breaks: a warning dismissed for the previous mailbox displays its error
  // on the newly selected message, or leaves the new action busy.
  it.each(['reply', 'throw'])('ignores an old account import %s failure in the current card', async (failure) => {
    let finish!: (result: unknown) => void;
    let reject!: (error: Error) => void;
    api.openCalendarInvite.mockReturnValueOnce(new Promise((resolve, rejectPromise) => {
      finish = resolve;
      reject = rejectPromise;
    }));
    mount();
    fire(addButton(), 'click');
    mounted.rerender(<CalendarInviteBanner emailId="email-1" accountId="account-2" calendarIcs={invite} />);
    if (failure === 'reply') finish({ success: false, error: 'Previous account warning dismissed.' });
    else reject(new Error('old-private-path'));
    await settle();
    expect(mounted.container.textContent).not.toContain('Previous account warning dismissed.');
    expect(mounted.container.textContent).not.toContain('Could not open the invite.');
    expect((addButton() as HTMLButtonElement).disabled).toBe(false);
    expect(api.setCalendarAdded).not.toHaveBeenCalled();
  });

  // Breaks: finishing the old warning clears a newer account's opening state
  // or overwrites its outcome while its own native operation is still pending.
  it('keeps a newer account operation pending when the old import completes', async () => {
    let finishOld!: (result: unknown) => void;
    let finishCurrent!: (result: unknown) => void;
    api.openCalendarInvite
      .mockReturnValueOnce(new Promise((resolve) => { finishOld = resolve; }))
      .mockReturnValueOnce(new Promise((resolve) => { finishCurrent = resolve; }));
    mount();
    fire(addButton(), 'click');
    mounted.rerender(<CalendarInviteBanner emailId="email-1" accountId="account-2" calendarIcs={invite} />);
    fire(addButton(), 'click');
    expect((addButton() as HTMLButtonElement).disabled).toBe(true);
    finishOld({ success: true, notScanned: true });
    await settle();
    expect((addButton() as HTMLButtonElement).disabled).toBe(true);
    expect(mounted.container.textContent).not.toContain('Opened in your calendar app');
    expect(mounted.find('[role="status"]')).toBeNull();
    expect(api.setCalendarAdded).toHaveBeenCalledExactlyOnceWith('email-1', true, 'account-1');
    finishCurrent({ success: false, error: 'Current account import blocked.' });
    await settle();
    expect((addButton() as HTMLButtonElement).disabled).toBe(false);
    expect(mounted.container.textContent).toContain('Current account import blocked.');
  });
});

describe('invite resolution', () => {
  // Breaks: the scan outcome notice disrupts sparse/cancelled invite cards,
  // which must still render their normal event and guest information.
  it.each([
    ['cancelled', invite.replace('BEGIN:VEVENT', 'METHOD:CANCEL\r\nBEGIN:VEVENT'), 'Cancelled'],
    ['one guest', invite.split('\r\n').filter((line) => !line.startsWith('ORGANIZER:') && line !== 'ATTENDEE:mailto:second@example.invalid').join('\r\n'), '1 guest'],
    ['organizer only', invite.split('\r\n').filter((line) => !line.startsWith('ATTENDEE:')).join('\r\n'), 'organizer@example.invalid'],
    ['minimal', invite.split('\r\n').filter((line) => !['SUMMARY:', 'LOCATION:', 'ORGANIZER:', 'ATTENDEE:'].some((field) => line.startsWith(field))).join('\r\n'), 'Open in calendar app'],
  ])('keeps %s cards usable without an unscanned outcome', (_kind, calendarIcs, text) => {
    mount({ calendarIcs });
    expect(mounted.container.textContent).toContain(text);
    expect(mounted.find('[role="status"]')).toBeNull();
  });

  // Breaks: the card shows a time that is only a guess, and the user joins at the wrong hour.
  it('shows no time when the time zone is unknown', async () => {
    mount({ calendarIcs: invite.replace('DTSTART:20261006T100000Z', 'DTSTART;TZID=Moon/Base:20261006T100000').replace('DTEND:20261006T110000Z', 'DTEND;TZID=Moon/Base:20261006T110000') });
    await settle();
    const text = mounted.container.textContent!;
    expect(text).toContain('Time not certain');
    expect(text).toContain('a time zone Sarv Inbox does not know');
    expect(text).toContain('Synthetic review');
    expect(text).not.toMatch(/\d:\d\d/);
  });

  // Breaks: a checked-empty row starts a background attachment fetch whenever
  // the message is opened, despite having no calendar invite to show.
  // Breaks: an email holds a meeting, and nothing on it says so.
  it('says that there is an entry it could not read', async () => {
    const broken = 'BEGIN:VCALENDAR\r\nBEGIN:VEVENT\r\nSUMMARY:Broken\r\nEND:VCALENDAR';
    mount({ calendarIcs: broken }); await settle();
    expect(mounted.container.textContent).toBe('This email has a calendar entry that could not be read. If it is a meeting, ask the organizer to send it again.');
    cleanup(); api.getCalendarInvite.mockResolvedValue({ success: true, ics: broken });
    mount({ calendarIcs: null }); await settle();
    expect(mounted.container.textContent).toContain('could not be read');
    // A failed look is not an unreadable entry.
    cleanup(); api.getCalendarInvite.mockResolvedValue({ success: false, error: 'offline' });
    mount({ calendarIcs: null }); await settle();
    expect(mounted.container.textContent).toBe('');
  });

  // Breaks: a cancelled meeting is added to the system's calendar as if it took place.
  it('offers no "Open in calendar app" for a cancelled meeting', async () => {
    mount({ calendarIcs: invite.replace('BEGIN:VEVENT', 'METHOD:CANCEL\r\nBEGIN:VEVENT') }); await settle();
    expect(mounted.container.textContent).toContain('Cancelled'); expect(addButton()).toBeUndefined();
    cleanup(); mount({ calendarIcs: invite.replace('SUMMARY:', 'STATUS:CANCELLED\r\nSUMMARY:') }); await settle();
    expect(addButton()).toBeUndefined();
  });

  it('does not fetch or render a checked-empty invite', () => {
    mount({ calendarIcs: '' });
    expect(api.getCalendarInvite).not.toHaveBeenCalled();
    expect(mounted.container.textContent).toBe('');
  });

  // Breaks: legacy calendar cards disappear, or resolve another account's
  // message instead of the mailbox stamped on this card.
  it('resolves a legacy invite from the owning account', async () => {
    api.getCalendarInvite.mockResolvedValueOnce({ success: true, ics: invite });
    mount({ calendarIcs: null });
    await settle();
    expect(api.getCalendarInvite).toHaveBeenCalledExactlyOnceWith('email-1', 'account-1');
    expect(mounted.container.textContent).toContain('Synthetic review');
  });

  // Breaks: switching between equal message IDs in different mailboxes reuses
  // the first account's legacy invite instead of resolving the current owner.
  it('resolves legacy invites again when their owning account changes', async () => {
    api.getCalendarInvite.mockResolvedValue({ success: true, ics: invite });
    mount({ calendarIcs: null });
    await settle();
    mounted.rerender(<CalendarInviteBanner emailId="email-1" accountId="account-2" calendarIcs={null} />);
    await settle();
    expect(api.getCalendarInvite).toHaveBeenCalledTimes(2);
    expect(api.getCalendarInvite).toHaveBeenLastCalledWith('email-1', 'account-2');
  });

  // Breaks: a missing or rejected legacy invite crashes the message card.
  it.each(['missing', 'rejected'])('renders nothing for a %s legacy invite', async (result) => {
    if (result === 'rejected') api.getCalendarInvite.mockRejectedValueOnce(new Error('offline'));
    mount({ calendarIcs: null });
    await settle();
    expect(mounted.container.textContent).toBe('');
  });

  // Breaks: a reply after leaving the card resurrects a stale invite.
  it('ignores a legacy invite resolution after unmount', async () => {
    let finish!: (result: unknown) => void;
    api.getCalendarInvite.mockReturnValueOnce(new Promise((resolve) => { finish = resolve; }));
    mount({ calendarIcs: null });
    mounted.unmount();
    await act(async () => { finish({ success: true, ics: invite }); });
    expect(document.body.textContent).toBe('');
  });
});
