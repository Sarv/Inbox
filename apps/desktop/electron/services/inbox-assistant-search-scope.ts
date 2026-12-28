import { trimCharsEnd } from '@sarvinbox/core';

import { addLocalDays, dateInTimeZone, localWeekDay, startOfLocalDate, validLocalDate, validateTimeZone } from '../../src/utils/local-calendar';

import { INBOX_ASSISTANT_FOLLOWUP_SEPARATOR, inboxAssistantExplicitIntent } from './inbox-assistant-context';

export interface InboxAssistantSearchScope {
  /** Message-date filters (YYYY-MM-DD, before exclusive). Empty when the question's date is an event's. */
  filters: { after?: string; before?: string };
  /**
   * Inclusive Unix-second boundaries for message receipt/sending dates, not event
   * times. For an event question it is the bounded window searched AROUND the
   * event (invites and reminders arrive earlier), widened to all dates when
   * nothing in it matches.
   */
  timeWindow?: { dateFrom: number; dateTo: number; timeZone: string; label: string };
  /** What the question's date describes: when mail was sent or received, or when the event it asks about happens. */
  dateSubject?: 'message' | 'event';
  /** The event's local days. Ranks mail that mentions them; never excludes mail. */
  eventWindow?: InboxAssistantEventWindow;
  topicTerms: string[];
  /** Every group is required; alternatives within one group are equivalent search terms. */
  topicGroups: string[][];
  queryTerms: string[];
  intent?: 'sent' | 'all';
  meetingIntent: boolean;
  invitationIntent?: boolean;
}

const STOP_WORDS = new Set(('a about all am an and any are as at be been both by can check could did do does each email emails find for from get give had has have how i if in information is it just know latest list look mail mails me message messages more my of on only or our please recent regarding related search see send sent show some tell than that the their them there these they this those to us was we were what when where whether which who why will with would you your read summarize summarise explain extract full complete original again '
  + 'today yesterday tomorrow week weeks month months day days past last next current currently morning afternoon evening tonight monday tuesday wednesday thursday friday saturday sunday january february march april may june july august september october november december').split(/\s+/));
const MEETING_WORDS = ['meeting', 'meetings', 'invite', 'invites', 'invitation', 'invitations', 'appointment', 'appointments'];
const MEETING_SEARCH_TERMS = ['meeting', 'invitation', 'invite', 'appointment'];
/**
 * Paired with a subject ("Anthropic chat"): mail about a meeting that never
 * says "meeting" ("Chat with Kevin | Anthropic is about to start") is found by
 * its own search, not only by the subject's, whose rows can all be newer mail.
 * Alone they would find every chat and call, so only with a subject.
 */
const ANCHORED_MEETING_SEARCH_TERMS = [...MEETING_SEARCH_TERMS, 'call', 'chat', 'session'];
const MEETING_QUALIFIERS = new Set([...MEETING_WORDS,
  'calendar', 'calendars', 'confirmation', 'confirmations', 'scheduled', 'schedule', 'scheduling',
  'received', 'receive', 'receiving', 'arrived', 'arrive', 'arriving', 'came', 'come', 'coming', 'got', 'found',
  'incoming', 'inbound', 'outgoing', 'new', 'upcoming', 'available', 'inbox', 'inboxes', 'account', 'accounts', 'selected', 'connected',
  'create', 'make', 'prepare', 'generate', 'summary', 'summaries', 'recap', 'overview', 'report', 'reports', 'details', 'info', 'share',
  'mentioned', 'mention', 'mentions', 'contained', 'contains', 'containing',
  // What the question asks ABOUT the meeting. "What time was the meeting with
  // Anthropic" needs mail about that meeting, not mail containing "time".
  'time', 'times', 'timing', 'date', 'dates', 'day', 'location', 'venue', 'place', 'link', 'join', 'joining',
  'start', 'starts', 'started', 'starting', 'end', 'ends', 'ended', 'duration', 'long', 'held', 'happen', 'happened',
  'attend', 'attended', 'attending', 'organized', 'organised', 'organizer', 'organiser', 'agenda',
  // How a question (or the agent's rewording of one) names the mail it wants:
  // "the reminder for the meeting", "the invite, including the agenda". None
  // is the topic, and as a required word each rejected the mail about it.
  'reminder', 'reminders', 'notification', 'notifications', 'alert', 'alerts', 'event', 'events',
  'call', 'calls', 'including', 'include', 'includes', 'included', 'its', 'either',
  // Which meeting, not what it was about: "the most recent completed one".
  'most', 'one', 'ones', 'completed', 'previous', 'occurred', 'occur', 'take', 'took', 'taken', 'exact', 'exactly', 'participant', 'participants',
]);

