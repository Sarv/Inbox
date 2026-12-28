import ICAL from 'ical.js';

import type { LocalCalendarRecurrence } from '../types/local-calendar';

import { addLocalDays, dateInTimeZone, instantToWallClock, localWeekDay, validLocalDate, wallClockToInstant } from './local-calendar';

type Component = InstanceType<typeof ICAL.Component>;
type Time = InstanceType<typeof ICAL.Time>;

/** The iCalendar names of the days, Sunday first. */
export const ICAL_WEEKDAYS = ['SU', 'MO', 'TU', 'WE', 'TH', 'FR', 'SA'];
const RULE_PARTS = new Set(['freq', 'interval', 'count', 'until', 'byday', 'bymonthday', 'wkst']);

/** Turns a reason into the error to throw: main has its own, with a code for the log. */
export type RuleRefusal = (code: 'RULE_UNSUPPORTED' | 'RULE_END_INVALID' | 'TIME_INVALID', message: string) => Error;

/** The date of a calendar time as YYYY-MM-DD, on the clock it is written in. */
export function icalDateText(value: Time, refuse: RuleRefusal): string {
  const date = `${String(value.year).padStart(4, '0')}-${String(value.month).padStart(2, '0')}-${String(value.day).padStart(2, '0')}`;
  if (!validLocalDate(date)) throw refuse('TIME_INVALID', 'The calendar contains an invalid date.');
  return date;
}

/**
 * How an iCalendar event repeats, for the calendar and for the card above an
 * invitation: one reading, so that the two never say different things. Undefined
 * for an event that does not repeat. THROWS what `refuse` makes of the reason
 * for a rule the app cannot follow exactly.
 */
export function readRecurrenceRule(component: Component, event: { startMs: number; timeZone: string; allDay: boolean }, refuse: RuleRefusal): LocalCalendarRecurrence | undefined {
  const properties = component.getAllProperties('rrule');
  if (properties.length > 1 || component.hasProperty('rdate') || component.hasProperty('exrule')) throw refuse('RULE_UNSUPPORTED', 'This calendar uses unsupported recurrence rules.');
  if (!properties.length) return undefined;
  const value = properties[0]!.getFirstValue();
  if (!(value instanceof ICAL.Recur)) throw refuse('RULE_UNSUPPORTED', 'Invalid recurrence rule.');
  // ical.js keeps a rule part it does not know out of `value`, so look at what the rule really said.
  const written = Object.keys(properties[0]!.toJSON()[3] as object);
  if (written.some(part => !RULE_PARTS.has(part))) throw refuse('RULE_UNSUPPORTED', 'This calendar uses unsupported recurrence rules.');
  const frequency = ({ DAILY: 'daily', WEEKLY: 'weekly', MONTHLY: 'monthly' } as Record<string, LocalCalendarRecurrence['frequency'] | undefined>)[value.freq];
  if (!frequency) throw refuse('RULE_UNSUPPORTED', 'Only daily, weekly and monthly recurrence can be imported.');
  const rule: LocalCalendarRecurrence = { frequency, interval: value.interval };
  if (written.includes('count')) rule.count = value.count ?? 0;
  const byDay = value.parts.BYDAY as string[] | undefined;
  if (byDay) {
    if (frequency !== 'weekly') throw refuse('RULE_UNSUPPORTED', 'Only plain weekly recurrence days are supported.');
    const days = byDay.map(day => ICAL_WEEKDAYS.indexOf(day));
    if (days.some(day => day < 0)) throw refuse('RULE_UNSUPPORTED', 'Ordinal recurrence days are not supported.');
    rule.weekDays = days;
  }
  // Which day a week starts on (ical.js counts Sunday as 1) only matters when
  // whole weeks are skipped. Google and Outlook name it on every rule.
  if (frequency === 'weekly' && value.interval > 1 && value.wkst !== ICAL.Time.MONDAY) rule.weekStart = value.wkst - 1;
  const startDate = dateInTimeZone(event.startMs, event.timeZone);
  const byMonthDay = value.parts.BYMONTHDAY as number[] | undefined;
  if (byMonthDay && (frequency !== 'monthly' || byMonthDay.length !== 1 || byMonthDay[0] !== Number(startDate.slice(8)))) throw refuse('RULE_UNSUPPORTED', 'This monthly recurrence cannot be imported without changing its dates.');
  if (rule.weekDays && !rule.weekDays.includes(localWeekDay(startDate))) throw refuse('RULE_UNSUPPORTED', 'The first event date must match its weekly recurrence days.');
  if (value.until) {
    if (value.until.isDate) {
      if (!event.allDay) throw refuse('RULE_END_INVALID', 'Timed recurrence needs a UTC end time.');
      rule.until = icalDateText(value.until, refuse);
    } else {
      if (value.until.zone?.tzid !== 'UTC') throw refuse('RULE_END_INVALID', 'Recurrence end times must use UTC.');
      const untilMs = value.until.toUnixTime() * 1000;
      const untilDate = dateInTimeZone(untilMs, event.timeZone);
      const clock = instantToWallClock(event.startMs, event.timeZone).slice(11);
      let lastStart: number;
      try { lastStart = wallClockToInstant(`${untilDate}T${clock}`, event.timeZone) + event.startMs % 60_000; }
      catch { lastStart = untilMs + 1; }
      rule.until = lastStart <= untilMs ? untilDate : addLocalDays(untilDate, -1);
    }
  }
  return rule;
}
