import { UserFacingError } from '@sarvinbox/core';
import { parse } from 'chrono-node';

import type { InboxAssistantChat } from '../../src/types/inbox-assistant';
import type { LocalCalendarAvailability, LocalCalendarAvailabilityRequest, LocalCalendarPreferences } from '../../src/types/local-calendar';
import { addLocalDays, dateInTimeZone, instantToWallClock, localDateDifference, localWeekDay, startOfLocalDate, validLocalDate, validateTimeZone, wallClockToInstant } from '../../src/utils/local-calendar';
import { currentTimeZoneName } from '../../src/utils/time-zone-names';

export const MEETING_AVAILABILITY_MARKER = '[MEETING_AVAILABILITY]';
const MEETING = /\b(?:meet(?:ing)?s?|appointments?|availability|schedule|time slots?|video call|phone call|catch up)\b/i;
const minutes = 60_000;
const guidance = 'Choose an exact meeting date/time range in the meeting fields so availability can be checked accurately.';
const DAY_NAMES = ['sunday', 'monday', 'tuesday', 'wednesday', 'thursday', 'friday', 'saturday'];
const MONTHS = 'january|february|march|april|may|june|july|august|september|october|november|december';
const DAY = '(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)s?';
const CLOCK = '(?:\\d{1,2}(?::\\d{2})?\\s*(?:a\\.?m\\.?|p\\.?m\\.?)?)';
// CLOCK followed by the whitespace before a separator. The space after a
// meridiem is part of the meridiem's own optional group: `${CLOCK}\s*` puts two
// `\s*` side by side when there is no meridiem, and they split a long space run
// every possible way before failing — quadratic ("from 1" + 150 K spaces took
// about 17 s). It matches the same text; the capture just keeps a trailing space
// after "pm", which clockMinute and the meridiem read both ignore.
const CLOCK_BEFORE_SEPARATOR = '(?:\\d{1,2}(?::\\d{2})?\\s*(?:(?:a\\.?m\\.?|p\\.?m\\.?)\\s*)?)';
interface DateWindow { first: string; after: string; kind: 'week' | 'specific' }
interface ClockWindow { from: number; until?: number }
interface ScheduleParts { date?: DateWindow; weekDays?: number[]; times?: ClockWindow[]; duration?: number }

const ambiguous = (): never => { throw new UserFacingError(guidance); };
const wordDay = (text: string): number => DAY_NAMES.indexOf(text.toLowerCase().replace(/s$/, ''));
const wallText = (date: string, minute: number): string => `${date}T${String(Math.floor(minute / 60)).padStart(2, '0')}:${String(minute % 60).padStart(2, '0')}`;

