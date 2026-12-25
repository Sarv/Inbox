import { Loader2, Trash2 } from 'lucide-react';
import { useEffect, useRef, useState, type FormEvent } from 'react';

import { useUnsavedText } from '../../hooks/useUnsavedText';
import { requestConfirm } from '../../store/confirm-service';
import type { LocalCalendar, LocalCalendarEventInput, LocalCalendarEventSource, LocalCalendarOccurrence, LocalCalendarPreferences, LocalCalendarRecurrence } from '../../types/local-calendar';
import { addLocalDays, CHANGED_MEETINGS_LOST, dateInTimeZone, defaultReminderMinutes, instantToWallClock, localDateDifference, localWeekDay, startOfLocalDate, validLocalDate, wallClockToInstant } from '../../utils/local-calendar';
import { currentTimeZoneName } from '../../utils/time-zone-names';

import { NEW_EVENT_MINUTES } from './calendar-new-event';
import { buttonClass, eventOwnTime, eventWhen, fieldClass, inputClass, monthDayName, onOwnClock, reminderChoices, reminderLabel, skippedMonthDay, unreadChangeText } from './calendar-view';
import { CalendarDrawer } from './CalendarDrawer';
import { TimeZoneInput } from './TimeZoneInput';

interface CalendarEventEditorProps {
  calendars: LocalCalendar[];
  preferences: LocalCalendarPreferences;
  date: string;
  /** Wall-clock minutes in the selected calendar time zone for a new event. */
  startMinute?: number;
  /** Used only when creating an event from the all-day row. */
  initialAllDay?: boolean;
  occurrence?: LocalCalendarOccurrence;
  /** The invitation the event came from. Its organizer owns the title, time and place. */
  source?: LocalCalendarEventSource;
  onClose: () => void;
  onSaved: () => void;
}

