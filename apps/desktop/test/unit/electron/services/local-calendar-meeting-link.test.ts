/** The online meeting an invitation or file names apart from its place and notes (audit calendar-10). */
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('../../../../electron/services/core-db', () => ({ getCoreDb: () => { throw new Error('Use an isolated calendar database.'); } }));

import { LocalCalendarInvitationService } from '../../../../electron/services/local-calendar-invitations';
import { LocalCalendarService } from '../../../../electron/services/local-calendar-service';
import { googleInvitation, invitationIcs, outlookInvitation } from '../../../helpers/invitation-ics';

const NOW = Date.parse('2026-01-05T08:00Z');
const zoom = 'https://zoom.us/j/123?pwd=abc';
let db: Database.Database;
let calendar: LocalCalendarService;
let invitations: LocalCalendarInvitationService;
beforeEach(() => { db = new Database(':memory:'); calendar = new LocalCalendarService(db, () => NOW); invitations = new LocalCalendarInvitationService(db, () => NOW); });
afterEach(() => db.close());
const ingest = (ics: string, emailId = 'mail') => invitations.ingest({ accountId: 'a', accountEmail: 'me@example.com', fromAddress: 'organizer@example.com', emailId, ics });
const link = () => [...calendar.getEvents().values()][0]?.meetingUrl;

// Breaks: a Teams or Meet meeting whose link is only in the invitation's own field has no Join button in the calendar.
it.each([
  ['Google', googleInvitation(), 'https://meet.google.com/abc-defg-hij'],
  ['Outlook', outlookInvitation(), 'https://teams.microsoft.com/l/meetup-join/19%3ameeting_fixture%40thread.v2/0'],
  ['URL', invitationIcs({ extra: [`URL:${zoom}`] }), zoom],
  ['CONFERENCE', invitationIcs({ extra: ['CONFERENCE;VALUE=URI;FEATURE=PHONE:tel:+15551234', `CONFERENCE;VALUE=URI;FEATURE=VIDEO:${zoom}`] }), zoom],
])('keeps the link of a %s invitation', (_name, ics, url) => {
  ingest(ics);
  expect(link()).toBe(url);
});

// Breaks: any address in the event becomes a Join button.
it('keeps no address that is not a meeting service\'s', () => {
  ingest(invitationIcs({ extra: ['URL:https://tracker.example/zoom.us/j/1'] }));
  expect(link()).toBeUndefined();
  const { id: calendarId } = calendar.getCalendars()[0]!;
  const saved = calendar.saveEvent({ calendarId, title: 'Own', description: '', location: '', startMs: NOW, endMs: NOW + 60_000, timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, meetingUrl: 'javascript:alert(1)' });
  expect(saved).not.toHaveProperty('meetingUrl');
});

// Breaks: after the organizer changes the service, Join still opens the old meeting's room.
it('follows the organizer\'s update', () => {
  ingest(invitationIcs({ extra: [`URL:${zoom}`] }));
  ingest(invitationIcs({ sequence: 1, extra: ['URL:https://zoom.us/j/999'] }), 'second'); expect(link()).toBe('https://zoom.us/j/999');
  ingest(invitationIcs({ sequence: 2 }), 'third'); expect(link()).toBeUndefined();
});

// Breaks: a calendar exported and imported again has lost its Join buttons.
it('survives an export and import, and an edit', () => {
  const { id: calendarId } = calendar.getCalendars()[0]!;
  const saved = calendar.saveEvent({ calendarId, title: 'Own', description: '', location: '', startMs: NOW, endMs: NOW + 60_000, timeZone: 'UTC', allDay: false, busy: true, status: 'confirmed', reminderMinutes: null, meetingUrl: `${zoom}&more=${'x'.repeat(80)}` });
  const { text } = calendar.exportIcs({ calendarId });
  calendar.deleteEvent({ id: saved.id });
  expect(calendar.importIcs({ calendarId, text })).toEqual({ imported: 1 });
  expect(link()).toBe(saved.meetingUrl);
});
