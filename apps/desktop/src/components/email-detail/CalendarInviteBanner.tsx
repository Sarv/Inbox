import { createLogger } from '@sarvinbox/core/logger';
import { CalendarCheck, CalendarClock, CalendarPlus, Loader2, MapPin, Repeat, Users, X } from 'lucide-react';
import { useEffect, useMemo, useRef, useState } from 'react';

import type { LocalCalendarInvitation, LocalCalendarInvitationResponse } from '../../types/calendar-invitations';
import {
  formatEventRange,
  isInviteCancelled,
  parseCalendarInvite,
  type CalendarInvite,
} from '../../utils/calendar-invite';
import { answerKeptBackText, changedAfterAnswerText, deletedMeetingText, refusedInvitationText, RESPONSE_LABELS, SAYS_CANCELLED, unsentResponseText } from '../../utils/meeting-response';
import { UnscannedAttachmentNotice } from '../attachment-viewer/AttachmentDownloadStatus';
import { meetingRepeats } from '../calendar/calendar-view';
import { JoinMeetingButton } from '../calendar/JoinMeetingButton';
import { Tooltip } from '../Tooltip';

const log = createLogger('CalendarInvite');

const RESPONSES = ['accepted', 'tentative', 'declined'] as const;

/** Where the meeting stands on the calendar, in one line. */
function meetingStatus(meeting: LocalCalendarInvitation, oneMeeting: boolean): string {
  if (oneMeeting) {
    if (!meeting.eventId) return 'Not in your Inbox calendar: it was deleted there, or a later update may have replaced it';
    return meeting.response === 'declined' ? 'One meeting of a series you declined changed · Availability is free' : 'One meeting of the series changed · Inbox calendar updated';
  }
  if (meeting.cancelled) return 'Meeting cancelled · Inbox calendar updated';
  if (!meeting.eventId) return meeting.response === 'declined' ? 'Declined · Not in your Inbox calendar' : 'Not in your Inbox calendar: it was deleted there';
  if (meeting.response === 'needs-action') return meeting.unsentResponse?.state === 'waiting' ? 'Added to Inbox calendar · Your answer has not been sent yet' : 'Added to Inbox calendar · Awaiting your response';
  if (meeting.response === 'declined') return 'Declined · Availability is free';
  return `${meeting.response === 'accepted' ? 'Accepted' : 'Tentative'} · Inbox calendar updated`;
}

/** How the meeting repeats, as the calendar says it: an answer is for all of its dates. Null when it does not, or when the email is about one date. */
function repeatText(meeting: LocalCalendarInvitation | null, invite: CalendarInvite | null): string | null {
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  if (meeting?.startMs !== undefined) return meeting.repeats ? meetingRepeats(meeting.repeats, { startMs: meeting.startMs, timeZone: meeting.timeZone ?? timeZone, allDay: meeting.allDay ?? false }, timeZone) : null;
  if (!invite || invite.repeats === undefined) return null;
  return invite.repeats && invite.startMs !== null ? meetingRepeats(invite.repeats.rule, { startMs: invite.startMs, timeZone: invite.repeats.timeZone, allDay: invite.isAllDay }, timeZone) : 'Repeats';
}

interface CalendarInviteBannerProps {
  emailId: string;
  /**
   * Owning account of this email. Threaded to every calendar IPC so the main
   * process resolves the RIGHT per-account DB/engine — without it, an All-Inboxes
   * mail from a non-active account failed with "Email not found".
   */
  accountId?: string;
  /**
   * Raw ICS stored on the email row. A non-empty valid ICS is parsed locally
   * (fast, offline). `null`/`undefined` means "never checked" → fetch + parse the
   * message source once. An empty string is the "checked, no invite" sentinel.
   */
  calendarIcs?: string | null;
  /** Persisted flag: user has added this invite to their calendar (DB-backed). */
  calendarAdded?: boolean;
}

