/** Local calendar contracts shared by the renderer and main process. Times are epoch milliseconds. */
export interface LocalCalendar {
  id: string;
  name: string;
  color: string;
  provider: 'local';
  visible: boolean;
  blocksAvailability: boolean;
  isDefault: boolean;
}

export interface LocalCalendarRecurrence {
  frequency: 'daily' | 'weekly' | 'monthly';
  interval: number;
  /** Sunday = 0. Used for weekly recurrence. */
  weekDays?: number[];
  /** Sunday = 0. The day a week starts on, kept only where it changes the dates: every second week or more, and not Monday. */
  weekStart?: number;
  count?: number;
  /** Inclusive last local date, YYYY-MM-DD. */
  until?: string;
}

export interface LocalCalendarEvent {
  id: string;
  calendarId: string;
  title: string;
  description: string;
  location: string;
  startMs: number;
  endMs: number;
  timeZone: string;
  allDay: boolean;
  /** Exclusive end date for all-day events. */
  startDate?: string;
  endDate?: string;
  busy: boolean;
  status: 'confirmed' | 'tentative' | 'cancelled';
  reminderMinutes: number | null;
  recurrence?: LocalCalendarRecurrence;
  /** The user's own notes on a meeting an organizer owns. An organizer's update never touches them. */
  privateNotes?: string;
  /** The online meeting's link, when the invitation or file named it apart from the place and the notes. */
  meetingUrl?: string;
  excludedStarts?: number[];
  parentEventId?: string;
  originalStartMs?: number;
  updatedAt: number;
}

export interface LocalCalendarOccurrence {
  occurrenceId: string;
  eventId: string;
  startMs: number;
  endMs: number;
  event: LocalCalendarEvent;
}

export interface LocalCalendarPreferences {
  timeZone: string;
  workingDays: number[];
  workingStart: string;
  workingEnd: string;
  durationMinutes: number;
  bufferBeforeMinutes: number;
  bufferAfterMinutes: number;
  minimumNoticeMinutes: number;
  slotIntervalMinutes: number;
  /** Reminder for new events and for meetings the user accepted; null is None. Absent: never chosen, 10 minutes. */
  defaultReminderMinutes?: number | null;
}

export interface LocalCalendarRange { startMs: number; endMs: number }
/** The mail invitation an event came from, for the event's own page. */
export interface LocalCalendarEventSource {
  accountId: string;
  /** The latest email about the event. */
  emailId: string;
  organizer: string;
  organizerName?: string;
  response: 'needs-action' | 'accepted' | 'tentative' | 'declined';
  /** A newer answer that has not reached the organizer yet. */
  unsentResponse?: import('./calendar-invitations').LocalCalendarUnsentResponse;
  /** What the user had answered before the organizer changed the time. Only until they answer again. */
  answerBeforeChange?: import('./calendar-invitations').LocalCalendarInvitationResponse;
  /** The organizer cancelled it. An event with the status "cancelled" and without this is one the user declined. */
  cancelled?: true;
  /** The organizer sent a change the app could not apply, in this email: what is shown may be out of date. */
  unreadChange?: { emailId: string;
    /** About one meeting of the series, not all of it. */
    single: boolean;
    /** Which one (its start in the series), when known. */
    startMs?: number };
}
export interface LocalCalendarSnapshot {
  calendars: LocalCalendar[];
  preferences: LocalCalendarPreferences;
  occurrences: LocalCalendarOccurrence[];
  /** By event id: the events in `occurrences` that came from a mail invitation. */
  sources?: Record<string, LocalCalendarEventSource>;
}
export type LocalCalendarEventInput = Omit<LocalCalendarEvent, 'id' | 'updatedAt' | 'excludedStarts' | 'parentEventId' | 'originalStartMs'> & {
  id?: string;
  scope?: 'series' | 'occurrence';
  occurrenceStartMs?: number;
  /** The user agreed to lose the meetings changed one by one that have no place in the new schedule. */
  dropChangedMeetings?: boolean;
};
export interface LocalCalendarAvailabilityRequest extends LocalCalendarRange {
  durationMinutes?: number;
  timeZone?: string;
  limit?: number;
}
export interface LocalCalendarSlot extends LocalCalendarRange { label: string }
/** No private event titles or descriptions are exposed to the drafting model. */
export interface LocalCalendarAvailability extends LocalCalendarRange {
  status: 'ready' | 'no_calendars';
  checkedAt: number;
  timeZone: string;
  durationMinutes: number;
  calendarIds: string[];
  calendarNames: string[];
  scope: 'local-only';
  slots: LocalCalendarSlot[];
}
/** An event of an imported file that is not on the calendar, and why. */
export interface SkippedCalendarEntry { title: string;
  /** Local date, YYYY-MM-DD. */
  date?: string;
  reason: string }
export interface LocalCalendarImportResult { imported: number;
  /** Absent when everything in the file was imported. */
  skipped?: SkippedCalendarEntry[] }
export type CalendarResult<T> = { success: true; data: T } | { success: false; error: string;
  /** What to branch on, never the sentence. */
  code?: string };
export interface LocalCalendarOpenEvent { eventId: string; startMs: number; occurrenceId?: string }
export interface LocalCalendarAPI {
  invitation(request: import('./calendar-invitations').LocalCalendarInvitationEmailRequest): Promise<CalendarResult<import('./calendar-invitations').LocalCalendarInvitation | null>>;
  respondToInvitation(request: import('./calendar-invitations').LocalCalendarInvitationResponseRequest): Promise<CalendarResult<import('./calendar-invitations').LocalCalendarInvitationResponseResult>>;
  snapshot(range: LocalCalendarRange): Promise<CalendarResult<LocalCalendarSnapshot>>;
  saveCalendar(calendar: Omit<LocalCalendar, 'id' | 'provider'> & { id?: string }): Promise<CalendarResult<LocalCalendar>>;
  deleteCalendar(id: string): Promise<CalendarResult<null>>;
  saveEvent(event: LocalCalendarEventInput): Promise<CalendarResult<LocalCalendarEvent>>;
  deleteEvent(request: { id: string; scope?: 'series' | 'occurrence'; occurrenceStartMs?: number }): Promise<CalendarResult<null>>;
  savePreferences(preferences: LocalCalendarPreferences): Promise<CalendarResult<LocalCalendarPreferences>>;
  availability(request: LocalCalendarAvailabilityRequest): Promise<CalendarResult<LocalCalendarAvailability>>;
  importIcs(request: { calendarId: string; text: string }): Promise<CalendarResult<LocalCalendarImportResult>>;
  importFileIcs(request: { calendarId: string; text: string }): Promise<CalendarResult<LocalCalendarImportResult>>;
  /** Reminds of this meeting once more, 5 or 15 minutes from now. */
  snoozeReminder(request: { occurrenceId: string; startMs: number; minutes: number }): Promise<CalendarResult<{ dueAt: number }>>;
  exportIcs(request: { calendarId: string }): Promise<CalendarResult<{ text: string }>>;
  onChanged(listener: () => void): () => void;
  onOpenEvent(listener: (event: LocalCalendarOpenEvent) => void): () => void;
}