/**
 * Mail that reads as a meeting without saying "meeting": "Chat with Kevin |
 * Anthropic … is about to start", a booking, a call, a session, or a video-call
 * link. A meeting question's meeting-word group accepts it, as it accepts
 * calendar data. Fixed literals, so linear in the text.
 *
 * Words that name a kind of meeting ("call", "session", "booking") count only
 * in the subject, or as "<kind> with …" in the body: a card or bank notice for
 * a payment to a company says "call us at", "your session" or "events" in its
 * small print, and as meeting mail it crowded out the reminder (2026-12-22).
 */
const MEETING_KIND = String.raw`(?:calls?|chats?|sessions?|syncs?|catch[- ]?ups?|interviews?|demos?|webinars?|events?|conferences?|bookings?|booked|reservations?)`;
const MEETING_SUBJECT = new RegExp(String.raw`\b${MEETING_KIND}\b`, 'i');
const MEETING_TEXT = new RegExp([
  // "Chat with Kevin", never "chat with our support team" or "call with us".
  String.raw`\b(?:call|chat|session|sync|catch[- ]?up|interview|demo|webinar)\s+with\s+(?!(?:our|the|a|an|us|me|support|customer|one|someone|any)\b)`,
  String.raw`\b(?:about to start|starting soon|starts in \d|is starting now|has started|join(?:ing)? (?:the |your |this )?(?:call|meeting|session|chat))\b`,
  String.raw`\b(?:booking (?:is )?confirmed|your booking|you(?:'re| are) booked)\b`,
  String.raw`\b(?:meet\.google\.com|zoom\.us|teams\.microsoft\.com|teams\.live\.com|webex\.com)\b`,
].join('|'), 'i');

export function inboxAssistantMeetingEvidence(subject: string, text: string): boolean {
  return MEETING_SUBJECT.test(subject.slice(0, 2_000)) || MEETING_TEXT.test(text.slice(0, 48_000));
}

/**
 * Whether mail was sent when mail about an event is: from two weeks before its
 * first day to the end of its last (an invitation, a booking, a reminder, a
 * "starting now"). Ranks those above mail that only names the same company.
 */
export function inboxAssistantSentNearEvent(window: InboxAssistantEventWindow | undefined): ((sentSeconds: number) => boolean) | undefined {
  if (!window) return undefined;
  const from = startOfLocalDate(addLocalDays(window.after, -14), window.timeZone) / 1000;
  const to = startOfLocalDate(window.before, window.timeZone) / 1000;
  return sent => sent >= from && sent < to;
}

/** Whether a scope topic group is the meeting-word group (rather than an anchor such as "Anthropic"). */
export function isInboxAssistantMeetingGroup(group: string[]): boolean {
  return group.some(term => MEETING_WORDS.includes(term.toLowerCase()));
}

export interface InboxAssistantEventWindow {
  /** Local dates, YYYY-MM-DD; before is exclusive. */
  after: string;
  before: string;
  timeZone: string;
  label: string;
}

/**
 * How far before and after an event's day mail about it is searched first. An
 * invitation can arrive weeks ahead and a reminder the day before; notes and
 * reschedules follow it. Outside this window the search widens to all dates
 * rather than conclude the mail does not exist.
 */
export const EVENT_MAIL_LOOKBACK_DAYS = 60;
export const EVENT_MAIL_FOLLOWUP_DAYS = 7;

/**
 * Words that make a date about the MAIL ("invites I received yesterday", "what
 * did Bob send today"): the date filters messages. Without one, a meeting
 * question's date is the meeting's ("the meeting with Anthropic yesterday").
 */
