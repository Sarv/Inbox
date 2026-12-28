// @vitest-environment happy-dom
/** An event as a readable card: when it is for the user, who set it up, and the email it came from (audit calendar-6, calendar-9). */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { recurrenceLabel } from '../../../../../src/components/calendar/calendar-view';
import { CalendarEventDetails } from '../../../../../src/components/calendar/CalendarEventDetails';
import type { LocalCalendar, LocalCalendarEvent, LocalCalendarEventSource, LocalCalendarOccurrence } from '../../../../../src/types/local-calendar';
import { clock } from '../../../../helpers/clock';
import { cleanup, fire, render, settle } from '../../../../helpers/render';

const openEmail = vi.hoisted(() => vi.fn());
vi.mock('../../../../../src/utils/open-email-from-notification', () => ({ openEmailFromNotification: openEmail }));

const at = (text: string) => Date.parse(`${text}Z`);
const calendar: LocalCalendar = { id: 'personal', name: 'Personal', color: '#2563eb', provider: 'local', visible: true, blocksAvailability: true, isDefault: true };
const event: LocalCalendarEvent = { id: 'meeting', calendarId: calendar.id, title: 'Vilnius sync', description: 'Line one\nLine two', location: 'Room 4', startMs: at('2026-10-21T07:30'), endMs: at('2026-10-21T08:30'), timeZone: 'Europe/Vilnius', allDay: false, busy: true, status: 'confirmed', reminderMinutes: 10, updatedAt: 0 };
const occurrence = (value: Partial<LocalCalendarEvent> = {}): LocalCalendarOccurrence => { const next = { ...event, ...value }; return { eventId: next.parentEventId ?? next.id, occurrenceId: next.id, startMs: next.startMs, endMs: next.endMs, event: next }; };
const source: LocalCalendarEventSource = { accountId: 'work', emailId: 'mail', organizer: 'olga@example.com', organizerName: 'Olga', response: 'accepted' };
const props = { calendar, timeZone: 'Asia/Kolkata', onEdit: vi.fn(), onClose: vi.fn() };
const resolveEmail = vi.fn();
const openExternal = vi.fn();
const button = (view: ReturnType<typeof render>, text: string) => view.all('button').find(item => item.textContent?.trim() === text) ?? null;

beforeEach(() => {
  vi.clearAllMocks();
  resolveEmail.mockImplementation(async ({ emailId }: { emailId: string }) => ({ success: true, data: { emailId, threadId: `thread-of-${emailId}` } }));
  Object.assign(window, { electronAPI: { inboxAssistant: { source: resolveEmail }, app: { openExternal } } });
});
afterEach(cleanup);

