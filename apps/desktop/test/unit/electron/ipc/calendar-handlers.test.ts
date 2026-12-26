import { getLogLevel, setLogLevel, setLogSink, UserFacingError } from '@sarvinbox/core';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, value?: unknown) => Promise<unknown>>(),
  frame: {}, sender: { mainFrame: {} as unknown, send: vi.fn() },
  getWindow: vi.fn(), getService: vi.fn(),
  invitationService: { lookup: vi.fn(), prepareResponse: vi.fn(), reserveResponseDelivery: vi.fn(), saveInvitedEvent: vi.fn(), eventSources: vi.fn() },
  mailProcess: vi.fn(), enqueue: vi.fn(), notifyOutbox: vi.fn(),
  storage: vi.fn(), accountEmail: vi.fn(),
  service: {
    snapshot: vi.fn(), saveCalendar: vi.fn(), deleteCalendar: vi.fn(),
    saveEvent: vi.fn(), deleteEvent: vi.fn(), savePreferences: vi.fn(),
    availability: vi.fn(), importIcs: vi.fn(), exportIcs: vi.fn(), snoozeReminder: vi.fn(),
  },
}));

vi.mock('electron', () => ({ ipcMain: { handle: (channel: string, handler: (event: unknown, value?: unknown) => Promise<unknown>) => h.handlers.set(channel, handler) } }));
vi.mock('../../../../electron/shared', () => ({ getMainWindow: h.getWindow, getStorageFor: h.storage }));
vi.mock('../../../../electron/services/local-calendar-service', () => ({ getLocalCalendarService: h.getService }));
vi.mock('../../../../electron/services/local-calendar-invitations', () => ({ getLocalCalendarInvitationService: () => h.invitationService }));
vi.mock('../../../../electron/services/calendar-mail-sync', () => ({ getCalendarMailSync: () => ({ process: h.mailProcess }) }));
vi.mock('../../../../electron/services/outbox-service', () => ({ getOutboxQueueForAccount: () => ({ enqueueAndSend: h.enqueue }), notifyOutboxChanged: h.notifyOutbox }));
vi.mock('../../../../electron/services/accounts-registry', () => ({ registryAccountEmail: h.accountEmail }));

import { captureLogs } from '../../../../../../packages/core/src/test-support/log-capture';
import { registerCalendarHandlers, RESPONSE_NOT_SENT } from '../../../../electron/ipc/calendar-handlers';

/** Planted in thrown errors: a table, a path and an invitation's text. None of it may reach an answer or app.log. */
const SENTINEL = 'sentinel: no such table local_calendar_events in /Users/sentinel/core.db; SUMMARY:Sentinel board meeting';
const CALENDAR_FAILED = 'The local calendar could not complete this request.';

