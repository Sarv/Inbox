import { findMeetingLink } from '@sarvinbox/core/meeting-link';
import { AlertTriangle, Bell, CalendarDays, Clock3, Mail, MapPin, Pencil, Repeat2, StickyNote, UserRound, type LucideIcon } from 'lucide-react';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import type { LocalCalendar, LocalCalendarEventSource, LocalCalendarOccurrence } from '../../types/local-calendar';
import { resolveInboxAssistantSource } from '../../utils/inbox-assistant-source';
import { clockTime, dateInTimeZone, SNOOZE_MINUTES } from '../../utils/local-calendar';
import { changedAfterAnswerText, unsentResponseText } from '../../utils/meeting-response';
import { openEmailFromNotification } from '../../utils/open-email-from-notification';

import { buttonClass, eventOwnTime, eventStanding, eventWhen, onOwnClock, recurrenceLabel, reminderLabel, unreadChangeText } from './calendar-view';
import { CalendarDrawer } from './CalendarDrawer';
import { JoinMeetingButton } from './JoinMeetingButton';

const RESPONSES: Record<LocalCalendarEventSource['response'], string> = {
  accepted: 'You accepted.',
  tentative: 'You answered maybe.',
  declined: 'You declined.',
  'needs-action': 'You have not answered yet. Open the email to answer.',
};

/** How the user answered. One meeting of a series they accepted can have been moved since: that time they have not seen. */
function responseText(source: LocalCalendarEventSource, status: LocalCalendarOccurrence['event']['status']): string {
  if (source.response === 'needs-action' && source.answerBeforeChange) return changedAfterAnswerText(source.answerBeforeChange);
  return source.response === 'accepted' && status === 'tentative' ? 'The time changed after you accepted. Reply to the email to answer.' : RESPONSES[source.response];
}

interface CalendarEventDetailsProps {
  occurrence: LocalCalendarOccurrence;
  /** The calendar the event is on, when it is still there. */
  calendar?: LocalCalendar;
  /** The user's own time zone. */
  timeZone: string;
  /** The invitation the event came from. */
  source?: LocalCalendarEventSource;
  /** The event was changed or removed while it was open: it is shown as it was, and cannot be edited. */
  outdated?: boolean;
  /** The editor is open on top of it. */
  covered?: boolean;
  onEdit: () => void;
  onClose: () => void;
}

function Row({ icon: Icon, label, children }: { icon: LucideIcon; label: string; children: ReactNode }) {
  return <div className="flex gap-3"><dt className="pt-0.5 text-muted-foreground"><Icon aria-hidden="true" className="h-4 w-4" /><span className="sr-only">{label}</span></dt><dd className="min-w-0 flex-1 space-y-0.5 break-words">{children}</dd></div>;
}