describe('the card of a meeting from an invitation', () => {
  // Breaks: the user reads 10:30 for a meeting that is at 13:00 for them, or cannot tell whose meeting it is.
  it('shows the user\'s own time, the organizer\'s, the place, the organizer and the notes', () => {
    const view = render(<CalendarEventDetails {...props} occurrence={occurrence({ privateNotes: 'Bring the numbers' })} source={source} />);
    const text = view.container.textContent!;
    expect(text).toMatch(/1:00.*2:00.PM/);
    expect(text).toContain(`Organizer time: ${clock('10:30')} Europe/Vilnius`);
    for (const part of ['Vilnius sync', 'Room 4', 'Olga (olga@example.com)', 'You accepted.', '10 min before', 'Personal', 'Line one\nLine two', 'Only you see theseBring the numbers']) expect(text).toContain(part);
    expect(view.all('input, textarea, select')).toHaveLength(0);
    expect(view.find('[role="note"]')).toBeNull();
    fire(button(view, 'Edit'), 'click'); expect(props.onEdit).toHaveBeenCalledOnce();
    fire(view.byLabel('Close event details'), 'click'); expect(props.onClose).toHaveBeenCalledOnce();
  });

  it.each([['needs-action', 'Open the email to answer.'], ['tentative', 'You answered maybe.'], ['declined', 'You declined.']] as const)('says how the user answered: %s', (response, text) => {
    const view = render(<CalendarEventDetails {...props} occurrence={occurrence()} source={{ ...source, organizerName: undefined, response }} />);
    expect(view.container.textContent).toContain(`olga@example.com${text === 'Open the email to answer.' ? 'You have not answered yet. ' : ''}${text}`);
  });

  // Breaks: an answer still in the Outbox reads as given, or the user is asked for it again.
  it('says where an answer is that was not sent yet, beside the one the organizer has', () => {
    const text = (response: LocalCalendarEventSource['response']) => { const view = render(<CalendarEventDetails {...props} occurrence={occurrence()} source={{ ...source, response, unsentResponse: { response: 'declined', state: 'waiting' } }} />); const shown = view.container.textContent!; cleanup(); return shown; };
    expect(text('accepted')).toContain('You accepted.Your answer (Decline) is waiting in the Outbox.');
    expect(text('needs-action')).toContain('Your answer (Decline) is waiting in the Outbox.');
    expect(text('needs-action')).not.toContain('You have not answered yet.');
  });

  // Breaks (LT-122): "Tentative" stands above "You have not answered yet", as if the user had answered.
  it('calls a meeting tentative only when the user did', () => {
    const shown = (response: LocalCalendarEventSource['response']) => { const view = render(<CalendarEventDetails {...props} occurrence={occurrence({ status: 'tentative' })} source={{ ...source, response }} />); const lines = view.all('p').map(line => line.textContent); cleanup(); return lines; };
    expect(shown('needs-action')).not.toContain('Tentative');
    expect(shown('accepted')).not.toContain('Tentative');
    expect(shown('tentative')).toContain('Tentative');
  });

  // Breaks: a meeting that takes place without the user reads as called off, or a cancelled one still asks for an answer and promises a reminder.
  it('tells a declined meeting from a cancelled one, and asks for nothing on either', () => {
    const shown = (extra: Partial<LocalCalendarEventSource>, status: LocalCalendarEvent['status'] = 'cancelled') => { const view = render(<CalendarEventDetails {...props} occurrence={occurrence({ status })} source={{ ...source, ...extra }} />); const text = view.container.textContent!; cleanup(); return text; };
    const [declined, cancelled, both] = [shown({ response: 'declined' }), shown({ response: 'needs-action', cancelled: true }), shown({ response: 'declined', cancelled: true })];
    expect(declined).toContain('You declined this meeting.'); expect(declined).not.toContain('was cancelled');
    for (const text of [cancelled, both]) { expect(text).toContain('This event was cancelled.'); expect(text).not.toContain('declined'); }
    for (const text of [declined, cancelled, both]) { expect(text).toContain('Olga (olga@example.com)'); expect(text).not.toMatch(/10 min before|Reminder|answer/); }
    // A newer answer on its way is still said, and a meeting that stands keeps its reminder.
    expect(shown({ response: 'declined', unsentResponse: { response: 'accepted', state: 'waiting' } })).toContain('Your answer (Accept) is waiting in the Outbox.');
    expect(shown({ response: 'accepted' }, 'confirmed')).toContain('10 min before');
  });

  // Breaks: a meeting the organizer moved asks for an answer as if the user had never given one.
  it('says that the organizer changed the time after the answer', () => {
    const shown = (extra: Partial<LocalCalendarEventSource>) => { const view = render(<CalendarEventDetails {...props} occurrence={occurrence({ status: 'tentative' })} source={{ ...source, response: 'needs-action', ...extra }} />); const text = view.container.textContent!; cleanup(); return text; };
    expect(shown({ answerBeforeChange: 'accepted' })).toContain('The time changed after you accepted. Please answer again.');
    expect(shown({ answerBeforeChange: 'declined' })).toContain('The time changed after you declined. Please answer again.');
    expect(shown({ answerBeforeChange: 'tentative' })).toContain('The time changed after you answered maybe. Please answer again.');
    expect(shown({ answerBeforeChange: 'accepted' })).not.toContain('You have not answered yet.');
    // Answered again: only that answer counts.
    expect(shown({ answerBeforeChange: 'accepted', unsentResponse: { response: 'accepted', state: 'waiting' } })).not.toContain('The time changed');
  });

  // Breaks: a moved meeting reads "Tentative" and "You accepted." at once, and the user believes the new time is settled.
  it('says that the time changed after the user accepted, only while that is so', () => {
    const line = (status: LocalCalendarEvent['status'], response: LocalCalendarEventSource['response']) => {
      const view = render(<CalendarEventDetails {...props} occurrence={occurrence({ status })} source={{ ...source, response }} />);
      const text = view.container.textContent!; cleanup(); return text;
    };
    expect(line('tentative', 'accepted')).toContain('The time changed after you accepted. Reply to the email to answer.');
    expect(line('tentative', 'accepted')).not.toContain('You accepted.');
    expect(line('confirmed', 'accepted')).toContain('You accepted.');
    expect(line('tentative', 'tentative')).toContain('You answered maybe.');
  });

  // Breaks: "Open email" shows an empty page, because the email is not in the list that happens to be open or is another account's.
  it('opens the invitation by its account and conversation', async () => {
    const view = render(<CalendarEventDetails {...props} occurrence={occurrence()} source={source} />);
    fire(button(view, 'Open email'), 'click'); await settle();
    expect(resolveEmail).toHaveBeenCalledExactlyOnceWith({ accountId: 'work', emailId: 'mail', filename: undefined });
    expect(openEmail).toHaveBeenCalledExactlyOnceWith('mail', 'work', 'thread-of-mail');
  });

  // Breaks: the click does nothing at all when the email was deleted or the account removed.
  it('says so when the email cannot be opened, and can try again', async () => {
    resolveEmail.mockResolvedValueOnce({ success: false, error: 'gone' });
    const view = render(<CalendarEventDetails {...props} occurrence={occurrence()} source={source} />);
    fire(button(view, 'Open email'), 'click'); await settle();
    expect(view.find('[role="alert"]')?.textContent).toContain('This email could not be opened.');
    expect(openEmail).not.toHaveBeenCalled();
    fire(button(view, 'Open email'), 'click'); await settle();
    expect(view.find('[role="alert"]')).toBeNull(); expect(openEmail).toHaveBeenCalledOnce();
  });

  it('opens nothing once the card is closed', async () => {
    let answer!: (value: unknown) => void; resolveEmail.mockImplementationOnce(() => new Promise(done => { answer = done; }));
    const view = render(<CalendarEventDetails {...props} occurrence={occurrence()} source={source} />);
    fire(button(view, 'Open email'), 'click'); fire(button(view, 'Open email'), 'click'); expect(resolveEmail).toHaveBeenCalledOnce();
    view.unmount(); answer({ success: true, data: { emailId: 'mail', threadId: 't' } }); await settle();
    expect(openEmail).not.toHaveBeenCalled();
  });

  // Breaks: the card warns about a change but leads to the first invitation, not to the email with the new time.
  it('leads to the email whose change could not be applied', async () => {
    const view = render(<CalendarEventDetails {...props} occurrence={occurrence()} source={{ ...source, unreadChange: { emailId: 'newer', single: false } }} />);
    expect(view.find('[role="note"]')?.textContent).toContain('The organizer changed this meeting.');
    fire(button(view, 'Open the email with the change'), 'click'); await settle();
    expect(openEmail).toHaveBeenCalledExactlyOnceWith('newer', 'work', 'thread-of-newer');
  });
});