const preferences = {
  timeZone: 'UTC', workingDays: [1, 2, 3, 4, 5], workingStart: '09:00', workingEnd: '17:00',
  durationMinutes: 30, bufferBeforeMinutes: 10, bufferAfterMinutes: 5, minimumNoticeMinutes: 60, slotIntervalMinutes: 15,
};
const calendar = { id: 'local-work', name: 'Work', color: '#2563eb', visible: true, blocksAvailability: true, isDefault: true };
const startMs = Date.parse('2026-10-21T10:00:00Z');
const event = {
  id: 'planning', calendarId: calendar.id, title: 'Planning', description: '', location: '',
  startMs, endMs: startMs + 3_600_000, timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: 15,
};
interface Route {
  channel: string;
  method: keyof typeof h.service;
  input: unknown;
  result: unknown;
  changed: boolean;
}
const routes: Route[] = [
  { channel: 'calendar:snapshot', method: 'snapshot', input: { startMs, endMs: startMs + 86_400_000 }, result: { calendars: [], preferences, occurrences: [] }, changed: false },
  { channel: 'calendar:saveCalendar', method: 'saveCalendar', input: calendar, result: { ...calendar, provider: 'local' }, changed: true },
  { channel: 'calendar:deleteCalendar', method: 'deleteCalendar', input: calendar.id, result: null, changed: true },
  { channel: 'calendar:saveEvent', method: 'saveEvent', input: event, result: { ...event, updatedAt: startMs }, changed: true },
  { channel: 'calendar:deleteEvent', method: 'deleteEvent', input: { id: event.id, scope: 'occurrence', occurrenceStartMs: startMs }, result: null, changed: true },
  { channel: 'calendar:savePreferences', method: 'savePreferences', input: preferences, result: preferences, changed: true },
  { channel: 'calendar:availability', method: 'availability', input: { startMs, endMs: startMs + 86_400_000, durationMinutes: 30, timeZone: 'UTC', limit: 5 }, result: { status: 'ready', slots: [] }, changed: false },
  { channel: 'calendar:importIcs', method: 'importIcs', input: { calendarId: calendar.id, text: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR' }, result: { imported: 2 }, changed: true },
  { channel: 'calendar:importFileIcs', method: 'importIcs', input: { calendarId: calendar.id, text: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR' }, result: { imported: 2 }, changed: true },
  { channel: 'calendar:snoozeReminder', method: 'snoozeReminder', input: { occurrenceId: 'event:1', startMs: 1, minutes: 5 }, result: { dueAt: 300_001 }, changed: false },
  { channel: 'calendar:exportIcs', method: 'exportIcs', input: { calendarId: calendar.id }, result: { text: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR' }, changed: false },
];
const mutations = routes.filter(route => route.changed);
const trusted = () => ({ sender: h.sender, senderFrame: h.frame });
const call = (route: Route, request = trusted(), input = route.input) => h.handlers.get(route.channel)!(request, input);

beforeEach(() => {
  vi.resetAllMocks(); h.handlers.clear(); h.sender.mainFrame = h.frame;
  h.getWindow.mockReturnValue({ webContents: h.sender }); h.getService.mockReturnValue(h.service);
  for (const route of routes) h.service[route.method].mockReturnValue(route.result);
  registerCalendarHandlers();
});

describe('trusted local calendar IPC', () => {
  it('registers the complete calendar surface without opening a profile', () => {
    expect([...h.handlers.keys()].sort()).toEqual([...routes.map(route => route.channel), 'calendar:invitation', 'calendar:respondToInvitation'].sort());
    expect(h.getService).not.toHaveBeenCalled(); expect(h.getWindow).not.toHaveBeenCalled();
  });

  // Regression: calendar data or writes must never be reachable from an extension iframe or another window.
  it.each(routes)('rejects foreign frames, foreign senders and a missing main window for $channel', async route => {
    for (const request of [
      { sender: h.sender, senderFrame: {} },
      { sender: { mainFrame: h.frame, send: h.sender.send }, senderFrame: h.frame },
      { sender: h.sender, senderFrame: undefined },
    ]) {
      expect(await h.handlers.get(route.channel)!(request, route.input)).toEqual({ success: false, error: 'Calendar requests must come from the main Sarv Inbox window.' });
    }
    h.getWindow.mockReturnValue(null);
    expect(await call(route)).toEqual({ success: false, error: 'Calendar requests must come from the main Sarv Inbox window.' });
    expect(h.getService).not.toHaveBeenCalled(); expect(h.sender.send).not.toHaveBeenCalled();
    for (const method of Object.values(h.service)) expect(method).not.toHaveBeenCalled();
  });

  it.each(routes)('passes the exact request and result through the owning service for $channel', async route => {
    expect(await call(route)).toEqual({ success: true, data: route.result });
    expect(h.service[route.method]).toHaveBeenCalledExactlyOnceWith(route.input);
    expect(h.getService).toHaveBeenCalledOnce();
    for (const other of routes.filter(other => other.method !== route.method)) expect(h.service[other.method]).not.toHaveBeenCalled();
    if (route.changed) expect(h.sender.send).toHaveBeenCalledExactlyOnceWith('calendar:changed');
    else expect(h.sender.send).not.toHaveBeenCalled();
  });

  // Changed deliberately (audit CAL-D19): the import itself leaves cancelled meetings out and names them, for every file (see local-calendar-file-import.test.ts).
  // Breaks: what was left out of an opened file is not passed on, or the window can claim what was left out.
  it('names what the import of an opened file left out', async () => {
    const event = (uid: string, ...extra: string[]) => ['BEGIN:VEVENT', `UID:${uid}`, `SUMMARY:${uid}`, 'DTSTART:20260106T100000Z', 'DTEND:20260106T110000Z', ...extra, 'END:VEVENT'];
    const text = ['BEGIN:VCALENDAR', 'VERSION:2.0', 'METHOD:REQUEST', ...event('Review'), ...event('Planning', 'STATUS:CANCELLED'), 'END:VCALENDAR'].join('\r\n');
    const run = () => h.handlers.get('calendar:importFileIcs')!(trusted(), { calendarId: calendar.id, text, skipped: [{ title: 'From the window', reason: 'x' }] });
    const skipped = [{ title: 'Planning', date: '2026-01-06', reason: 'This meeting was cancelled.' }];
    h.service.importIcs.mockReturnValueOnce({ imported: 1 }).mockReturnValueOnce({ imported: 1, skipped });
    expect(await run()).toEqual({ success: true, data: { imported: 1 } });
    expect(await run()).toEqual({ success: true, data: { imported: 1, skipped } });
    expect(h.service.importIcs.mock.calls[0]).toEqual([{ calendarId: calendar.id, text: expect.stringContaining('METHOD:PUBLISH') }]);
  });

  // Regression: a locked/unreadable profile must produce an error, rather than empty data or a change notification.
  it.each(routes)('serializes service errors without broadcasting a successful change for $channel', async route => {
    h.service[route.method].mockImplementationOnce(() => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_ERROR' }); });
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      // Changed deliberately (CASA 6.2.1): this used to return the error's message.
      expect(await call(route)).toEqual({ success: false, error: CALENDAR_FAILED });
      // One line in app.log says which channel failed and how, never the text.
      expect(logs.containing(`${route.channel} failed`)).toHaveLength(1);
      expect(logs.containing('SQLITE_ERROR')).toHaveLength(1);
      expect(logs.containing('entinel')).toEqual([]);
    } finally { logs.stop(); }
    expect(h.service[route.method]).toHaveBeenCalledExactlyOnceWith(route.input);
    expect(h.sender.send).not.toHaveBeenCalled();
  });

  // The calendar services word what the user must fix (a skipped local time,
  // a changed invitation) as UserFacingErrors: those still reach the editor.
  it.each(routes)('shows a sentence the calendar service wrote for the user on $channel', async route => {
    h.service[route.method].mockImplementationOnce(() => { throw new UserFacingError('Enter a valid date and time.'); });
    expect(await call(route)).toEqual({ success: false, error: 'Enter a valid date and time.' });
    expect(h.sender.send).not.toHaveBeenCalled();
  });

  it.each(['snapshot', 'saveEvent'] as const)('uses a safe fallback for a non-Error %s failure', async method => {
    const route = routes.find(route => route.method === method)!;
    h.service[method].mockImplementationOnce(() => { throw null; });
    expect(await call(route)).toEqual({ success: false, error: 'The local calendar could not complete this request.' });
    expect(h.sender.send).not.toHaveBeenCalled();
  });

  it('serializes a service-access failure before any calendar operation runs', async () => {
    h.getService.mockImplementationOnce(() => { throw new Error('Synthetic profile locked'); });
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await call(routes[0]!)).toEqual({ success: false, error: CALENDAR_FAILED });
    for (const method of Object.values(h.service)) expect(method).not.toHaveBeenCalled();
    expect(h.sender.send).not.toHaveBeenCalled();
  });

  // Regression: losing the window after a durable mutation must not tell the user that the saved write failed.
  it.each(mutations)('keeps a successful $channel result when its change broadcast cannot be delivered', async route => {
    h.sender.send.mockImplementationOnce(() => { throw new Error('Synthetic closed renderer'); });
    expect(await call(route)).toEqual({ success: true, data: route.result });
    expect(h.service[route.method]).toHaveBeenCalledExactlyOnceWith(route.input);
    h.service[route.method].mockClear(); h.sender.send.mockClear();
    h.getWindow.mockReset().mockReturnValueOnce({ webContents: h.sender }).mockReturnValueOnce(null);
    expect(await call(route)).toEqual({ success: true, data: route.result });
    expect(h.service[route.method]).toHaveBeenCalledExactlyOnceWith(route.input);
    expect(h.sender.send).not.toHaveBeenCalled();
  });

  it('waits for a successful save before acknowledging or broadcasting it', async () => {
    const route = routes.find(route => route.method === 'saveEvent')!;
    let finish!: (value: unknown) => void;
    h.service.saveEvent.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const response = call(route);
    expect(h.service.saveEvent).toHaveBeenCalledExactlyOnceWith(route.input);
    expect(h.sender.send).not.toHaveBeenCalled();
    finish(route.result);
    expect(await response).toEqual({ success: true, data: route.result });
    expect(h.sender.send).toHaveBeenCalledExactlyOnceWith('calendar:changed');
  });

  it('serializes an asynchronous rejected save without broadcasting', async () => {
    const route = routes.find(route => route.method === 'saveEvent')!;
    h.service.saveEvent.mockRejectedValueOnce(new Error('Synthetic save rejected'));
    // Changed deliberately (CASA 6.2.1): this used to return the error's message.
    expect(await call(route)).toEqual({ success: false, error: CALENDAR_FAILED });
    expect(h.sender.send).not.toHaveBeenCalled();
  });
});

describe('events that came from an invitation', () => {
  const invited = { ...event, id: 'invited' };
  const source = { accountId: 'a', emailId: 'm', organizer: 'organizer@example.com', response: 'accepted' };
  const snapshotOf = (...events: Array<Record<string, unknown>>) => ({ calendars: [], preferences, occurrences: events.map(value => ({ occurrenceId: `${String(value.id)}:1`, eventId: value.parentEventId ?? value.id, startMs, endMs: startMs + 1, event: value })) });

  // Breaks: a changed time of somebody else's meeting is saved in this calendar only.
  it('saves only the user\'s own fields of an invited meeting', async () => {
    h.invitationService.saveInvitedEvent.mockReturnValue(invited);
    expect(await h.handlers.get('calendar:saveEvent')!(trusted(), { ...invited, title: 'Changed' })).toEqual({ success: true, data: invited });
    expect(h.service.saveEvent).not.toHaveBeenCalled();
    expect(h.sender.send).toHaveBeenCalledWith('calendar:changed');
  });

  // Breaks: when the invitations cannot be read, an invited meeting is saved as if the user owned it.
  it('saves nothing when it cannot tell whose meeting it is', async () => {
    h.invitationService.saveInvitedEvent.mockImplementation(() => { throw new Error(SENTINEL); });
    expect(await h.handlers.get('calendar:saveEvent')!(trusted(), invited)).toEqual({ success: false, error: CALENDAR_FAILED });
    expect(h.service.saveEvent).not.toHaveBeenCalled();
  });

  // Breaks: an invited meeting cannot show its organizer or open its email, a
  // single meeting of a series least of all.
  it('sends the invitation behind each shown event, and no others', async () => {
    const snapshot = snapshotOf(invited, { ...event, id: 'single', parentEventId: 'series' }, event);
    h.service.snapshot.mockReturnValue(snapshot);
    h.invitationService.eventSources.mockReturnValue(new Map([['invited', source], ['series', source], ['elsewhere', source]]));
    expect(await h.handlers.get('calendar:snapshot')!(trusted(), {})).toEqual({ success: true, data: { ...snapshot, sources: { invited: source, series: source } } });
  });

  // Breaks: one unreadable invitation empties the whole calendar page.
  it('shows the calendar without them when the invitations cannot be read', async () => {
    h.service.snapshot.mockReturnValue(snapshotOf(invited));
    h.invitationService.eventSources.mockImplementation(() => { throw Object.assign(new Error(SENTINEL), { code: 'SQLITE_CORRUPT' }); });
    const logs = captureLogs({ setLogSink, setLogLevel, getLogLevel });
    try {
      expect(await h.handlers.get('calendar:snapshot')!(trusted(), {})).toEqual({ success: true, data: snapshotOf(invited) });
      expect(logs.containing('SQLITE_CORRUPT')).toHaveLength(1);
      expect(logs.containing('entinel')).toEqual([]);
    } finally { logs.stop(); }
  });
});

describe('meeting invitation IPC', () => {
  const request = { accountId: 'receiving-account', emailId: 'invite-email' };
  const invitation = { id: 'i1', title: 'Planning', accountEmail: 'recipient@sarv.com', response: 'needs-action' };
  const prepared = { invitation, invitationId: 'i1', versionToken: 'v1', accountId: request.accountId, accountEmail: invitation.accountEmail, organizer: 'organizer@example.com', subject: 'Accepted: Planning', replyIcs: 'BEGIN:VCALENDAR\r\nMETHOD:REPLY\r\nEND:VCALENDAR' };
  const invoke = (channel: string, value: unknown, event = trusted()) => h.handlers.get(channel)!(event, value);
  beforeEach(() => {
    h.storage.mockReturnValue({}); h.accountEmail.mockReturnValue(invitation.accountEmail);
    h.invitationService.lookup.mockReturnValue(invitation);
    h.invitationService.prepareResponse.mockReturnValue(prepared);
    h.invitationService.reserveResponseDelivery.mockReturnValue('delivery-1');
    h.enqueue.mockResolvedValue({ status: 'success' });
  });

  it.each(['calendar:invitation', 'calendar:respondToInvitation'])('rejects untrusted callers of %s', async channel => {
    expect(await invoke(channel, request, { sender: h.sender, senderFrame: {} })).toMatchObject({ success: false });
    expect(h.mailProcess).not.toHaveBeenCalled(); expect(h.enqueue).not.toHaveBeenCalled(); expect(h.invitationService.lookup).not.toHaveBeenCalled();
  });

  it('returns linked invitation metadata without sending or downloading mail', async () => {
    expect(await invoke('calendar:invitation', request)).toEqual({ success: true, data: invitation });
    expect(h.mailProcess).not.toHaveBeenCalled(); expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('processes the requested owning account before returning a newly discovered invitation', async () => {
    h.invitationService.lookup.mockReturnValueOnce(null);
    expect(await invoke('calendar:invitation', request)).toEqual({ success: true, data: invitation });
    expect(h.mailProcess).toHaveBeenCalledExactlyOnceWith(request.accountId, request.emailId, true);
  });

  // Changed deliberately (CAL-D3): the click no longer records the answer itself.
  // The send does, whenever it succeeds (calendar-response-outbox.test.ts), and
  // the window gets the invitation as it then is.
  it.each(['success', 'queued'])('sends an explicit RSVP through the receiving account (%s)', async status => {
    h.enqueue.mockImplementation(async () => { if (status === 'success') h.invitationService.lookup.mockReturnValue({ ...invitation, response: 'accepted' }); return { status }; });
    expect(await invoke('calendar:respondToInvitation', { ...request, response: 'accepted' })).toEqual({ success: true, data: { invitation: { ...invitation, response: status === 'success' ? 'accepted' : 'needs-action' }, delivery: status === 'success' ? 'sent' : 'queued' } });
    expect(h.enqueue).toHaveBeenCalledWith(expect.objectContaining({ accountId: request.accountId, from: invitation.accountEmail, to: [prepared.organizer], attachments: [{ filename: 'reply.ics', content: prepared.replyIcs, contentType: 'text/calendar; charset=utf-8; method=REPLY', encoding: 'utf-8' }] }));
    expect(h.invitationService.reserveResponseDelivery).toHaveBeenCalledExactlyOnceWith({ invitationId: 'i1', versionToken: 'v1', response: 'accepted' });
    expect(h.sender.send).toHaveBeenCalledWith('calendar:changed');
  });

  it('retains the previous response on permanent delivery failure', async () => {
    h.enqueue.mockResolvedValue({ status: 'failed', error: `550 5.1.1 Invalid recipient ${SENTINEL}` });
    // Changed deliberately (CASA 6.2.1): this used to return the outbox's error,
    // which quotes the mail server's reply.
    const answer = await invoke('calendar:respondToInvitation', { ...request, response: 'accepted' });
    expect(answer).toEqual({ success: false, error: RESPONSE_NOT_SENT });
    expect(JSON.stringify(answer)).not.toContain('entinel');
  });

  // An account that cannot be opened says so with a code the window can act
  // on, and nothing is queued for it.
  it('says the invitation account is unavailable, with its code', async () => {
    h.storage.mockReturnValue(undefined);
    expect(await invoke('calendar:respondToInvitation', { ...request, response: 'accepted' })).toEqual({
      success: false, error: 'The invitation account is not available.', code: 'ACCOUNT_UNAVAILABLE',
    });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  // An invitation the parser refused reads its own sentence only when our code
  // wrote it; ical.js's text (it quotes the invitation) reads the fallback.
  it('never shows the text of a failed invitation lookup', async () => {
    h.invitationService.lookup.mockReturnValue(undefined);
    h.mailProcess.mockRejectedValue(new Error(`invalid line ${SENTINEL}`));
    const answer = await invoke('calendar:invitation', request);
    expect(answer).toEqual({ success: false, error: CALENDAR_FAILED });
    expect(JSON.stringify(answer)).not.toContain('entinel');
  });

  it('rejects a changed account identity and malformed responses before enqueue', async () => {
    h.accountEmail.mockReturnValue('someone-else@sarv.com');
    expect(await invoke('calendar:respondToInvitation', { ...request, response: 'accepted' })).toMatchObject({ success: false });
    expect(await invoke('calendar:respondToInvitation', { ...request, response: 'send-all' })).toMatchObject({ success: false });
    expect(h.enqueue).not.toHaveBeenCalled();
  });

  it('does not enqueue twice while a response is sending', async () => {
    let finish!: (value: { status: string }) => void;
    h.enqueue.mockReturnValue(new Promise(resolve => { finish = resolve; }));
    const first = invoke('calendar:respondToInvitation', { ...request, response: 'accepted' });
    await Promise.resolve();
    expect(await invoke('calendar:respondToInvitation', { ...request, emailId: 'duplicate-delivery-email', response: 'declined' })).toMatchObject({ success: false, error: 'Your meeting response is already being sent.', code: 'ALREADY_IN_PROGRESS' });
    finish({ status: 'success' }); await first; expect(h.enqueue).toHaveBeenCalledOnce();
  });
});

describe('local calendar deletion identifiers', () => {
  const route = routes.find(route => route.method === 'deleteCalendar')!;
  it.each([undefined, null, '', 42, true, {}, [], 'x'.repeat(201)])('rejects invalid calendar id %j before deletion', async input => {
    expect(await h.handlers.get(route.channel)!(trusted(), input)).toEqual({ success: false, error: 'Choose a valid local calendar.' });
    expect(h.service.deleteCalendar).not.toHaveBeenCalled(); expect(h.sender.send).not.toHaveBeenCalled();
  });

  it('accepts a nonempty calendar id at the length boundary without truncation', async () => {
    const id = 'x'.repeat(200);
    expect(await call(route, trusted(), id)).toEqual({ success: true, data: null });
    expect(h.service.deleteCalendar).toHaveBeenCalledExactlyOnceWith(id);
    expect(h.sender.send).toHaveBeenCalledExactlyOnceWith('calendar:changed');
  });
});