const MESSAGE_DATE_CUES = /\b(?:received|receive|receiving|got|get|getting|arrived|arrive|arriving|came|come|coming|sent|send|sending|emailed|mailed|delivered|forwarded|replied|inbox|inboxes)\b/i;
const EVENT_WORDS = /\b(?:meetings?|appointments?|calls?|events?|webinars?|interviews?|demos?|calendar)\b/i;

const MONTH_PATTERN = '(jan(?:uary)?|feb(?:ruary)?|mar(?:ch)?|apr(?:il)?|may|june?|july?|aug(?:ust)?|sep(?:t(?:ember)?)?|oct(?:ober)?|nov(?:ember)?|dec(?:ember)?)';
const MONTH_KEYS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const MONTH_NAMES = ['January', 'February', 'March', 'April', 'May', 'June', 'July', 'August', 'September', 'October', 'November', 'December'];

function isoDate(year: number, month: number, day: number): string | undefined {
  const value = `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
  return validLocalDate(value) ? value : undefined;
}

/** A date written with a month name, and where its year (if any) sits in the text. */
export interface InboxAssistantWrittenDate {
  month: number;
  day: number;
  year?: number;
  /** Offsets of the year's digits, when the date has one. */
  yearStart?: number;
  yearEnd?: number;
}

const MONTH_FIRST = new RegExp(`\\b${MONTH_PATTERN}\\.?\\s+(\\d{1,2})(?:st|nd|rd|th)?\\b(?:,?\\s+(\\d{4})\\b)?`, 'gi');
const DAY_FIRST = new RegExp(`\\b(\\d{1,2})(?:st|nd|rd|th)?\\s+(?:of\\s+)?${MONTH_PATTERN}\\b\\.?(?:,?\\s+(\\d{4})\\b)?`, 'gi');

/**
 * Dates written with a month name, either way round ("December 21, 2026",
 * "Dec 21", "21st of December 2026"). The question's dates and the answer
 * checker's both read them here. Fixed patterns, so linear in the text.
 */
export function inboxAssistantWrittenDates(text: string): InboxAssistantWrittenDate[] {
  const month = (name: string) => MONTH_KEYS.indexOf(name.slice(0, 3).toLowerCase()) + 1;
  const found: InboxAssistantWrittenDate[] = [];
  const push = (match: RegExpMatchArray, monthName: string, day: string, year: string | undefined) => {
    const date: InboxAssistantWrittenDate = { month: month(monthName), day: Number(day) };
    if (year) {
      const yearStart = match.index! + match[0].lastIndexOf(year);
      Object.assign(date, { year: Number(year), yearStart, yearEnd: yearStart + year.length });
    }
    found.push(date);
  };
  for (const match of text.matchAll(MONTH_FIRST)) push(match, match[1]!, match[2]!, match[3]);
  for (const match of text.matchAll(DAY_FIRST)) push(match, match[2]!, match[1]!, match[3]);
  return found;
}

/** Calendar dates written out in the question ("December 21, 2026", "21 Dec", "2026-12-21"). A missing year is today's. */
export function explicitInboxAssistantDates(question: string, today: string): string[] {
  const text = question.slice(0, 4_000);
  const year = Number(today.slice(0, 4));
  const found: string[] = [];
  const push = (value: string | undefined) => { if (value && !found.includes(value)) found.push(value); };
  for (const match of text.matchAll(/\b(\d{4})-(\d{2})-(\d{2})\b/g)) push(isoDate(Number(match[1]), Number(match[2]), Number(match[3])));
  for (const date of inboxAssistantWrittenDates(text)) push(isoDate(date.year ?? year, date.month, date.day));
  return found;
}

/**
 * A test for text that mentions one of the event's days, as mail and calendar
 * data write them: "Dec 21", "December 21st", "21 Dec", "2026-12-21", and the
 * iCalendar "20261221". Only for an event of a week or less; a longer range
 * mentions too many days to rank by. Built from fixed literals, so linear.
 */
export function inboxAssistantEventDateMatcher(window: InboxAssistantEventWindow | undefined): ((text: string) => boolean) | undefined {
  if (!window) return undefined;
  const days: string[] = [];
  for (let day = window.after; day < window.before && days.length <= 7; day = addLocalDays(day, 1)) days.push(day);
  if (!days.length || days.length > 7) return undefined;
  const patterns = days.flatMap(day => {
    const [year, monthNumber, dayNumber] = day.split('-').map(Number) as [number, number, number];
    const full = MONTH_NAMES[monthNumber - 1]!;
    const names = unique([full, full.slice(0, 3), ...(full === 'September' ? ['Sept'] : [])]).join('|');
    return [
      `\\b(?:${names})\\.?\\s+0?${dayNumber}(?:st|nd|rd|th)?\\b`,
      `\\b0?${dayNumber}(?:st|nd|rd|th)?\\s+(?:of\\s+)?(?:${names})\\b`,
      `\\b${day}\\b`,
      `(?:^|[^0-9])${year}${String(monthNumber).padStart(2, '0')}${String(dayNumber).padStart(2, '0')}(?:T|[^0-9]|$)`,
    ];
  });
  const pattern = new RegExp(patterns.join('|'), 'i');
  return text => pattern.test(text.slice(0, 48_000));
}

function unique(values: string[]): string[] {
  const seen = new Set<string>();
  return values.filter(value => {
    const key = value.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

/** Functional/relative-date words are never mailbox topics in their own right. */
export function meaningfulInboxAssistantTerms(values: string[]): string[] {
  return unique(values.slice(0, 32).flatMap(value => {
    // A sentence's last word keeps no full stop: "the last meeting with
    // Anthropic." must not require mail that writes "Anthropic." with the dot.
    const words = (value.trim().slice(0, 160).match(/[\p{L}\p{N}][\p{L}\p{N}@._+-]*/gu) ?? []).map(word => trimCharsEnd(word, '._-'));
    const useful = words.filter(word => word.length > 1 && !STOP_WORDS.has(word.toLowerCase()) && !/^\d{4}-\d{2}-\d{2}$/.test(word));
    return useful.length ? [useful.join(' ')] : [];
  })).slice(0, 12);
}

/**
 * Whether `value` contains `term` as whole words, in order. Any run of
 * whitespace between the words matches, because stored plain text is
 * hard-wrapped and a phrase can straddle a line break.
 */
export function matchesInboxAssistantTerm(value: string, term: string): boolean {
  const alternatives = MEETING_WORDS.includes(term.toLowerCase()) ? MEETING_WORDS : [term];
  return alternatives.some(alternative => {
    const escaped = alternative.trim().split(/\s+/).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('\\s+');
    return new RegExp(`(^|[^\\p{L}])${escaped}(?=$|[^\\p{L}])`, 'iu').test(value);
  });
}

/**
 * The words of `term` that carry its meaning: articles, auxiliaries, question
 * words and date words removed ("the SCADA upgrade" is SCADA, upgrade).
 */
export function inboxAssistantTermWords(term: string): string[] {
  return (meaningfulInboxAssistantTerms([term])[0] ?? '').split(' ').filter(Boolean);
}

/**
 * Whether every meaningful word of `term` is in `value`, in any order. Mail
 * says "Office lease renewal - Baner" for "Baner office lease", and
 * "Karnataka's new GCC policy" for "Karnataka's GCC policy". The search index
 * already matches that way, so a stricter check here throws away mail the
 * search found. A term with no meaningful word matches nothing.
 */
export function matchesAllInboxAssistantWords(value: string, term: string): boolean {
  const words = inboxAssistantTermWords(term);
  return words.length > 0 && words.every(word => matchesInboxAssistantTerm(value, word));
}

function relativeDates(question: string, today: string): { after: string; before: string } | undefined {
  // Negated/qualified dates need a different range; never silently invert them.
  if (/\b(?:not|except|excluding|before|after|until|since|from)\s+(?:today|yesterday|tomorrow|this week|last week|next week|this month|last month|next month)\b/i.test(question)) return undefined;
  const single = [...question.matchAll(/\b(today|yesterday|tomorrow|tonight)\b/gi)];
  const choices = unique(single.map(match => match[1]!.toLowerCase().replace('tonight', 'today')));
  if (choices.length === 1 && !/\b(?:this|last|next)\s+(?:week|month)\b|\b(?:last|past)\s+\d+\s+days\b/i.test(question)) {
    const offset = choices[0] === 'yesterday' ? -1 : choices[0] === 'tomorrow' ? 1 : 0;
    const after = addLocalDays(today, offset);
    return { after, before: addLocalDays(after, 1) };
  }
  if (choices.length) return undefined;
  const days = question.match(/\b(?:last|past)\s+(\d{1,3})\s+days\b/i);
  if (days && Number(days[1]) >= 1 && Number(days[1]) <= 366) return { after: addLocalDays(today, 1 - Number(days[1])), before: addLocalDays(today, 1) };
  const week = question.match(/\b(this|last|next)\s+week\b/i);
  if (week) {
    const monday = addLocalDays(today, -((localWeekDay(today) + 6) % 7));
    const after = addLocalDays(monday, week[1]!.toLowerCase() === 'last' ? -7 : week[1]!.toLowerCase() === 'next' ? 7 : 0);
    return { after, before: addLocalDays(after, 7) };
  }
  const month = question.match(/\b(this|last|next)\s+month\b/i);
  if (month) {
    const date = new Date(`${today.slice(0, 7)}-01T00:00:00Z`);
    date.setUTCMonth(date.getUTCMonth() + (month[1]!.toLowerCase() === 'last' ? -1 : month[1]!.toLowerCase() === 'next' ? 1 : 0));
    const after = date.toISOString().slice(0, 10);
    date.setUTCMonth(date.getUTCMonth() + 1);
    return { after, before: date.toISOString().slice(0, 10) };
  }
  return undefined;
}

/** The date the question names, relative or written out; undefined when they disagree or there are several. */
function questionDates(question: string, today: string, relative: { after: string; before: string } | undefined): { after: string; before: string } | undefined {
  const explicit = explicitInboxAssistantDates(question, today);
  if (!explicit.length) return relative;
  if (explicit.length > 1) return undefined;
  const day = { after: explicit[0]!, before: addLocalDays(explicit[0]!, 1) };
  if (relative && (relative.after !== day.after || relative.before !== day.before)) return undefined;
  return day;
}

function localRange(after: string, before: string, timeZone: string): { dateFrom: number; dateTo: number } {
  return { dateFrom: Math.floor(startOfLocalDate(after, timeZone) / 1000), dateTo: Math.ceil(startOfLocalDate(before, timeZone) / 1000) - 1 };
}

/**
 * Whose date a question names. `event`: a meeting, call or appointment on that
 * day. `message`: mail sent or received then, said in so many words, or an
 * invitation (itself a message). `neutral`: the question does not say.
 */
function questionDateKind(question: string): 'event' | 'message' | 'neutral' {
  if (MESSAGE_DATE_CUES.test(question) || /\b(?:invites?|invitations?)\b/i.test(question)) return 'message';
  return EVENT_WORDS.test(question) ? 'event' : 'neutral';
}

function questionLatest(question: string): string {
  return question.split(INBOX_ASSISTANT_FOLLOWUP_SEPARATOR)[0]!.trim().slice(0, 4_000);
}

/**
 * Host-derived constraints survive invalid/provider-unavailable model planning.
 *
 * `askedQuestion` is the user's own question when `question` is the agent's
 * rewording of it (deep_search). The user's words decide whose date it is:
 * the agent writes "the meeting invite from Anthropic for December 21" or
 * "the meeting I received a reminder for" about a meeting the user asked the
 * time of, and its "invite" or "received" must not turn the meeting's day
 * into a filter on when mail arrived. Only when the user's words leave it
 * open does the rewording's own wording decide.
 */
export function resolveInboxAssistantSearchScope(question: string, options: { nowMs?: number; now?: Date; timeZone?: string; today?: string; askedQuestion?: string } = {}): InboxAssistantSearchScope {
  const latest = questionLatest(question);
  const timeZone = validateTimeZone(options.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone ?? 'UTC');
  const nowMs = options.nowMs ?? options.now?.getTime() ?? Date.now();
  const today = options.today && validLocalDate(options.today) ? options.today : dateInTimeZone(nowMs, timeZone);
  const relative = relativeDates(latest, today);
  const meetingIntent = /\b(?:meetings?|invites?|invitations?|appointments?)\b/i.test(latest);
  const asked = options.askedQuestion === undefined ? undefined : questionLatest(options.askedQuestion);
  // Only an invitation the USER asked for limits the search to invitations: an
  // agent that writes "find the meeting invite" about a meeting must still see
  // the reminder for it, which carries no calendar data.
  const invitationIntent = /\b(?:invites?|invitations?)\b/i.test(asked ?? latest);
  // An invitation is itself a message, so its date is the mail's unless the
  // question also asks about the event. A meeting, call or appointment "yesterday"
  // happened yesterday; the invite and the reminder for it arrived earlier.
  const askedKind = asked === undefined || asked === latest ? 'neutral' : questionDateKind(asked);
  const eventQuestion = askedKind === 'neutral' ? questionDateKind(latest) === 'event' : askedKind === 'event';
  // The rewording's own date first (the agent may have worked out "last
  // Monday"); with none, the date the user asked about.
  const ownDates = questionDates(latest, today, relative);
  const hasOwnDate = Boolean(relative) || explicitInboxAssistantDates(latest, today).length > 0;
  const eventDates = !eventQuestion ? undefined
    : hasOwnDate || !asked ? ownDates
    : questionDates(asked, today, relativeDates(asked, today));
  const dates = eventQuestion ? undefined : relative;
  const anchorsOf = (text: string) => meaningfulInboxAssistantTerms(text.split(/\s+/))
    .filter(term => !MEETING_QUALIFIERS.has(term.toLowerCase()) && !/^\d+$/.test(term));
  // Every anchor is a word each email must contain. The agent's rewording
  // adds words of its own ("Kolkata", "details", "Kevin") that change from run
  // to run, so only its anchors the user also wrote are required; if none
  // are, the rewording is a new search and keeps its own.
  const ownAnchors = meetingIntent ? anchorsOf(latest) : [];
  const askedAnchors = asked && asked !== latest ? new Set(anchorsOf(asked).map(term => term.toLowerCase())) : undefined;
  const exact = askedAnchors ? ownAnchors.filter(term => askedAnchors.has(term.toLowerCase())) : ownAnchors;
  // The rewording can also write the user's word inside another ("anthropic.com",
  // "Anthropic/Kevin", "Anthropic-related"): then the user's own word is required.
  const shared = exact.length ? exact : anchorsOf(asked ?? '').filter(term => matchesInboxAssistantTerm(latest, term));
  const anchors = (shared.length ? shared : ownAnchors).slice(0, 4);
  const topicTerms = meetingIntent ? [...anchors, 'meeting'] : [];
  return {
    filters: dates ?? {},
    ...(dates ? { dateSubject: 'message' as const, timeWindow: { ...localRange(dates.after, dates.before, timeZone), timeZone, label: `${dates.after} to ${dates.before} (exclusive), ${timeZone}; message dates` } } : {}),
    // Set for any event question, dated or not: a date the model plans for it
    // is the event's too, and must not become a mail-date filter.
    ...(eventQuestion && !eventDates ? { dateSubject: 'event' as const } : {}),
    ...(eventDates ? (() => {
      const after = addLocalDays(eventDates.after, -EVENT_MAIL_LOOKBACK_DAYS);
      const before = addLocalDays(eventDates.before, EVENT_MAIL_FOLLOWUP_DAYS);
      const event = `${eventDates.after} to ${eventDates.before} (exclusive), ${timeZone}`;
      return {
        dateSubject: 'event' as const,
        eventWindow: { ...eventDates, timeZone, label: `${event}; event dates` },
        timeWindow: { ...localRange(after, before, timeZone), timeZone, label: `${after} to ${before} (exclusive), ${timeZone}; message dates around an event on ${event}` },
      };
    })() : {}),
    topicTerms,
    topicGroups: meetingIntent ? [...anchors.map(term => [term]), MEETING_WORDS.slice()] : [],
    // Every match must name an anchor, so with one the anchor's own search
    // finds them all; anchor+meeting searches rank meeting mail first within
    // its row limit. A bare "meeting" search would fill its rows with other
    // meetings and report a limit reached that says nothing about this one.
    queryTerms: meetingIntent ? anchors.length
      ? unique([...anchors, ...anchors.flatMap(anchor => ANCHORED_MEETING_SEARCH_TERMS.map(term => `${anchor} ${term}`))])
      : MEETING_SEARCH_TERMS.slice() : [],
    intent: inboxAssistantExplicitIntent(latest),
    meetingIntent,
    ...(invitationIntent ? { invitationIntent: true } : {}),
  };
}