describe('joining an online meeting', () => {
  const meet = 'https://meet.google.com/abc-defg-hij';
  // Breaks: at the start of the meeting the user must copy a long link out of the notes.
  it.each([['the place', { location: meet }], ['the notes', { description: `Join: ${meet}` }], ['the invitation\'s own field', { meetingUrl: meet }]])('offers Join for a link in %s, and opens it through the link warning', (_name, value) => {
    const view = render(<CalendarEventDetails {...props} occurrence={occurrence(value)} source={source} />);
    expect(view.byLabel('Join Google Meet meeting')?.textContent).toBe('Join');
    fire(view.byLabel('Join Google Meet meeting'), 'click');
    expect(openExternal).toHaveBeenCalledExactlyOnceWith(meet);
  });
  // Breaks: Join opens whatever address a stranger put into the invitation, or a meeting that will not happen.
  it('offers no Join for another site or a cancelled meeting', () => {
    const view = render(<CalendarEventDetails {...props} occurrence={occurrence({ location: 'https://evil.example/meet.google.com/abc-defg-hij' })} />);
    expect(button(view, 'Join')).toBeNull(); view.unmount();
    expect(button(render(<CalendarEventDetails {...props} occurrence={occurrence({ status: 'cancelled', location: meet })} />), 'Join')).toBeNull();
  });
});