function instructionZone(text: string): string | undefined {
  const zones = text.match(/\b[A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?\b/g) ?? [];
  if (new Set(zones).size > 1 || /\b(?:UTC|GMT)\s*[+-]\s*\d/i.test(text)) ambiguous();
  if (zones.length) return validateTimeZone(zones[0]!);
  if (/\b(?:IST|CST|EST|PST|EDT|PDT|CET|CEST|BST)\b/.test(text)) ambiguous();
  return /\b(?:UTC|GMT)\b/i.test(text) ? 'UTC' : undefined;
}

function durationParts(text: string): { text: string; duration?: number } {
  if (/\b(?:in|within)\s+\d+(?:\.\d+)?\s*(?:minutes?|mins?|hours?|hrs?)\b/i.test(text)) ambiguous();
  const found: number[] = [];
  // `[\s-]+`, never `(?:\s+|-)+`: the nested `+` tried every split of a space
  // run, exponential in its length (CodeQL js/redos; "one and a half" + 28
  // spaces took 0.3 s, each 2 more x4). Both match any run of spaces and dashes.
  let remaining = text.replace(/\bone[\s-]+and[\s-]+a[\s-]+half[\s-]+hours?\b/gi, () => { found.push(90); return ' '; });
  remaining = remaining.replace(/\b(?:half\s+(?:an?\s+)?hour|half-hour)\b/gi, () => { found.push(30); return ' '; });
  remaining = remaining.replace(/\b(?:(?:an?|one)\s+hour|two\s+hours)\b/gi, value => { found.push(/^two/i.test(value) ? 120 : 60); return ' '; });
  const numbers: Record<string, number> = { one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10 };
  remaining = remaining.replace(/\b(one|two|three|four|five|six|seven|eight|nine|ten)[ -]+(minutes?|hours?)\b/gi, (_value, amount: string, unit: string) => { found.push(numbers[amount.toLowerCase()]! * (/^h/i.test(unit) ? 60 : 1)); return ' '; });
  // `\s*(?:-\s*)?`, not `\s*-?\s*`: with no dash the two `\s*` sat side by side
  // and went quadratic on a digit followed by a long space run. Same language.
  remaining = remaining.replace(/\b(\d{1,4}(?:\.\d+)?)\s*(?:-\s*)?(minutes?|mins?|hours?|hrs?)\b/gi, (_value, amount: string, unit: string) => { found.push(Number(amount) * (/^h/i.test(unit) ? 60 : 1)); return ' '; });
  if (new Set(found).size > 1) ambiguous();
  const duration = found[0];
  if (duration !== undefined && (!Number.isInteger(duration) || duration < 5 || duration > 480)) throw new UserFacingError('Choose a meeting duration between 5 and 480 minutes.');
  return { text: remaining, duration };
}

function clockMinute(value: string, inheritedMeridiem?: string): number {
  const normalized = value.toLowerCase().replace(/[.\s]/g, '');
  const match = /^(\d{1,2})(?::(\d{2}))?(am|pm)?$/.exec(normalized);
  if (!match) return ambiguous();
  const hour = Number(match[1]);
  const minute = Number(match[2] ?? 0);
  const meridiem = match[3] ?? inheritedMeridiem;
  if (minute > 59 || hour > (meridiem ? 12 : 23) || (meridiem && hour < 1) || (!meridiem && !match[2] && hour >= 1 && hour <= 12)) ambiguous();
  return (meridiem ? hour % 12 + (meridiem === 'pm' ? 12 : 0) : hour) * 60 + minute;
}

function timeParts(text: string): { times?: ClockWindow[]; text: string } {
  let remaining = text.replace(/\bgood morning\b/gi, ' ').replace(/\bthis\s+(morning|afternoon|evening)\b/gi, 'today $1').replace(/\bnoon\b/gi, '12:00').replace(/\bmidnight\b/gi, '00:00');
  if (/\b(?:early|late)\s+(?:morning|afternoon|evening)|\b(?:around|about)\s+\d|\b(?:after|before)\s+lunch\b/i.test(remaining)) ambiguous();
  if (/\b(?:next\s+(?:morning|afternoon|evening)|tonight|nights?|breakfast|lunch|dinner)|\b(?:not|avoid|except)(?:\s+in)?(?:\s+the)?\s+(?:mornings?|afternoons?|evenings?)\b|\b(?:not|avoid|except)\s+(?:at\s+)?\d|\bno\s+(?:meetings?|appointments?|calls?)\s+(?:before|after)\b|\b(?:do not|don't|never)\s+(?:schedule|meet|book).{0,20}\b(?:before|after|at)\b/i.test(remaining)) ambiguous();
  if (/\b(?:at|before|after|around)\s+(?:one|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|lunch|breakfast|dinner)\b/i.test(remaining)) ambiguous();
  const dayParts = [...remaining.matchAll(/\b(mornings?|afternoons?|evenings?)\b/gi)].map(match => match[1]!.toLowerCase().replace(/s$/, ''));
  const parts = [...new Set(dayParts)].map(part => part === 'morning' ? { from: 9 * 60, until: 12 * 60 } : part === 'afternoon' ? { from: 12 * 60, until: 17 * 60 } : { from: 17 * 60, until: 21 * 60 });
  remaining = remaining.replace(/\b(?:mornings?|afternoons?|evenings?)\b/gi, ' ');
  const times: ClockWindow[] = [];
  const rangePattern = new RegExp(`\\b(?:between|from)\\s+(${CLOCK_BEFORE_SEPARATOR})(?:and|to|until|through|-)\\s*(${CLOCK})(?![\\d:])`, 'gi');
  remaining = remaining.replace(rangePattern, (_whole, first: string, last: string) => {
    const meridiem = (value: string) => /([ap])\.?m\.?\s*$/i.exec(value)?.[1]?.toLowerCase().concat('m');
    let from = clockMinute(first, meridiem(last));
    const until = clockMinute(last, meridiem(first));
    if (from >= until && !meridiem(first) && meridiem(last) === 'pm' && from >= 12 * 60) from -= 12 * 60;
    if (until <= from) ambiguous();
    times.push({ from, until }); return ' ';
  });
  // Bare ranges require a colon or meridiem on each side, so ISO dates are never clocks.
  const explicitClock = '(?:\\d{1,2}:\\d{2}\\s*(?:[ap]\\.?m\\.?)?|\\d{1,2}\\s*[ap]\\.?m\\.?)';
  remaining = remaining.replace(new RegExp(`\\b(${explicitClock})\\s*[-–]\\s*(${explicitClock})`, 'gi'), (_whole, first: string, last: string) => {
    const from = clockMinute(first); const until = clockMinute(last);
    if (until <= from) ambiguous(); times.push({ from, until }); return ' ';
  });
  remaining = remaining.replace(new RegExp(`\\b(no earlier than|no later than|not before|not after|after|before|at)\\s+(${CLOCK})(?![\\d:])`, 'gi'), (_whole, prefix: string, clock: string) => {
    const time = clockMinute(clock);
    times.push(/^(?:after|no earlier than|not before)$/i.test(prefix) ? { from: time, until: 1440 } : /^(?:before|no later than|not after)$/i.test(prefix) ? { from: 0, until: time } : { from: time });
    return ' ';
  });
  remaining = remaining.replace(new RegExp(`\\b(${explicitClock})`, 'gi'), (_whole, clock: string) => { times.push({ from: clockMinute(clock) }); return ' '; });
  if (times.length > 1 && !/\bor\b/i.test(text)) ambiguous();
  if (times.length && parts.length) {
    if (parts.length !== 1) ambiguous();
    const part = parts[0]!;
    for (const time of times) {
      if (time.until === undefined) { if (time.from < part.from || time.from >= part.until!) ambiguous(); }
      else { time.from = Math.max(time.from, part.from); time.until = Math.min(time.until, part.until!); if (time.until <= time.from) ambiguous(); }
    }
  }
  return { text: remaining, times: times.length ? times : parts.length ? parts : undefined };
}

function dateParts(text: string, timeZone: string, now: number): Pick<ScheduleParts, 'date' | 'weekDays'> {
  let remaining = text.replace(/\b[A-Za-z_]+\/[A-Za-z_]+(?:\/[A-Za-z_]+)?\b/g, ' ').replace(/\b(?:UTC|GMT)\b/gi, ' ');
  if (/\b(?:next|this)\s+(?:month|year)|\b(?:every|each)\s+(?:week|month|year)|\bweek\s+of\b|\bfortnight\b|\b(?:by|before|after|until)\s+(?:today|tomorrow|next\s+)?(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i.test(remaining)) ambiguous();
  const today = dateInTimeZone(now, timeZone);
  const monday = addLocalDays(today, -((localWeekDay(today) + 6) % 7));
  let date: DateWindow | undefined;
  const week = /\bnext\s+(?:(two|2)\s+)?weeks?\b/i.exec(remaining);
  if (week) {
    const first = week[1] ? today : addLocalDays(monday, 7);
    date = { first, after: addLocalDays(first, week[1] ? 14 : 7), kind: 'week' };
    remaining = remaining.replace(week[0], ' ');
  } else if (/\bthis week\b/i.test(remaining)) {
    date = { first: today, after: addLocalDays(monday, 7), kind: 'week' };
    remaining = remaining.replace(/\bthis week\b/i, ' ');
  }
  const dayAfter = /\b(?:the\s+)?day after tomorrow\b/i.test(remaining);
  const tomorrow = /\btomorrow\b/i.test(remaining);
  const todayExplicit = /\btoday\b/i.test(remaining);
  if (Number(tomorrow) + Number(todayExplicit) > 1 || (date && (tomorrow || todayExplicit))) ambiguous();
  if (tomorrow || todayExplicit) {
    const first = addLocalDays(today, dayAfter ? 2 : tomorrow ? 1 : 0);
    date = { first, after: addLocalDays(first, 1), kind: 'specific' };
    remaining = remaining.replace(/\b(?:the\s+)?day after tomorrow\b|\btomorrow\b|\btoday\b/gi, ' ');
  }
  let weekDays: number[] | undefined;
  const excluded = [...remaining.matchAll(new RegExp(`\\b(?:except|not|avoid)\\s+(${DAY})\\b`, 'gi'))].map(match => wordDay(match[1]!));
  if (new RegExp(`\\b(?:except|not|avoid)\\s+(?:(?:next|this)\\s+)?${DAY}\\s+(?:and|or|nor)\\s+${DAY}\\b`, 'i').test(remaining)) ambiguous();
  if (new RegExp(`\\b(?:except|not|avoid)\\s+(?:next|this)\\s+${DAY}\\b`, 'i').test(remaining)) ambiguous();
  remaining = remaining.replace(new RegExp(`\\b(?:except|not|avoid)\\s+(${DAY})\\b`, 'gi'), ' ');
  const dayRange = new RegExp(`\\b(${DAY})\\s*(?:to|through|-)\\s*(${DAY})\\b`, 'i').exec(remaining);
  if (dayRange) {
    const first = (wordDay(dayRange[1]!) + 6) % 7; const last = (wordDay(dayRange[2]!) + 6) % 7;
    if (last < first) ambiguous();
    weekDays = Array.from({ length: last - first + 1 }, (_, index) => (first + index + 1) % 7);
    remaining = remaining.replace(dayRange[0], ' ');
  }
  const namedDays = [...remaining.matchAll(new RegExp(`\\b(${DAY})\\b`, 'gi'))].map(match => wordDay(match[1]!));
  if (namedDays.length) weekDays = [...new Set([...(weekDays ?? []), ...namedDays])];
  if (/\bweekdays\b/i.test(remaining)) weekDays = [1, 2, 3, 4, 5];
  if (/\bweekends?\b/i.test(remaining)) weekDays = [0, 6];
  if (excluded.length) weekDays = (weekDays ?? [0, 1, 2, 3, 4, 5, 6]).filter(day => !excluded.includes(day));
  if (weekDays?.length === 0) ambiguous();
  if (namedDays.length || dayRange || weekDays) {
    if (date?.kind === 'specific' && weekDays && !weekDays.includes(localWeekDay(date.first))) ambiguous();
    if (!date) {
      const explicitlyNext = new RegExp(`\\bnext\\s+${DAY}\\b`, 'i').test(remaining);
      date = { first: explicitlyNext && weekDays?.includes(localWeekDay(today)) ? addLocalDays(today, 1) : today, after: addLocalDays(today, explicitlyNext ? 8 : 7), kind: 'week' };
    }
    remaining = remaining.replace(new RegExp(`\\b(?:next|this)?\\s*(${DAY})\\b`, 'gi'), ' ').replace(/\bweekdays|weekends?\b/gi, ' ');
  }
  const wall = instantToWallClock(now, timeZone);
  const offset = (Date.parse(`${wall}:00Z`) - Math.floor(now / minutes) * minutes) / minutes;
  if (/\b\d{1,2}\/\d{1,2}(?:\/\d{2,4})?\b/.test(remaining)) ambiguous();
  const parsed = parse(remaining, { instant: new Date(now), timezone: offset }, { forwardDate: true }).filter(value => value.start.isCertain('day') || value.start.isCertain('month') || value.start.isCertain('weekday'));
  if (parsed.length > 1 || (parsed.length && date)) ambiguous();
  if (parsed.length) {
    const part = parsed[0]!;
    if (!part.start.isCertain('day') && !part.start.isCertain('weekday')) ambiguous();
    const localDate = (value: typeof part.start) => `${value.get('year')}-${String(value.get('month')).padStart(2, '0')}-${String(value.get('day')).padStart(2, '0')}`;
    const first = localDate(part.start); const last = part.end ? localDate(part.end) : first;
    if (!validLocalDate(first) || !validLocalDate(last) || last < first) ambiguous();
    date = { first, after: addLocalDays(last, 1), kind: 'specific' };
  }
  if (!date && /\b(?:next|this|on|during|date|week|month|year)\s+(?:\d|week|month|year)|\b\d{4}-\d{2}-\d{2}\b/i.test(remaining)) ambiguous();
  return { date, weekDays };
}

function schedulingParts(text: string, zone: string, now: number): ScheduleParts {
  const duration = durationParts(text);
  const time = timeParts(duration.text);
  const date = dateParts(time.text, zone, now);
  if ((date.weekDays?.length ?? 0) > 1 && (time.times?.length ?? 0) > 1) ambiguous();
  return { ...date, times: time.times, duration: duration.duration };
}

/**
 * Words that say how to write a reply or when to meet, and nothing of what it is about:
 * "Draft a polite reply", "At 4pm instead", "Friday morning, 45 minutes".
 */
const NO_SUBJECT = new Set([
  ...'please draft write prepare create compose make do send it this that a an the and or but in to for of with me us him her them'.split(' '),
  ...'polite short brief friendly formal warm concise professional nice kind simple quick new another reply answer response email mail message tone'.split(' '),
  ...'instead rather only just at on from between until till before after by not no except earlier later longer shorter sooner around'.split(' '),
  ...'today tomorrow next week weeks day days weekday weekdays weekend weekends morning mornings afternoon afternoons evening evenings noon midnight lunch'.split(' '),
  ...'am pm minute minutes min mins hour hours hr hrs half quarter one two three four five six seven eight nine ten eleven twelve utc gmt st nd rd th'.split(' '),
  ...DAY_NAMES, ...DAY_NAMES.map(day => `${day}s`), ...DAY_NAMES.map(day => day.slice(0, 3)),
  ...MONTHS.split('|'), ...MONTHS.split('|').map(month => month.slice(0, 3)),
]);

/**
 * Whether the last question of the chat still says what the draft is about. Instructions
 * with a subject of their own ("Thank Rahul for his help") decide alone: read together with
 * an earlier meeting question, they ended in a meeting proposal, or in a refusal.
 */
function followsQuestion(instructions: string): boolean {
  const words = instructions.replace(/\b[A-Za-z_]+\/[A-Za-z_/]+/g, ' ').toLowerCase().match(/\p{L}+/gu) ?? [];
  return MEETING.test(instructions) || words.every(word => NO_SUBJECT.has(word));
}

/** The chat's last question when it is about a meeting and the instructions leave the subject to it. */
function meetingQuestion(chat: InboxAssistantChat, instructions: string): string {
  const question = chat.exchanges.at(-1)?.question ?? '';
  return MEETING.test(question) && followsQuestion(instructions) ? question : '';
}

export function isMeetingDraft(chat: InboxAssistantChat, instructions: string): boolean {
  return MEETING.test(instructions) || !!meetingQuestion(chat, instructions);
}

/** Only for a question: in drafting instructions "feel free" and "call him" say nothing about a meeting. */
const TIME_QUESTION = /\b(?:free|busy|calls?|slots?|termine?n?|besprechung(?:en)?)\b|\u092E\u0940\u091F\u093F\u0902\u0917|\u092C\u0948\u0920\u0915/i;

/**
 * Whether the chat's last question was about a meeting: it says so, or the agent looked at
 * the calendar to answer it, whatever language it was in. A draft with a subject of its own is
 * no meeting proposal then, but it may still offer a time ("suggest three times next week",
 * in any language): the calendar is read for it, and a time it names must be checked.
 */
export function followsMeetingQuestion(chat: InboxAssistantChat): boolean {
  const last = chat.exchanges.at(-1);
  return !!last && (MEETING.test(last.question) || TIME_QUESTION.test(last.question) || !!last.diagnostics?.agent?.toolCalls?.list_events);
}

/** "Offer him two slots", "suggest three times", without the word meeting; not "offer him a refund this time". */
const ASKS_FOR_TIMES = /\bslots?\b(?!\s+machine)|\b(?:offer|suggest|propose)\b.{0,40}\b(?:(?<!\b(?:this|last|first|next|every|more|same|another|long)\s)times?|dates?|days)\b|\b(?:give|send|name)\b.{0,20}\b(?:two|three|four|five|some|several|few|\d)\s+(?:\S+\s+)?(?:times|dates|days)\b/i;
/** The same in German and Hindi. */
const ASKS_FOR_TIMES_ELSEWHERE = /(?<!\p{L})(?:ein(?:en|em|e|er)?\s+(?:\S+\s+)?(?:termin|treffen|besprechung|gespr(?:\u00e4|ae)ch)|termin(?:en?|vorschl(?:\u00e4|ae)gen?|vorschlag)|zeitfenstern?|uhrzeiten|(?:time|samay)\s+(?:\S+\s+)?(?:suggest|batao|bata\s*do|do|dijiye|de\s*do))(?!\p{L})|\u092E\u0940\u091F\u093F\u0902\u0917|\u092C\u0948\u0920\u0915|\u0938\u092E\u092F|\u091F\u093E\u0907\u092E|\u0938\u094D\u0932\u0949\u091F/iu;
/** Days and hours in German and Hindi, which `schedulingParts` cannot read. */
const DATES_ELSEWHERE = /(?<!\p{L})(?:heute|(?:\u00fcber|ueber)?morgen|wochen?|monats?|(?:mon|diens|donners|frei|sams|sonn)tags?|mittwochs?|vormittags?|nachmittags?|abends?|uhr|aaj|kal|parso|hafte|agle|agli|baje|somvar|mangalvar|budhvar|guruvar|shukravar|shanivar|ravivar)(?!\p{L})|\u0906\u091C|\u0915\u0932|\u092A\u0930\u0938\u094B\u0902|\u0939\u092B\u093C?\u094D\u0924|\u0905\u0917\u0932|\u092C\u091C\u0947|\u0935\u093E\u0930|\u0938\u0941\u092C\u0939|\u0936\u093E\u092E|\u0926\u094B\u092A\u0939\u0930/iu;

const asksForTimes = (instructions: string): boolean => ASKS_FOR_TIMES.test(instructions) || ASKS_FOR_TIMES_ELSEWHERE.test(instructions);

/** Whether a draft that is no meeting proposal may still offer a time: the chat was about one, or the instructions ask for it. */
export function mayOfferTimes(chat: InboxAssistantChat, instructions: string): boolean {
  return followsMeetingQuestion(chat) || asksForTimes(instructions);
}

/** Resolve only the latest user question and draft instructions, never source email content. */
export function meetingAvailabilityRequests(
  chat: InboxAssistantChat, instructions: string, preferences: LocalCalendarPreferences,
  explicit?: LocalCalendarAvailabilityRequest, now = Date.now(), optional = false,
): LocalCalendarAvailabilityRequest[] | undefined {
  if (explicit) {
    const duration = explicit.durationMinutes ?? preferences.durationMinutes;
    if (!Number.isSafeInteger(explicit.startMs) || !Number.isSafeInteger(explicit.endMs) || explicit.endMs <= explicit.startMs || explicit.endMs - explicit.startMs > 400 * 86400000 || !Number.isInteger(duration) || duration < 5 || duration > 480) throw new UserFacingError(guidance);
    return [{ ...explicit, durationMinutes: duration, timeZone: validateTimeZone(explicit.timeZone ?? preferences.timeZone), limit: 3 }];
  }
  // A question about something else ("Which lunch place …?") says nothing of when to meet.
  const question = !optional ? meetingQuestion(chat, instructions) : followsMeetingQuestion(chat) ? chat.exchanges.at(-1)!.question : '';
  if (!optional && !MEETING.test(instructions) && !question) return undefined;
  // Times for the wrong week are worse than none: the user picks the window in the form.
  if (optional && ASKS_FOR_TIMES_ELSEWHERE.test(instructions) && DATES_ELSEWHERE.test(instructions)) ambiguous();
  const zone = instructionZone(instructions) ?? instructionZone(question) ?? validateTimeZone(preferences.timeZone);
  const today = dateInTimeZone(now, zone);
  const original = schedulingParts(question, zone, now);
  const change = schedulingParts(instructions, zone, now);
  const durationMinutes = change.duration ?? original.duration ?? preferences.durationMinutes;
  if (!Number.isInteger(durationMinutes) || durationMinutes < 5 || durationMinutes > 480) throw new UserFacingError('Choose a meeting duration between 5 and 480 minutes.');
  let date = change.date ?? original.date ?? { first: today, after: addLocalDays(today, 7), kind: 'week' as const };
  let weekDays = change.weekDays ?? original.weekDays;
  if (change.date?.kind === 'specific' && !change.weekDays) weekDays = undefined;
  if (change.weekDays && !change.date && original.date?.kind === 'specific') date = { first: today, after: addLocalDays(today, 7), kind: 'week' };
  if (change.date?.kind === 'week' && !/\b(?:next|this)\s+week|\bnext\s+(?:two|2)\s+weeks/i.test(instructions) && original.date?.kind === 'week') {
    // A weekday-only instruction narrows an inherited explicit week instead of moving it.
    date = original.date;
  }
  const times = change.times ?? original.times;
  const days = localDateDifference(date.first, date.after);
  if (days <= 0 || days > 14) throw new UserFacingError(guidance);
  const range = (first: string, after: string) => ({ startMs: startOfLocalDate(first, zone), endMs: startOfLocalDate(after, zone), durationMinutes, timeZone: zone, limit: 3 });
  if (!times && !weekDays) {
    const request = range(date.first, date.after);
    if (request.endMs <= request.startMs) throw new UserFacingError('That local date does not exist. Choose another meeting date.');
    return [request];
  }
  const requests: LocalCalendarAvailabilityRequest[] = [];
  for (let localDate = date.first; localDate < date.after; localDate = addLocalDays(localDate, 1)) {
    if (weekDays && !weekDays.includes(localWeekDay(localDate))) continue;
    if (startOfLocalDate(localDate, zone) === startOfLocalDate(addLocalDays(localDate, 1), zone)) continue;
    for (const time of times ?? [{ from: 0, until: 1440 }]) {
      const startMs = time.from === 0 ? startOfLocalDate(localDate, zone) : wallClockToInstant(wallText(localDate, time.from), zone);
      const endMs = time.until === undefined ? startMs + durationMinutes * minutes : time.until === 1440 ? startOfLocalDate(addLocalDays(localDate, 1), zone) : wallClockToInstant(wallText(localDate, time.until), zone);
      if (endMs <= startMs || endMs - startMs < durationMinutes * minutes) throw new UserFacingError('The requested time window is shorter than the meeting duration.');
      requests.push({ startMs, endMs, durationMinutes, timeZone: zone, limit: 3 });
      if (requests.length > 14) throw new UserFacingError(guidance);
    }
  }
  if (!requests.length) throw new UserFacingError('Those date constraints contain no valid local meeting day. Choose another date range.');
  return requests;
}

/** `optional`: the draft may be about something else, and only one that offers a time needs the placeholder. */
export function meetingDraftInstructions(availability: LocalCalendarAvailability | undefined, optional = false): string {
  if (!availability) return 'CALENDAR RULE: The calendar was not checked. Do NOT offer, accept or name a date or time to meet.';
  return [
    'CALENDAR RULE: The app checked the selected local calendars. External services and recipient calendars were NOT checked. Do not book a meeting or claim recipient availability.',
    `${optional
      ? `Only if the drafting instructions want this email to offer, accept or name a time to meet, place the literal ${MEETING_AVAILABILITY_MARKER}`
      : `Write the normal reply and place the literal ${MEETING_AVAILABILITY_MARKER}`} on its own line exactly once, before the closing/signature. The app replaces it with verified time options.${
      optional ? ' For any other email leave the placeholder out and offer no time to meet.' : ''}`,
    'Do NOT propose, confirm or repeat scheduling dates/times elsewhere in the body. Do not turn a requested time in the email into a commitment. Keep all scheduling choices inside the placeholder.',
    `VERIFIED_LOCAL_AVAILABILITY_JSON: ${JSON.stringify({ checkedAt: availability.checkedAt, timeZone: currentTimeZoneName(availability.timeZone), durationMinutes: availability.durationMinutes, scope: availability.scope, slots: availability.slots })}`,
  ].join('\n');
}

/** A time of day, also as German, Dutch, French, Hindi, Japanese, Chinese and Korean mail writes one. */
const CLOCK_WORDS = /\b(?:\d{1,2}:\d{2}|\d{1,2}\s*(?:[ap]\.?m|o['\u2019]clock|uhr|uur|h\d{2})|half past|quarter (?:past|to)|noon|midnight)\b|(?:\u00E0\s+\d{1,2}\s*h|\d{1,2}\s*(?:\u092C\u091C\u0947|\u6642(?!\u9593)|\u65F6|\u70B9|\uC2DC(?!\uAC04)))/i;
const MONTH = `(?:${MONTHS}|jan|feb|mar|apr|jun|jul|aug|sept?|oct|nov|dec)`;
const DATE_WORDS = new RegExp(`\\b(?:today|tomorrow|next week|this week|${DAY}|morning|afternoon|evening|\\d{4}-\\d{2}-\\d{2}|\\d{1,2}[/.]\\d{1,2}(?:[/.]\\d{2,4})?|\\d{1,2}(?:st|nd|rd|th)|${MONTH}\\s+\\d{1,2}|\\d{1,2}\\s+${MONTH})\\b`, 'i');
const COMMITTED = /\b(?:booked|reserved|confirmed|scheduled|accepted)\b/i;

/**
 * The AI's own subject for a meeting proposal, unless it could promise a time nobody
 * checked: a date, a weekday, a clock time, any number of its own ("14 Uhr"), or that
 * something is settled.
 */
export function meetingSubject(subject: string): string {
  return CLOCK_WORDS.test(subject) || DATE_WORDS.test(subject) || COMMITTED.test(subject) || /(?:^|[^\p{L}\p{N}])\p{N}/u.test(subject) ? 'Meeting availability' : subject;
}

export function insertVerifiedMeetingTimes(body: string, availability: LocalCalendarAvailability): string {
  if (availability.status !== 'ready') throw new UserFacingError('Select at least one calendar that blocks availability before drafting meeting times.');
  if (body.split(MEETING_AVAILABILITY_MARKER).length !== 2) throw new UserFacingError('The AI wrote this email without the free times from your calendar, so it was not used. Say in the instructions what the email should ask, for example "Ask for a 30-minute meeting next week". If it should not offer times, leave the word "meeting" out.');
  const surrounding = body.replace(MEETING_AVAILABILITY_MARKER, '');
  for (const paragraph of surrounding.split(/\n\s*\n/)) {
    const clock = CLOCK_WORDS.test(paragraph);
    const date = DATE_WORDS.test(paragraph);
    const scheduling = MEETING.test(paragraph) || /\b(?:available|free|works?|join|connect|talk|book|confirm|(?:can|could)\s+(?:do|make)|how\s+about)\b/i.test(paragraph);
    const committed = COMMITTED.test(paragraph) && /\b(?:meeting|appointment|time|slot|call)\b/i.test(paragraph);
    if (clock || (date && scheduling) || committed) {
      throw new UserFacingError('The AI included an unverified meeting time. Please prepare the draft again.');
    }
  }
  const paragraph = availability.slots.length
    ? `Would any of these times work for a ${availability.durationMinutes}-minute meeting (${currentTimeZoneName(availability.timeZone)})?\n${availability.slots.map(slot => `• ${slot.label}`).join('\n')}\nPlease let me know which works for you.`
    : 'I could not find a suitable opening during that period. Could you suggest a few alternative times? I will confirm before we schedule the meeting.';
  return body.replace(MEETING_AVAILABILITY_MARKER, paragraph);
}

/** Words that offer or accept a time, in a sentence that names one. Not "your work on Tuesday", nor "feel free". */
const OFFERS_TIME = new RegExp([
  '(?<!\\bfeel )\\bfree\\b', '\\bavailable\\b', '\\bworks\\b', '\\bsuits?\\b', '\\b(?:how|what) about\\b', '\\blet[\'\\u2019]?s\\b', '\\bshall (?:we|i)\\b',
  '\\b(?:can|could|should|would) (?:we|i) (?:do|make|meet|talk|speak|call|connect)\\b', '\\bi (?:can|could) (?:do|make)\\b',
  '\\b(?:would|will|does|do|can|could|might|may)\\b[^.!?\\n]{0,40}\\bwork\\b',
  '\\b(?:suggest|propose|offer|schedule|arrange|book|confirm|accept)(?:s|ing)?\\b[^.!?\\n]{0,60}\\b(?:meet|meeting|call|appointment|time|slot|date|day|talk)\\b',
  '\\b(?:want|like|able|happy|love|glad) to (?:meet|talk|speak|connect)\\b',
].join('|'), 'i');
const SETTLED = new RegExp(`${COMMITTED.source}[^.!?\\n]{0,60}\\b(?:meeting|appointment|slot|call)\\b|\\b(?:meeting|appointment|slot|call)\\b[^.!?\\n]{0,60}${COMMITTED.source}`, 'i');
/** One time of day as minutes on a twelve-hour clock: "5pm", "17:00" and "at 5" are one time. */
const clockTimes = (text: string): number[] => [...text.matchAll(/(?<!\d)([01]?\d|2[0-4])(?:[:h](\d{2}))?(?!\d)/gi)].map(match => Number(match[1]) % 12 * 60 + Number(match[2] ?? 0));

/**
 * Check a draft that was not asked for as a meeting proposal, but follows a question about a
 * meeting, and has no verified times in it: it must not offer or name a time nobody checked.
 * Only a time the user typed in the instructions may be there ("the contract is due at 5pm"),
 * and not as an offer. `problem`: why the calendar could not be read, when it could not.
 */
export function refuseUncheckedTimes(text: string, instructions: string, problem?: string): void {
  const typed = new Set(clockTimes(instructions));
  const typedWords = instructions.toLowerCase();
  for (const sentence of text.split(/(?<=[.!?])\s+|\n\s*\n/)) {
    const clocks = [...sentence.matchAll(new RegExp(CLOCK_WORDS, 'gi'))].map(match => match[0].toLowerCase());
    const unknown = clocks.some(value => { const times = clockTimes(value); return times.length ? times.some(time => !typed.has(time)) : !typedWords.includes(value); });
    if (unknown || SETTLED.test(sentence) || ((clocks.length || DATE_WORDS.test(sentence)) && OFFERS_TIME.test(sentence))) {
      // Whoever did ask for times is not told to ask for them.
      if (!problem && asksForTimes(instructions)) throw new UserFacingError('The AI wrote a time that was not checked against your calendar, so this draft was not used. Try again.');
      throw new UserFacingError(problem ?? 'The AI wrote a time that was not checked against your calendar, so this draft was not used. To offer times, say so in the instructions, for example "Ask for a 30-minute meeting next week". Otherwise ask for an email without times.');
    }
  }
}

/** A time of day as a person may write it: "5pm" and "17:00", and the bare hours of "at 5" and "between 2 and 4 pm". */
const DOTTED_TIME = /(?<![\d.])(\d{1,2})\.([0-5]\d)(?=\s*(?:[ap]\.?m|uhr)\b)/gi;
const HOUR_WORDS = /\b(?:at|by|from|to|and|until|till|between|around|before|after|or|um|gegen|ab|bis|von|und|oder)\s+(\d{1,2})\b|(\d{1,2})\s*[-\u2013]\s*\d/gi;
function namedTimes(text: string): { clocks: Set<number>; words: Set<string> } {
  const clocks = new Set([...text.matchAll(HOUR_WORDS)].flatMap(match => clockTimes((match[1] ?? match[2])!)));
  const words = new Set<string>();
  for (const [value] of text.matchAll(new RegExp(CLOCK_WORDS, 'gi'))) {
    const times = clockTimes(value);
    if (times.length) for (const time of times) clocks.add(time); else words.add(value.toLowerCase());
  }
  // "Noon" and "midnight" are the twelve o'clock of `clockTimes`.
  if (clocks.has(0)) { words.add('noon'); words.add('midnight'); }
  return { clocks, words };
}

/**
 * Any other draft may repeat a time of day from the conversation (its mail, answers and
 * questions) or from the instructions, in any language. One that is in neither was made up.
 */
export function refuseInventedTimes(text: string, instructions: string, conversation: readonly string[]): void {
  // Mail also writes "10.30"; a price read as a time only lets more through.
  const known = namedTimes([instructions, ...conversation].join('\n').replace(/(?<![\d.])(\d{1,2})\.([0-5]\d)(?![\d.])/g, '$1:$2'));
  const named = [...text.replace(DOTTED_TIME, '$1:$2').matchAll(new RegExp(CLOCK_WORDS, 'gi'))].map(match => match[0].toLowerCase());
  if (named.some(value => { const times = clockTimes(value); return times.length ? times.some(time => !known.clocks.has(time)) : !known.words.has(value); })) {
    throw new UserFacingError('The AI wrote a time of day that is in neither this conversation nor your instructions, so this draft was not used. Try again. To offer times to meet, say so in the instructions, for example "Ask for a 30-minute meeting next week".');
  }
}

/** A proposal is a snapshot, not a reservation. Recheck its exact slots. */
export async function recheckMeetingAvailability(
  proposal: LocalCalendarAvailability,
  availability: (request: LocalCalendarAvailabilityRequest) => LocalCalendarAvailability | Promise<LocalCalendarAvailability>,
): Promise<void> {
  if (proposal.status !== 'ready') throw new UserFacingError('Calendar availability could not be verified. Check your calendar before proposing meeting times.');
  for (const slot of proposal.slots) {
    const fresh = await availability({ startMs: slot.startMs, endMs: slot.endMs, timeZone: proposal.timeZone, durationMinutes: proposal.durationMinutes, limit: 1 });
    if (fresh.status !== 'ready' || !fresh.slots.some(item => item.startMs === slot.startMs && item.endMs === slot.endMs)) {
      throw new UserFacingError('Your calendar changed while this draft was being prepared. Check availability again before proposing these times.');
    }
  }
}
