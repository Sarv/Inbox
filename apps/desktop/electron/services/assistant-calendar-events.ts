import type { LocalCalendarEvent, LocalCalendarRange, LocalCalendarSnapshot } from '../../src/types/local-calendar';

import type { InvitationSource } from './local-calendar-invitations';

/** A calendar event the Inbox Agent may see: one that came from a mail invitation, with the email it came from. */
export interface AssistantCalendarEvent extends InvitationSource {
  title: string;
  location: string;
  startMs: number;
  endMs: number;
  allDay: boolean;
  /** All-day events only: local dates, `endDate` exclusive. */
  startDate?: string;
  endDate?: string;
  status: LocalCalendarEvent['status'];
}

export interface AssistantCalendarSource {
  snapshot(range: LocalCalendarRange): LocalCalendarSnapshot;
  eventSources(): Map<string, InvitationSource>;
}

/**
 * The calendar's mail invitations in a range. Entries the user made themselves
 * are left out: the agent sends what it reads to the AI provider, and those
 * were never in the mail the user let it read.
 */
export function assistantCalendarEvents(source: AssistantCalendarSource, range: LocalCalendarRange): AssistantCalendarEvent[] {
  const origins = source.eventSources();
  return source.snapshot(range).occurrences.flatMap(({ eventId, startMs, endMs, event }) => {
    const origin = origins.get(eventId);
    return origin ? [{ ...origin, title: event.title, location: event.location, startMs, endMs, allDay: event.allDay, status: event.status,
      ...(event.allDay && event.startDate && event.endDate ? { startDate: event.startDate, endDate: event.endDate } : {}) }] : [];
  });
}