describe('putting a reminder off', () => {
  const NOW = at('2026-10-21T07:25');
  const snoozeReminder = vi.fn();
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(NOW); snoozeReminder.mockResolvedValue({ success: true, data: { dueAt: NOW + 5 * 60_000 } }); Object.assign(window.electronAPI, { calendar: { snoozeReminder } }); });
  afterEach(() => { vi.restoreAllMocks(); });
  const mount = (value = {}, extra = {}) => render(<CalendarEventDetails {...props} occurrence={occurrence(value)} {...extra} />);

  // Breaks: the user opens the reminder and cannot say "in five minutes again".
  it('offers 5 and 15 minutes once the reminder is due, and says when it comes', async () => {
    const view = mount();
    expect(view.byLabel('Remind me again')?.textContent).toBe('Remind me again in5 minutes15 minutes');
    fire(button(view, '5 minutes'), 'click'); await settle();
    expect(snoozeReminder).toHaveBeenCalledExactlyOnceWith({ occurrenceId: 'meeting', startMs: event.startMs, minutes: 5 });
    expect(view.find('[role="status"]')?.textContent).toMatch(/You will be reminded again at 1:00.PM\./);
  });
  // Breaks: a snooze that was not saved looks like one that was.
  it('says when it could not be set', async () => {
    const view = mount(); snoozeReminder.mockResolvedValueOnce({ success: false, error: 'This event is over by then.' });
    fire(button(view, '15 minutes'), 'click'); await settle();
    expect(view.find('[role="alert"]')?.textContent).toBe('This event is over by then.'); expect(view.find('[role="status"]')).toBeNull();
    snoozeReminder.mockRejectedValueOnce(new Error('sentinel')); fire(button(view, '5 minutes'), 'click'); await settle();
    expect(view.find('[role="alert"]')?.textContent).toBe('The reminder could not be set.');
  });
  it('offers it only while it makes sense', () => {
    const offered = (value = {}, extra = {}) => { const view = mount(value, extra); const text = view.byLabel('Remind me again')?.textContent ?? null; view.unmount(); return text; };
    expect(offered({ reminderMinutes: 0 })).toBeNull(); expect(offered({ reminderMinutes: null })).toBeNull(); expect(offered({ status: 'cancelled' })).toBeNull(); expect(offered({}, { outdated: true })).toBeNull();
    expect(offered({ startMs: NOW - 60_000, endMs: NOW + 10 * 60_000 })).toBe('Remind me again in5 minutes');
    expect(offered({ startMs: NOW - 60_000, endMs: NOW + 60_000 })).toBeNull();
  });
});