/** An event to read: what, when, where, who, and the email it came from. Editing it is a step of its own. */
export function CalendarEventDetails({ occurrence, calendar, timeZone, source, outdated = false, covered = false, onEdit, onClose }: CalendarEventDetailsProps) {
  const { event } = occurrence;
  const [error, setError] = useState<string | null>(null);
  const [opening, setOpening] = useState(false);
  const [snoozed, setSnoozed] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  const standing = eventStanding(event, source);
  const declined = standing === 'declined';
  const cancelled = declined || standing === 'cancelled';
  const ownTime = eventOwnTime(event, occurrence.startMs, timeZone);
  const changed = unreadChangeText(occurrence, source);
  const repeats = event.parentEventId ? 'One meeting of a series, with details of its own' : event.recurrence ? recurrenceLabel(event.recurrence, event.startDate ?? dateInTimeZone(event.startMs, event.timeZone), onOwnClock(event, occurrence.startMs, timeZone)) : null;
  const meeting = cancelled ? null : findMeetingLink(event.location, event.description, event.meetingUrl);
  // Once its reminder is due it can be put off, up to the end of the event.
  const now = Date.now();
  const due = event.reminderMinutes !== null && !cancelled && !outdated && occurrence.startMs - event.reminderMinutes * 60_000 <= now;
  const snoozes = due ? SNOOZE_MINUTES.filter(minutes => occurrence.endMs > now + minutes * 60_000) : [];
  const snooze = async (minutes: number) => {
    setError(null); setSnoozed(null);
    try {
      const result = await window.electronAPI.calendar.snoozeReminder({ occurrenceId: occurrence.occurrenceId, startMs: occurrence.startMs, minutes });
      if (!alive.current) return;
      if (result.success) setSnoozed(`You will be reminded again at ${clockTime(result.data.dueAt, timeZone)}.`);
      else setError(result.error);
    } catch { if (alive.current) setError('The reminder could not be set.'); }
  };
  const openEmail = async (emailId: string) => {
    if (!source || opening) return;
    setOpening(true); setError(null);
    try {
      // The email is usually not in the visible list, so it is opened by its conversation.
      const email = await resolveInboxAssistantSource({ accountId: source.accountId, emailId });
      if (alive.current) openEmailFromNotification(email.emailId, email.accountId, email.threadId);
    } catch { if (alive.current) setError('This email could not be opened. It may have been deleted, or its account removed.'); }
    finally { if (alive.current) setOpening(false); }
  };
  return <CalendarDrawer heading="Event details" summary={source ? 'From an invitation in your mail.' : 'On this device only.'} covered={covered} focusPanel onClose={onClose}>
    <div className="min-h-0 flex-1 space-y-4 overflow-y-auto px-5 py-5 text-sm">
      <h3 className={`break-words text-lg font-semibold leading-snug ${cancelled ? 'line-through' : ''}`}>{event.title}</h3>
      {cancelled && <p className={`font-medium ${declined ? 'text-muted-foreground' : 'text-destructive'}`}>{declined ? 'You declined this meeting.' : 'This event was cancelled.'}</p>}
      {outdated && <p role="note" className="font-medium text-amber-700 dark:text-amber-300">This event has changed or was removed. Open it again from the calendar.</p>}
      {changed && <div role="note" className="space-y-1 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3"><p className="flex gap-2 font-medium"><AlertTriangle aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />{changed}</p><button type="button" disabled={opening} onClick={() => void openEmail(source!.unreadChange!.emailId)} className="underline disabled:opacity-50">Open the email with the change</button></div>}
      {meeting && <JoinMeetingButton link={meeting} />}
      <dl className="space-y-4">
        <Row icon={Clock3} label="When"><p>{eventWhen(occurrence, timeZone)}</p>{ownTime && <p className="text-xs text-muted-foreground">{source ? 'Organizer' : 'Event'} time: {ownTime}</p>}{standing === 'tentative' && <p className="text-xs text-muted-foreground">Tentative</p>}</Row>
        {repeats && <Row icon={Repeat2} label="Repeat">{repeats}</Row>}
        {event.location && <Row icon={MapPin} label="Place">{event.location}</Row>}
        {source && <Row icon={UserRound} label="Organizer"><p>{source.organizerName ? `${source.organizerName} (${source.organizer})` : source.organizer}</p>{!cancelled && !(source.unsentResponse && source.response === 'needs-action') && <p className="text-xs text-muted-foreground">{responseText(source, event.status)}</p>}{source.unsentResponse && <p className="text-xs text-muted-foreground">{unsentResponseText(source.unsentResponse)}</p>}</Row>}
        {!cancelled && <Row icon={Bell} label="Reminder"><p>{event.reminderMinutes === null ? 'No reminder' : reminderLabel(event.reminderMinutes)}</p>
          {snoozes.length > 0 && <div role="group" aria-label="Remind me again" className="flex flex-wrap items-center gap-2 pt-1 text-xs text-muted-foreground"><span>Remind me again in</span>{snoozes.map(minutes => <button key={minutes} type="button" onClick={() => void snooze(minutes)} className="rounded-md border border-border px-2 py-1 text-foreground hover:bg-accent">{minutes} minutes</button>)}</div>}
          {snoozed && <p role="status" className="text-xs text-muted-foreground">{snoozed}</p>}
        </Row>}
        {calendar && <Row icon={CalendarDays} label="Calendar"><p className="flex items-center gap-2"><span aria-hidden="true" className="h-2.5 w-2.5 shrink-0 rounded-full" style={{ backgroundColor: calendar.color }} />{calendar.name}</p>{!event.busy && <p className="text-xs text-muted-foreground">Shown as free</p>}</Row>}
        {event.description && <Row icon={StickyNote} label="Notes"><p className="whitespace-pre-wrap">{event.description}</p></Row>}
        {event.privateNotes && <Row icon={StickyNote} label="Private notes"><p className="text-xs text-muted-foreground">Only you see these</p><p className="whitespace-pre-wrap">{event.privateNotes}</p></Row>}
      </dl>
    </div>
    <footer className="shrink-0 space-y-3 border-t border-border bg-background px-5 py-4">
      {error && <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
      <div className="flex flex-wrap items-center justify-end gap-2">
        {source && <button type="button" disabled={opening} onClick={() => void openEmail(source.emailId)} className={`${buttonClass} flex items-center gap-2`}><Mail aria-hidden="true" className="h-4 w-4" />Open email</button>}
        <button type="button" disabled={outdated} onClick={onEdit} className={`${buttonClass} flex items-center gap-2`}><Pencil aria-hidden="true" className="h-4 w-4" />Edit</button>
      </div>
    </footer>
  </CalendarDrawer>;
}