export function CalendarEventEditor({ calendars, preferences, date, startMinute, initialAllDay = false, occurrence, source, onClose, onSaved }: CalendarEventEditorProps) {
  const event = occurrence?.event;
  const invited = !!event && !!source;
  const eventZone = event?.timeZone ?? preferences.timeZone;
  const defaultCalendar = calendars.find(calendar => calendar.isDefault) ?? calendars[0];
  const [title, setTitle] = useState(event?.title ?? '');
  const [calendarId, setCalendarId] = useState(event?.calendarId ?? defaultCalendar?.id ?? '');
  // Times are shown and typed on the user's own clock. An event from another
  // zone keeps that zone, and its exact times, until another one is chosen here.
  const [timeZone, setTimeZone] = useState(preferences.timeZone);
  const [zoneChosen, setZoneChosen] = useState(false);
  const [allDay, setAllDay] = useState(event?.allDay ?? initialAllDay);
  const initialMinute = typeof startMinute === 'number' && Number.isInteger(startMinute) && startMinute >= 0 && startMinute < 1440 ? startMinute : 540;
  const wallTime = (minute: number) => `${addLocalDays(date, Math.floor(minute / 1440))}T${String(Math.floor((minute % 1440) / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;
  const [start, setStart] = useState(occurrence ? instantToWallClock(occurrence.startMs, preferences.timeZone) : wallTime(initialMinute));
  const [end, setEnd] = useState(occurrence ? instantToWallClock(occurrence.endMs, preferences.timeZone) : wallTime(initialMinute + NEW_EVENT_MINUTES));
  // The exact end behind an end field the editor moved along with the start.
  const [movedEndMs, setMovedEndMs] = useState<number | null>(null);
  const knownLength = useRef(0);
  const [startDate, setStartDate] = useState(occurrence ? dateInTimeZone(occurrence.startMs, eventZone) : date);
  const [endDate, setEndDate] = useState(occurrence ? addLocalDays(dateInTimeZone(occurrence.endMs, eventZone), event?.allDay ? -1 : 0) : date);
  const [description, setDescription] = useState(event?.description ?? '');
  const [location, setLocation] = useState(event?.location ?? '');
  const [busy, setBusy] = useState(event?.busy ?? true);
  const [status, setStatus] = useState(event?.status ?? 'confirmed');
  const [privateNotes, setPrivateNotes] = useState(event?.privateNotes ?? '');
  // Undefined until chosen: a new event follows the default, and a whole day has no useful one.
  const [reminder, setReminder] = useState<number | null | undefined>(event?.reminderMinutes);
  const reminderMinutes = reminder !== undefined ? reminder : allDay ? null : defaultReminderMinutes(preferences);
  const [frequency, setFrequency] = useState<LocalCalendarRecurrence['frequency'] | 'none'>(event?.recurrence?.frequency ?? 'none');
  const [interval, setInterval] = useState(event?.recurrence?.interval ?? 1);
  const [until, setUntil] = useState(event?.recurrence?.until ?? '');
  // Undefined until the user ticks a day: a series on one day of the week is on the day it starts, also when that is moved.
  const [chosenDays, setChosenDays] = useState(event?.recurrence?.weekDays && event.recurrence.weekDays.length > 1 ? event.recurrence.weekDays : undefined);
  const [scope, setScope] = useState<'occurrence' | 'series'>(event?.recurrence || event?.parentEventId ? 'occurrence' : 'series');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const alive = useRef(true);
  useEffect(() => { alive.current = true; return () => { alive.current = false; }; }, []);
  // Parent unmounts this drawer after a save; synchronous ownership prevents
  // another submit while the bridge is settling.
  const pending = useRef(false);
  const recurring = !!event?.recurrence || !!event?.parentEventId;
  const originalStartMs = scope === 'series' ? event?.startMs : occurrence?.startMs;
  const originalEndMs = scope === 'series' ? event?.endMs : occurrence?.endMs;
  /** A field that still reads like a time we know is that exact time, seconds and repeated hours included. */
  const exactInstant = (field: string, known: Array<number | null | undefined>) => known.find((ms): ms is number => typeof ms === 'number' && field === instantToWallClock(ms, timeZone)) ?? wallClockToInstant(field, timeZone);
  const startInstant = (field: string) => exactInstant(field, [originalStartMs]);
  const endInstant = (field: string) => exactInstant(field, [movedEndMs, originalEndMs]);
  const savedZone = zoneChosen ? timeZone : eventZone;
  // The day the event starts on in the zone it is saved in, which need not be the day on the clock the form shows.
  const startDays = (): number[] => {
    try { return [localWeekDay(allDay ? startDate : event && !zoneChosen ? dateInTimeZone(startInstant(start), savedZone) : start.slice(0, 10))]; }
    catch { return []; /* The start is not complete, or skipped by the clocks: saving says so. */ }
  };
  const weekDays = chosenDays ?? startDays();
  // Moving the start moves the end along, so the event stays as long as it was. An
  // end that was typed first, before the old start, is what the user meant: it stays.
  const changeStart = (next: string) => {
    setStart(next);
    // While a date is typed the field is empty; the length is the one from before that.
    try { knownLength.current = endInstant(end) - startInstant(start); } catch { /* Not complete, or skipped by the clocks. */ }
    const length = knownLength.current;
    try {
      const nextMs = startInstant(next);
      if (length <= 0 && nextMs < endInstant(end)) return;
      const nextEnd = nextMs + (length > 0 ? length : NEW_EVENT_MINUTES * 60_000);
      setEnd(instantToWallClock(nextEnd, timeZone)); setMovedEndMs(nextEnd);
    } catch { /* A time that is not complete, or that the clocks skip: saving says so. */ }
  };
  const changeEnd = (next: string) => { knownLength.current = 0; setEnd(next); };
  const changeStartDate = (next: string) => {
    setStartDate(next);
    if (!validLocalDate(next) || !validLocalDate(startDate) || !validLocalDate(endDate)) return;
    const days = localDateDifference(startDate, endDate);
    if (days >= 0 || next > endDate) setEndDate(addLocalDays(next, Math.max(0, days)));
  };
  const changeAllDay = (next: boolean) => {
    setAllDay(next);
    if (next) {
      const last = end.slice(0, 10);
      // An event that ends at midnight is not on the next day too.
      setStartDate(start.slice(0, 10)); setEndDate(end.endsWith('T00:00') && last > start.slice(0, 10) ? addLocalDays(last, -1) : last);
      return;
    }
    // Back to the times it had; a whole-day event had none.
    const timed = event ? !event.allDay : !initialAllDay;
    const nextStart = `${startDate}T${timed ? start.slice(11) : '09:00'}`;
    const nextEnd = `${endDate}T${timed ? end.slice(11) : '10:00'}`;
    setStart(nextStart);
    try { setEnd(nextEnd > nextStart ? nextEnd : instantToWallClock(wallClockToInstant(nextStart, timeZone) + NEW_EVENT_MINUTES * 60_000, timeZone)); } catch { setEnd(nextEnd); }
  };
  const switchScope = (value: 'occurrence' | 'series') => {
    try {
      if (event && occurrence) {
        const startMs = value === 'series' ? event.startMs : occurrence.startMs;
        const endMs = value === 'series' ? event.endMs : occurrence.endMs;
        // Compute every date before changing scope so an incomplete time zone
        // cannot leave a series edit using the occurrence's dates.
        const nextStart = instantToWallClock(startMs, timeZone);
        const nextEnd = instantToWallClock(endMs, timeZone);
        const nextStartDate = value === 'series' && event.startDate ? event.startDate : dateInTimeZone(startMs, eventZone);
        const exclusiveEnd = value === 'series' && event.endDate ? event.endDate : dateInTimeZone(endMs, eventZone);
        const nextEndDate = event.allDay ? addLocalDays(exclusiveEnd, -1) : exclusiveEnd;
        refilled.current = fields === untouched.current;
        setStart(nextStart); setEnd(nextEnd); setMovedEndMs(null); setStartDate(nextStartDate); setEndDate(nextEndDate);
      }
      setScope(value); setError(null);
    } catch {
      setError('Enter a valid time zone before changing which events to edit.');
    }
  };
  const close = () => { if (!pending.current) { alive.current = false; onClose(); } };
  // What the fields held when they were last filled in for the user.
  const fields = JSON.stringify([title, calendarId, timeZone, allDay, start, end, startDate, endDate, description, location, busy, status, privateNotes, reminder, frequency, interval, until, weekDays]);
  const untouched = useRef(fields);
  const refilled = useRef(false);
  const typed = !refilled.current && fields !== untouched.current;
  useEffect(() => { if (refilled.current) { refilled.current = false; untouched.current = fields; } });
  // Going elsewhere takes the form away as closing it does.
  useUnsavedText(typed);
  /** The X, Escape or a press beside the panel: any of them can be a slip, unlike Cancel. */
  const leave = async () => {
    if (pending.current) return;
    if (typed && !await requestConfirm({ title: 'Close without saving', message: 'Your changes to this event are not saved.', confirmLabel: 'Close without saving', destructive: true })) return;
    if (alive.current) close();
  };
  const save = async (submit: FormEvent) => {
    submit.preventDefault();
    if (pending.current || !title.trim() || !calendarId) return;
    pending.current = true; setSaving(true); setError(null);
    try {
      const startMs = allDay ? startOfLocalDate(startDate, savedZone) : startInstant(start);
      const endMs = allDay ? startOfLocalDate(addLocalDays(endDate, 1), savedZone) : endInstant(end);
      if (endMs <= startMs) throw new Error('The event end must be after its start.');
      const input: LocalCalendarEventInput = {
        ...(event ? { id: event.parentEventId ?? occurrence!.eventId, scope, ...(scope === 'occurrence' ? { occurrenceStartMs: event.originalStartMs ?? occurrence!.startMs } : {}) } : {}),
        calendarId, title: title.trim(), description, location, startMs, endMs, timeZone: savedZone, allDay, busy, status, reminderMinutes,
        ...(privateNotes.trim() ? { privateNotes } : {}), ...(event?.meetingUrl ? { meetingUrl: event.meetingUrl } : {}),
        ...(allDay ? { startDate, endDate: addLocalDays(endDate, 1) } : {}),
        ...(frequency !== 'none' && (!event || scope === 'series') ? { recurrence: { frequency, interval, ...(frequency === 'weekly' ? { weekDays, ...(event?.recurrence?.weekStart === undefined ? {} : { weekStart: event.recurrence.weekStart }) } : {}), ...(until ? { until } : {}), ...(event?.recurrence?.count && !until ? { count: event.recurrence.count } : {}) } } : {}),
      };
      let result = await window.electronAPI.calendar.saveEvent(input);
      if (!result.success && result.code === CHANGED_MEETINGS_LOST) {
        const confirmed = await requestConfirm({ title: 'Change the series', message: `${result.error} Continue?`, confirmLabel: 'Change series', destructive: true });
        if (!confirmed || !alive.current) return;
        result = await window.electronAPI.calendar.saveEvent({ ...input, dropChangedMeetings: true });
      }
      if (!result.success) throw new Error(result.error);
      if (alive.current) onSaved();
    } catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : 'Could not save the event.'); }
    finally { pending.current = false; if (alive.current) setSaving(false); }
  };
  const remove = async () => {
    if (!event || pending.current) return;
    const confirmed = await requestConfirm({ title: 'Delete event', message: !recurring ? 'Delete this event?' : scope === 'series' ? 'Delete this entire recurring series?' : 'Delete this event occurrence?', confirmLabel: 'Delete event', destructive: true });
    if (!confirmed || !alive.current || pending.current) return;
    pending.current = true; setSaving(true); setError(null);
    try {
      const result = await window.electronAPI.calendar.deleteEvent({ id: event.parentEventId ?? occurrence!.eventId, scope, ...(scope === 'occurrence' ? { occurrenceStartMs: event.originalStartMs ?? occurrence!.startMs } : {}) });
      if (!result.success) throw new Error(result.error);
      if (alive.current) onSaved();
    } catch (cause) { if (alive.current) setError(cause instanceof Error ? cause.message : 'Could not delete the event.'); }
    finally { pending.current = false; if (alive.current) setSaving(false); }
  };
  const shownStartMs = scope === 'series' ? event?.startMs : occurrence?.startMs;
  const ownTime = event && shownStartMs !== undefined && !zoneChosen ? eventOwnTime(event, shownStartMs, preferences.timeZone) : null;
  const otherDays = !!event && shownStartMs !== undefined && !zoneChosen && !onOwnClock(event, shownStartMs, preferences.timeZone);
  const changed = occurrence ? unreadChangeText(occurrence, source) : null;
  // The date the series is anchored to is the event's own: on another clock the form may show the day beside it.
  const startsOn = allDay ? startDate : start.slice(0, 10);
  const skippedDay = frequency === 'monthly' && startsOn && !otherDays ? skippedMonthDay(startsOn, interval) : null;
  const recurrenceUnit = frequency === 'weekly' ? 'weeks' : frequency === 'monthly' ? 'months' : 'days';
  const summary = invited ? 'The organizer sets the title, time and place.' : event?.parentEventId ? 'Changes apply to this occurrence.' : recurring ? 'Choose whether to edit this event or its series.' : 'Add the time, details and reminder.';
  return <CalendarDrawer heading={event ? 'Edit event' : 'New event'} summary={summary} busy={saving} focusPanel={invited} onClose={() => void leave()}>
      <form onSubmit={submit => void save(submit)} aria-busy={saving} className="flex min-h-0 flex-1 flex-col">
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-5">
          <fieldset disabled={saving} className="min-w-0 space-y-5">
            {invited ? <div className="space-y-1">
              <p className="text-base font-medium">{event.title}</p>
              <p className="text-sm text-muted-foreground">{eventWhen(occurrence!, preferences.timeZone)}</p>
              {ownTime && <p className="text-xs text-muted-foreground">Organizer time: {ownTime}</p>}
              {changed && <p role="note" className="text-sm font-medium text-amber-700 dark:text-amber-300">{changed}</p>}
              {event.location && <p className="break-words text-sm text-muted-foreground">{event.location}</p>}
            </div> : <label className={fieldClass}>Title<input autoFocus aria-label="Event title" placeholder="Add an event title" value={title} maxLength={240} required onChange={change => setTitle(change.target.value)} className={`${inputClass} text-base`} /></label>}
            <label className={fieldClass}>Calendar<select aria-label="Event calendar" value={calendarId} onChange={change => setCalendarId(change.target.value)} className={inputClass}>{calendars.map(calendar => <option key={calendar.id} value={calendar.id}>{calendar.name}</option>)}</select></label>
            {recurring && <label className={fieldClass}>Changes apply to<select aria-label="Event edit scope" value={scope} onChange={change => switchScope(change.target.value as 'occurrence' | 'series')} className={inputClass}><option value="occurrence">This occurrence</option>{!event?.parentEventId && <option value="series">Entire series</option>}</select></label>}
            {!invited && <fieldset className="min-w-0 space-y-3 border-t border-border pt-4">
              <legend className="float-left mb-3 w-full text-xs font-semibold text-muted-foreground">Date and time</legend>
              <label className="flex clear-both items-center gap-2 text-sm"><input type="checkbox" checked={allDay} onChange={change => changeAllDay(change.target.checked)} />All day</label>
              <div className="space-y-3">
                <label className={fieldClass}>Starts<input aria-label="Event start" type={allDay ? 'date' : 'datetime-local'} value={allDay ? startDate : start} onChange={change => allDay ? changeStartDate(change.target.value) : changeStart(change.target.value)} required className={inputClass} /></label>
                <label className={fieldClass}>{allDay ? 'Last day' : 'Ends'}<input aria-label="Event end" aria-describedby={allDay ? 'calendar-event-all-day-help' : undefined} type={allDay ? 'date' : 'datetime-local'} value={allDay ? endDate : end} onChange={change => allDay ? setEndDate(change.target.value) : changeEnd(change.target.value)} required className={inputClass} /></label>
              </div>
              {allDay && <p id="calendar-event-all-day-help" className="text-xs leading-5 text-muted-foreground">Includes every date from the start through the last day.</p>}
              <label className={fieldClass}>Time zone<TimeZoneInput label="Event time zone" describedBy="calendar-event-time-zone-help" value={timeZone} onChange={next => { setTimeZone(next); setZoneChosen(true); }} /></label>
              <p id="calendar-event-time-zone-help" className="text-xs leading-5 text-muted-foreground">Dates and times use this time zone. Type a city to find another one.{ownTime && ` Event time: ${ownTime}. The event keeps that time zone unless you change it here.`}</p>
            </fieldset>}
            <fieldset className="min-w-0 space-y-3 border-t border-border pt-4">
              <legend className="float-left mb-3 w-full text-xs font-semibold text-muted-foreground">{invited ? 'Remind' : 'Repeat and remind'}</legend>
              <div className="grid clear-both grid-cols-2 gap-3">
                {!invited && <label className={fieldClass}>Repeat<select aria-label="Event recurrence" aria-describedby={recurring && scope === 'occurrence' ? 'calendar-event-repeat-help' : undefined} value={frequency} disabled={recurring && scope === 'occurrence'} onChange={change => setFrequency(change.target.value as typeof frequency)} className={inputClass}><option value="none">Does not repeat</option><option value="daily">Daily</option><option value="weekly">Weekly</option><option value="monthly">Monthly</option></select></label>}
                <label className={fieldClass}>Reminder<select aria-label="Event reminder" value={reminderMinutes ?? 'none'} onChange={change => setReminder(change.target.value === 'none' ? null : Number(change.target.value))} className={inputClass}><option value="none">None</option>{reminderChoices(reminderMinutes).map(minutes => <option key={minutes} value={minutes}>{reminderLabel(minutes)}</option>)}</select></label>
              </div>
              {!invited && recurring && scope === 'occurrence' && <p id="calendar-event-repeat-help" className="text-xs leading-5 text-muted-foreground">The repeat schedule belongs to the entire series.</p>}
              {!invited && frequency !== 'none' && (!recurring || scope === 'series') && <fieldset className="min-w-0 space-y-3 rounded-lg border border-border bg-muted/20 p-3">
                <legend className="px-1 text-xs text-muted-foreground">Recurrence</legend>
                <label className={fieldClass}>Repeat every ({recurrenceUnit})<input aria-label="Recurrence interval" type="number" min={1} max={365} value={interval} onChange={change => setInterval(Number(change.target.value))} className={inputClass} /></label>
                {skippedDay && <p className="text-xs leading-5 text-muted-foreground">Months without a {monthDayName(skippedDay)} are skipped.</p>}
                {frequency === 'weekly' && <fieldset><legend className="mb-2 text-xs font-medium">Repeat on{otherDays && ` (days in ${currentTimeZoneName(event!.timeZone)})`}</legend><div className="flex flex-wrap gap-2">{['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].map((day, index) => <label key={day} className={`flex cursor-pointer items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs ${weekDays.includes(index) ? 'border-primary/40 bg-primary/5' : 'border-border'}`}><input type="checkbox" aria-label={`Repeat on ${day}`} checked={weekDays.includes(index)} onChange={change => setChosenDays(change.target.checked ? [...weekDays, index] : weekDays.filter(value => value !== index))} />{day}</label>)}</div></fieldset>}
                <label className={fieldClass}>Repeat until (optional)<input aria-label="Recurrence until" type="date" value={until} onChange={change => setUntil(change.target.value)} className={inputClass} /></label>
              </fieldset>}
            </fieldset>
            <fieldset className="min-w-0 space-y-3 border-t border-border pt-4">
              <legend className="float-left mb-3 w-full text-xs font-semibold text-muted-foreground">Details</legend>
              {invited ? <label className={`clear-both ${fieldClass}`}>Private notes<textarea aria-label="Private notes" aria-describedby="calendar-event-private-help" placeholder="Only you see these" value={privateNotes} maxLength={20000} rows={4} onChange={change => setPrivateNotes(change.target.value)} className={`${inputClass} resize-y`} /><span id="calendar-event-private-help" className="block font-normal text-muted-foreground">Never sent to the organizer, and kept when the meeting changes.</span></label> : <>
              <label className={`clear-both ${fieldClass}`}>Location<input aria-label="Event location" placeholder="Add a location or meeting link" value={location} maxLength={1000} onChange={change => setLocation(change.target.value)} className={inputClass} /></label>
              <label className={fieldClass}>Description<textarea aria-label="Event description" placeholder="Add notes" value={description} maxLength={20000} rows={3} onChange={change => setDescription(change.target.value)} className={`${inputClass} resize-y`} /></label>
              </>}
              <div className="grid grid-cols-2 items-end gap-3"><label className="flex min-h-10 items-center gap-2 text-sm"><input type="checkbox" aria-describedby="calendar-event-busy-help" checked={busy} onChange={change => setBusy(change.target.checked)} />Show as busy</label>{!invited && <label className={fieldClass}>Status<select aria-label="Event status" value={status} onChange={change => setStatus(change.target.value as typeof status)} className={inputClass}><option value="confirmed">Confirmed</option><option value="tentative">Tentative</option><option value="cancelled">Cancelled</option></select></label>}</div>
              <p id="calendar-event-busy-help" className="text-xs leading-5 text-muted-foreground">Busy events block suggested meeting times when this calendar is included in availability.</p>
            </fieldset>
          </fieldset>
        </div>
        <footer className="shrink-0 space-y-3 border-t border-border bg-background px-5 py-4">
          {error && <p role="alert" className="rounded-lg bg-destructive/10 p-3 text-sm text-destructive">{error}</p>}
          <div className="flex flex-wrap items-center justify-between gap-2">{event ? <button type="button" disabled={saving} onClick={() => void remove()} className="flex items-center gap-1.5 rounded-lg px-2 py-2 text-sm text-destructive hover:bg-destructive/10 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-destructive/40 disabled:opacity-50"><Trash2 aria-hidden="true" className="h-4 w-4" />Delete event</button> : <span />}<div className="ml-auto flex gap-2"><button type="button" disabled={saving} onClick={close} className={buttonClass}>Cancel</button><button type="submit" disabled={saving || !calendars.length || !title.trim()} className="flex items-center gap-2 rounded-lg bg-primary px-4 py-2 text-sm font-medium text-primary-foreground hover:opacity-90 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-primary/40 focus-visible:ring-offset-2 disabled:opacity-50">{saving && <Loader2 aria-hidden="true" className="h-4 w-4 animate-spin" />}Save event</button></div></div>
        </footer>
      </form>
  </CalendarDrawer>;
}