/**
 * Gmail-style calendar-invite card, shown above the message body when an email
 * carries a calendar invite. Renders the event time (in the viewer's local
 * timezone) and how it repeats, title, location, organizer and guest count. A
 * meeting that cannot go on the Inbox calendar gets an "Open in calendar app"
 * action instead, which hands the .ics to the OS default calendar app: whether
 * the user adds it there, the app never learns.
 *
 * Resolution order: parse the ICS captured on the row (local, offline); if
 * absent but the email has a `.ics` attachment (legacy mail synced before the
 * capture landed), fetch + backfill it via IPC. Renders nothing when there is no
 * parseable invite. Every field is rendered as escaped plain text.
 */
export function CalendarInviteBanner({ emailId, accountId, calendarIcs, calendarAdded }: CalendarInviteBannerProps) {
  const localInvite = useMemo(() => parseCalendarInvite(calendarIcs), [calendarIcs]);
  // Only fetch when the row has NEVER been checked (null/undefined). A stored ''
  // sentinel ("checked, no invite") or any stored string is left alone — no
  // repeat network per open.
  const canFetch = calendarIcs == null;

  const [fetchedInvite, setFetchedInvite] = useState<CalendarInvite | null>(null);
  /** The email has a calendar part that cannot be read, not none at all. */
  const [fetchedUnreadable, setFetchedUnreadable] = useState(false);
  const [opening, setOpening] = useState(false);
  const [added, setAdded] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const [unscannedOpen, setUnscannedOpen] = useState<{ emailId: string; accountId?: string }>();
  const [localMeeting, setLocalMeeting] = useState<LocalCalendarInvitation | null>(null);
  const [meetingChecked, setMeetingChecked] = useState(false);
  const [meetingError, setMeetingError] = useState<string | null>(null);
  /** Main's word on why this invitation is not on the calendar. */
  const [refusal, setRefusal] = useState<string | undefined>(undefined);
  const [responding, setResponding] = useState(false);
  const [sent, setSent] = useState(false);
  const identity = JSON.stringify([emailId, accountId]);
  const currentIdentity = useRef(identity);
  currentIdentity.current = identity;
  const activeOpen = useRef<symbol | undefined>(undefined);

  useEffect(() => {
    activeOpen.current = undefined;
    setOpening(false);
    setOpenError(null);
    setUnscannedOpen(undefined);
    setLocalMeeting(null);
    setMeetingChecked(false);
    setMeetingError(null);
    setRefusal(undefined);
    setSent(false);
    setResponding(false);
    return () => { activeOpen.current = undefined; };
  }, [identity]);

  // Mirror the DB-backed "added" flag (persists across reopen/restart). Local
  // state is updated optimistically on add/remove; this resyncs it per email.
  useEffect(() => {
    setAdded(Boolean(calendarAdded));
  }, [emailId, accountId, calendarAdded]);

  // Legacy fallback: the row was never checked (calendarIcs == null) — ask the
  // main process to extract the invite from the message source (catching unnamed
  // text/calendar parts too), backfill the row, and parse the returned ICS.
  useEffect(() => {
    setFetchedUnreadable(false);
    if (localInvite || !canFetch) {
      setFetchedInvite(null);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const res = await window.electronAPI.emails.getCalendarInvite(emailId, accountId);
        if (cancelled) return;
        const fetched = res.success && res.ics ? parseCalendarInvite(res.ics) : null;
        setFetchedInvite(fetched);
        setFetchedUnreadable(!!res.success && !!res.ics && !fetched);
      } catch {
        if (!cancelled) setFetchedInvite(null);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [emailId, accountId, localInvite, canFetch]);

  useEffect(() => {
    const api = window.electronAPI?.calendar;
    if (!accountId || !api?.invitation || (!calendarIcs && !localInvite && !fetchedInvite && !fetchedUnreadable)) return;
    let disposed = false;
    let generation = 0;
    const refresh = async () => {
      const current = ++generation;
      try {
        const result = await api.invitation({ accountId, emailId });
        if (disposed || current !== generation) return;
        if (result.success) { setLocalMeeting(result.data); setMeetingError(null); setRefusal(undefined); }
        else { setMeetingError(result.error); setRefusal(result.code); }
      } catch { if (!disposed && current === generation) setMeetingError('Could not update the Inbox calendar.'); }
      finally { if (!disposed && current === generation) setMeetingChecked(true); }
    };
    void refresh();
    const unsubscribe = api.onChanged(() => { void refresh(); });
    // An answer can leave the Outbox at any time: sent, given up on, or discarded there.
    const unsubscribeOutbox = window.electronAPI.outbox?.onChanged?.(() => { void refresh(); });
    return () => { disposed = true; unsubscribe(); unsubscribeOutbox?.(); };
  }, [accountId, emailId, calendarIcs, localInvite, fetchedInvite, fetchedUnreadable]);

  const invite = localInvite ?? fetchedInvite;
  const localFeatureEnabled = Boolean(accountId && window.electronAPI?.calendar?.invitation);
  if (!invite && !localMeeting) {
    if (!calendarIcs && !fetchedUnreadable) return null;
    // Without this line nobody would know that the email holds a meeting at all.
    return localFeatureEnabled && !meetingChecked ? null : <p role="note" className="mb-4 flex items-start gap-2 rounded-lg border border-border bg-muted/30 p-3 text-sm text-muted-foreground"><CalendarClock aria-hidden="true" className="mt-0.5 h-4 w-4 shrink-0" />This email has a calendar entry that could not be read. If it is a meeting, ask the organizer to send it again.</p>;
  }

  // Anyone can write that a meeting is cancelled; main knows whether it was its organizer.
  const saysCancelled = invite ? isInviteCancelled(invite) : false;
  const cancelled = localMeeting?.cancelled ?? (saysCancelled && !localFeatureEnabled);
  const timeRange = localMeeting?.startMs !== undefined
    ? formatEventRange(localMeeting.startMs, localMeeting.endMs ?? null, localMeeting.allDay ?? false, new Date(), localMeeting.timeZone)
    : !invite ? 'Meeting invitation' : invite.startMs === null ? 'Time not certain' : formatEventRange(invite.startMs, invite.endMs, invite.isAllDay);
  const zoneUnknown = localMeeting?.startMs === undefined && invite?.startMs === null && refusal !== 'TIME_ZONE_UNKNOWN';
  const summary = localMeeting?.title || invite?.summary;
  // Moved or otherwise changed by the organizer; the other meetings of its series are as they were.
  const oneMeeting = !!localMeeting && !localMeeting.cancelled && localMeeting.occurrenceStartMs !== undefined;
  // The answer the buttons show as given: one still in the Outbox is sent after the one the organizer has.
  const unsent = localMeeting && !localMeeting.cancelled && !oneMeeting ? localMeeting.unsentResponse : undefined;
  // Deleted in the calendar by the user: any answer that puts it back can be given again.
  const deleted = !!localMeeting && !localMeeting.cancelled && !oneMeeting && !localMeeting.eventId;
  // What still waits to say "I am coming" to it is refused when its turn comes, on every try.
  const keptBack = deleted && unsent && unsent.state !== 'unknown' && unsent.response !== 'declined' ? unsent.response : undefined;
  const answered = unsent?.state === 'waiting' && !keptBack ? unsent.response : localMeeting?.response;
  const repeats = repeatText(localMeeting, invite);

  const respond = async (response: LocalCalendarInvitationResponse) => {
    if (!accountId || responding) return;
    const requestIdentity = identity;
    setResponding(true); setMeetingError(null); setSent(false);
    try {
      const result = await window.electronAPI.calendar.respondToInvitation({ accountId, emailId, response });
      if (currentIdentity.current !== requestIdentity) return;
      if (result.success) { setLocalMeeting(result.data.invitation); setSent(result.data.delivery === 'sent'); }
      else { setMeetingError(result.error); setRefusal(undefined); }
    } catch { if (currentIdentity.current === requestIdentity) setMeetingError('Could not send your meeting response.'); }
    finally { if (currentIdentity.current === requestIdentity) setResponding(false); }
  };

  const openLocalMeeting = () => {
    if (localMeeting?.eventId && localMeeting.startMs !== undefined) window.dispatchEvent(new CustomEvent('sarvinbox:calendar-open', { detail: { eventId: localMeeting.eventId, startMs: localMeeting.firstShownMs ?? localMeeting.startMs } }));
  };

  const handleAddToCalendar = async () => {
    const request = Symbol('calendar-open');
    activeOpen.current = request;
    const isCurrent = () => currentIdentity.current === identity && activeOpen.current === request;
    setOpening(true);
    setOpenError(null);
    setUnscannedOpen(undefined);
    try {
      const res = await window.electronAPI.emails.openCalendarInvite(emailId, accountId);
      if (res.success) {
        void window.electronAPI.emails.setCalendarAdded(emailId, true, accountId);
        if (isCurrent()) {
          if (res.notScanned === true) setUnscannedOpen({ emailId, accountId });
          setAdded(true); // optimistic
        }
      } else if (isCurrent()) {
        setOpenError(
          res.noHandler
            ? 'No calendar app is set up to open this invite on your system.'
            : res.error || 'Could not open the invite.',
        );
      }
    } catch (error) {
      log.error('Open failed:', error);
      if (isCurrent()) setOpenError('Could not open the invite.');
    } finally {
      if (isCurrent()) {
        activeOpen.current = undefined;
        setOpening(false);
      }
    }
  };

  // Clears OUR "added" marker only — it does not remove the event from the OS
  // calendar (we have no write access there), so the button just resets.
  const handleClearAdded = () => {
    setAdded(false); // optimistic
    setOpenError(null);
    setUnscannedOpen(undefined);
    void window.electronAPI.emails.setCalendarAdded(emailId, false, accountId);
  };

  return (
    <div className="mb-4 rounded-lg border border-blue-500/30 bg-blue-500/[0.06] dark:bg-blue-400/[0.08] overflow-hidden">
      <div className="flex items-start gap-3 p-3">
        <div className="flex h-9 w-9 flex-shrink-0 items-center justify-center rounded-md bg-blue-500/15 text-blue-600 dark:text-blue-300">
          <CalendarClock className="h-5 w-5" />
        </div>

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-2">
            <span className="text-sm font-semibold text-foreground">{timeRange}</span>
            {cancelled && (
              <span className="rounded px-1.5 py-0.5 text-xs font-medium bg-red-500/15 text-red-600 dark:text-red-400">
                Cancelled
              </span>
            )}
          </div>

          {summary && (
            <div
              className={`mt-0.5 truncate text-sm ${
                cancelled ? 'text-muted-foreground line-through' : 'text-foreground'
              }`}
            >
              {summary}
            </div>
          )}

          {repeats && (
            <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <Repeat aria-hidden="true" className="h-3.5 w-3.5 flex-shrink-0" />
              <span>{repeats}</span>
            </div>
          )}

          {zoneUnknown && <p className="mt-1 text-xs text-muted-foreground">This invitation gives its time in a time zone Sarv Inbox does not know. Ask the organizer what time it is for you.</p>}

          {invite?.location && (
            <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <MapPin className="h-3.5 w-3.5 flex-shrink-0" />
              <span className="truncate">{invite.location}</span>
            </div>
          )}

          {invite && (invite.organizer || invite.attendeeCount > 0) && (
            <div className="mt-1 flex items-center gap-1.5 text-xs text-muted-foreground">
              <Users className="h-3.5 w-3.5 flex-shrink-0" />
              <span className="truncate">
                {invite.organizer}
                {invite.organizer && invite.attendeeCount > 0 ? ' · ' : ''}
                {invite.attendeeCount > 0
                  ? `${invite.attendeeCount} ${invite.attendeeCount === 1 ? 'guest' : 'guests'}`
                  : ''}
              </span>
            </div>
          )}

          {invite?.meeting && !cancelled && !saysCancelled && <div className="mt-3"><JoinMeetingButton link={invite.meeting} /></div>}

          {localMeeting ? (
            <div className="mt-3 space-y-2">
              <div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                <CalendarCheck className="h-3.5 w-3.5" />
                <span>{meetingStatus(localMeeting, oneMeeting)}</span>
                {localMeeting.eventId && !(localMeeting.cancelled && localMeeting.occurrenceStartMs !== undefined) && <button type="button" onClick={openLocalMeeting} className="underline underline-offset-2 hover:text-foreground">View in calendar</button>}
              </div>
              {localMeeting.answerBeforeChange && localMeeting.response === 'needs-action' && !localMeeting.cancelled && !oneMeeting && !unsent && <p role="note" className="text-xs font-medium text-amber-700 dark:text-amber-300">{changedAfterAnswerText(localMeeting.answerBeforeChange)}</p>}
              {oneMeeting && localMeeting.eventId && <p className="text-xs text-muted-foreground">To answer for this meeting only, reply to the email.</p>}
              {!localMeeting.cancelled && !oneMeeting && <div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="Respond to invitation">
                {RESPONSES.map(response => (
                  <button key={response} type="button" disabled={responding || (answered === response && !(deleted && response !== 'declined'))} aria-pressed={answered === response} onClick={() => { void respond(response); }} className="rounded-md border border-border bg-background px-3 py-1.5 text-xs font-medium text-foreground hover:bg-muted disabled:opacity-60">{RESPONSE_LABELS[response]}</button>
                ))}
                {responding && <span role="status" className="text-xs text-muted-foreground">Sending response…</span>}
              </div>}
              {deleted && (!unsent || keptBack) && <p className="text-xs text-muted-foreground">{deletedMeetingText(localMeeting.response)}</p>}
              {(unsent || (sent && localMeeting.response !== 'needs-action')) && <p role="status" className="text-xs text-muted-foreground">{keptBack ? answerKeptBackText(keptBack) : unsent ? unsentResponseText(unsent) : 'Response sent to the organizer.'}</p>}
            </div>
          ) : localFeatureEnabled && !meetingChecked ? <p role="status" className="mt-2 text-xs text-muted-foreground">Updating Inbox calendar…</p> : <div className="mt-2 flex items-center gap-2">
            {added ? (
              <span className="flex items-center gap-1 rounded-md bg-green-500/15 pl-2.5 pr-1 py-1 text-xs font-medium text-green-700 dark:text-green-400">
                <CalendarCheck className="h-3.5 w-3.5" />
                Opened in your calendar app
                <Tooltip content="Clear this mark. Your calendar app stays as it is." delayMs={40}>
                  <button
                    onClick={handleClearAdded}
                    aria-label="Clear the opened-in-calendar-app mark"
                    className="ml-0.5 rounded p-0.5 hover:bg-green-500/25 transition-colors"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </Tooltip>
              </span>
            ) : !saysCancelled && (
              <button
                onClick={handleAddToCalendar}
                disabled={opening}
                className="flex items-center gap-1.5 rounded-md bg-blue-500/15 px-2.5 py-1 text-xs font-medium text-blue-700 hover:bg-blue-500/25 disabled:opacity-60 dark:text-blue-300 transition-colors"
              >
                {opening ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <CalendarPlus className="h-3.5 w-3.5" />
                )}
                Open in calendar app
              </button>
            )}
            {openError && <span className="text-xs text-amber-600 dark:text-amber-400">{openError}</span>}
          </div>}
          {saysCancelled && localFeatureEnabled && meetingChecked && !localMeeting && <p role="note" className="mt-2 text-xs font-medium text-foreground">{SAYS_CANCELLED}</p>}
          {meetingError && <p role="alert" className="mt-2 text-xs text-amber-700 dark:text-amber-300">{refusedInvitationText(refusal, invite?.method) ?? meetingError}</p>}
          {unscannedOpen?.emailId === emailId && unscannedOpen.accountId === accountId && <UnscannedAttachmentNotice />}
        </div>
      </div>
    </div>
  );
}