describe('the card of the user\'s own event', () => {
  // Breaks: a private event names an organizer, or offers an email it never had.
  it('has no organizer and no email', () => {
    const view = render(<CalendarEventDetails {...props} timeZone="Europe/Vilnius" calendar={undefined} occurrence={occurrence({ reminderMinutes: null, location: '', description: '' })} />);
    expect(view.container.textContent).toContain('On this device only.');
    expect(view.container.textContent).toContain('No reminder');
    expect(view.container.textContent).not.toMatch(/Organizer|Event time|Place|Notes/);
    expect(button(view, 'Open email')).toBeNull();
  });

  // Breaks: an invitation written in UTC, as most are, says "Organizer time: 07:30 UTC", which is nobody's clock (audit CAL-D17);
  // or a series in UTC names its UTC weekday as the user's.
  it('does not show UTC as somebody\'s time', () => {
    const utc = { timeZone: 'UTC', recurrence: { frequency: 'weekly' as const, interval: 1, weekDays: [3] } };
    const text = render(<CalendarEventDetails {...props} occurrence={occurrence(utc)} source={source} />).container.textContent!;
    expect(text).not.toContain('Organizer time'); expect(text).not.toContain('UTC');
    expect(text).toMatch(/RepeatEvery week(?! on)/);
  });

  it('says that it is cancelled, tentative, free, whole-day, repeating or one of a series', () => {
    const text = (value: Partial<LocalCalendarEvent>, extra = {}) => { const view = render(<CalendarEventDetails {...props} occurrence={occurrence(value)} {...extra} />); const result = view.container.textContent!; view.unmount(); return result; };
    expect(text({ status: 'cancelled' })).toContain('This event was cancelled.');
    expect(text({ status: 'tentative', busy: false })).toMatch(/Tentative.*Shown as free/s);
    expect(text({ timeZone: 'Europe/Vilnius' })).toContain(`Event time: ${clock('10:30')} Europe/Vilnius`);
    expect(text({ allDay: true, startDate: '2026-10-21', endDate: '2026-10-22', startMs: at('2026-10-20T21:00'), endMs: at('2026-10-21T21:00') })).toMatch(/Oct.*2026, all day/);
    // The meeting's Monday may be another day for the user, so the card does not name it.
    expect(text({ recurrence: { frequency: 'weekly', interval: 1, weekDays: [3] } })).toMatch(/RepeatEvery week(?! on)/);
    expect(text({ timeZone: 'Asia/Kolkata', recurrence: { frequency: 'weekly', interval: 1, weekDays: [3] } })).toContain('Every week on Wed');
    expect(text({ parentEventId: 'series', originalStartMs: 1 })).toContain('One meeting of a series');
    expect(text({}, { outdated: true })).toContain('has changed or was removed');
  });
});

it('describes how a series repeats', () => {
  expect(recurrenceLabel({ frequency: 'daily', interval: 1, count: 1 }, '2026-10-31')).toBe('Every day, once');
  expect(recurrenceLabel({ frequency: 'weekly', interval: 2, weekDays: [5, 1], count: 6 }, '2026-10-31')).toBe('Every 2 weeks on Mon, Fri, 6 times');
  expect(recurrenceLabel({ frequency: 'monthly', interval: 3, until: '2026-12-31' }, '2026-10-05')).toMatch(/^Every 3 months, until .*31.*2026|^Every 3 months, until Dec 31, 2026/);
});

// Breaks: "Every month" for a meeting on the 31st, which does not come in April, June, September, November and February (audit CAL-D23).
it('says which day some months do not have', () => {
  const monthly = (startDate: string, interval = 1, ownDays = true) => recurrenceLabel({ frequency: 'monthly', interval }, startDate, ownDays);
  expect(monthly('2026-01-31')).toBe('Every month on the 31st (skips shorter months)');
  expect(monthly('2026-01-30')).toBe('Every month on the 30th (skips shorter months)');
  expect(monthly('2026-01-29')).toBe('Every month on the 29th (skips shorter months)');
  expect(monthly('2026-01-28')).toBe('Every month');
  // Every twelfth December has a 31st, every sixth month from August does not.
  expect(monthly('2026-12-31', 12)).toBe('Every 12 months');
  expect(monthly('2026-08-31', 6)).toBe('Every 6 months on the 31st (skips shorter months)');
  // On another clock it may be the 1st.
  expect(monthly('2026-01-31', 1, false)).toBe('Every month (skips shorter months)');
  expect(recurrenceLabel({ frequency: 'daily', interval: 31 }, '2026-01-31')).toBe('Every 31 days');
});
