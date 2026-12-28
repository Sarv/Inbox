import ICAL from 'ical.js';

import { instantToWallClock, validateTimeZone, wallClockToInstant } from './local-calendar';
import { timeZoneNames } from './time-zone-names';
import { commonTimeZones, knownCalendarTimeZone } from './windows-time-zones';

/**
 * Calendar files whose time zones only they explain.
 *
 * Outlook and Exchange name a zone however they like ("Customized Time Zone",
 * "tzone://Microsoft/Custom") and send its rules along in a VTIMEZONE. The rest
 * of this app keeps an event's time in a named zone, so the rules are read here,
 * once, and every time in the file is rewritten to a zone the system knows.
 */

type Component = InstanceType<typeof ICAL.Component>;
type Property = InstanceType<typeof ICAL.Property>;
type Time = InstanceType<typeof ICAL.Time>;

const TIME_PROPERTIES = ['dtstart', 'dtend', 'recurrence-id', 'exdate', 'rdate'];
/** A file can say what it likes: more rules, or times outside these years, are not a real zone and would only cost time. */
const MAX_RULES = 100;
const FIRST_YEAR = 1971;
const LAST_YEAR = 2100;
const DAY = 86_400_000;
/** How long two zones must keep the same time to count as the same: two whole rounds of clock changes. */
const MATCH_DAYS = 2 * 366;
const YEARLY_PARTS = new Set(['freq', 'interval', 'count', 'until', 'byday', 'bymonthday', 'bymonth', 'wkst']);

/** All the times one event has: start, end, and which meeting of a series it was. */
const SINGLE_EVENT_TIMES = 3;

/**
 * What the zones of one file may still cost: changes of the clocks worked out
 * from their rules, and times compared with a named zone. A stranger writes the
 * file, and an invitation is read as soon as it arrives: without a limit for the
 * whole of it, one email could hold up the app for minutes. A zone beyond it
 * stays unknown.
 */
export interface ZoneWork { changes: number; comparisons: number }
const emailWork = (): ZoneWork => ({ changes: 10_000, comparisons: 40_000 });
/** For a file the user chose: a calendar of many years. */
export const calendarFileWork = (): ZoneWork => ({ changes: 40_000, comparisons: 200_000 });

interface ZoneRules {
  /** How far ahead of UTC the rules put a wall-clock time, in milliseconds. */
  offsetAt: (time: Time) => number;
  /** The zones to try first: those the file hints at, and the user's own. */
  preferred: readonly string[];
  /** The named zones found for these rules, by the days they were compared on. */
  found: Map<string, string | null>;
}

const asUtc = (time: Time): number => Date.UTC(time.year, time.month - 1, time.day, time.hour, time.minute, time.second);
const wallText = (ms: number): string => new Date(ms).toISOString().slice(0, 16);
const wallTime = (ms: number): Time => ICAL.Time.fromDateTimeString(new Date(ms).toISOString().slice(0, 19));

/** How many changes of the clocks a yearly rule can make up to the last year read here; Infinity for any other rule. */
function changesOf(rule: Property, start: Time): number {
  const parts = rule.toJSON()[3] as Record<string, unknown>;
  if (String(parts.freq).toUpperCase() !== 'YEARLY' || Object.keys(parts).some(part => !YEARLY_PARTS.has(part))) return Infinity;
  const list = (part: string): unknown[] => (parts[part] === undefined ? [] : [parts[part]].flat());
  const days = list('byday');
  // "The last Sunday" is one date a month, "Sunday" is up to five.
  const daysAMonth = days.length ? days.reduce<number>((total, day) => total + (/\d/.test(String(day)) ? 1 : 5), 0) : list('bymonthday').length;
  const months = list('bymonth').length || (daysAMonth ? 12 : 1);
  const { until } = rule.getFirstValue() as { until?: Time | null };
  return Math.max(1, (until?.year ?? LAST_YEAR) - start.year + 1) * Math.max(1, daysAMonth) * months;
}

/** The rules in a VTIMEZONE, or null when it has none that ical.js can follow for a reasonable price. */
function readRules(component: Component, preferred: readonly string[], work: ZoneWork): ZoneRules | null {
  // Every part of the zone, whatever its name: ical.js follows the rules in all of them.
  const observances = component.getAllSubcomponents();
  if (!observances.length) return null;
  let first: { at: number; before: number } | undefined;
  let rules = 0;
  let changes = 0;
  for (const observance of observances) {
    const start = observance.getFirstPropertyValue('dtstart');
    const [from, to] = ['tzoffsetfrom', 'tzoffsetto'].map(name => observance.getFirstPropertyValue(name));
    if (!(start instanceof ICAL.Time) || !(from instanceof ICAL.UtcOffset) || !(to instanceof ICAL.UtcOffset)) return null;
    const rule = observance.getFirstProperty('rrule');
    rules += 1 + observance.getAllProperties('rdate').length;
    if (rule) changes += changesOf(rule, start);
    if (rules > MAX_RULES || changes > work.changes) return null;
    const at = asUtc(start);
    if (!first || at < first.at) first = { at, before: from.toSeconds() * 1000 };
  }
  work.changes -= changes;
  const zone = new ICAL.Timezone({ component, tzid: String(component.getFirstPropertyValue('tzid')) });
  // Worked out once, for all the years at once: ical.js starts over for every later year it is asked for.
  zone.utcOffset(wallTime(Date.UTC(LAST_YEAR, 11, 31)));
  // Rules that never happen ("the sixth Sunday"): ical.js would look for them again at every question.
  if (!zone.changes.length) return null;
  const offsets = new Map<number, number>();
  return {
    preferred,
    found: new Map(),
    offsetAt: time => {
      const at = asUtc(time);
      let offset = offsets.get(at);
      // Before its first change a zone keeps what that change starts from; ical.js would say UTC.
      if (offset === undefined) offsets.set(at, offset = at < first!.at ? first!.before : zone.utcOffset(time) * 1000);
      return offset;
    },
  };
}

/** Do the rules and the zone put these wall-clock times (given as if in UTC) at the same instants? No, when there is no work left to find out. */
const agree = (rules: ZoneRules, zone: string, walls: Iterable<number>, work: ZoneWork): boolean => {
  for (const wall of walls) {
    if (--work.comparisons < 0) return false;
    if (instantToWallClock(wall - rules.offsetAt(wallTime(wall)), zone) !== wallText(wall)) return false;
  }
  return true;
};
function* daily(from: number, days: number): Generator<number> {
  for (let day = 0; day <= days; day++) yield from + day * DAY;
}

let everyZone: readonly string[] | undefined;
/** A named zone that keeps the same time for `days` days from `from`. The one the file hints at and the user's own come first, then the one that fitted another year. */
function zoneLike(rules: ZoneRules, from: number, days: number, work: ZoneWork): string | null {
  const key = `${from}/${days}`;
  let found = rules.found.get(key);
  if (found === undefined) {
    // Two days half a year apart rule out most zones; only the rest are compared day by day.
    const quick = [from, from + Math.min(days, 182) * DAY];
    everyZone ??= [...commonTimeZones(), ...timeZoneNames()];
    found = [...new Set([...rules.preferred, ...rules.found.values(), ...everyZone])]
      .find((zone): zone is string => zone !== null && agree(rules, zone, quick, work) && agree(rules, zone, daily(from, days), work)) ?? null;
    rules.found.set(key, found);
  }
  return found;
}

/** Zone names inside the TZID or beside it: "/mozilla.org/20050126_1/Europe/Berlin", X-LIC-LOCATION. */
function hintedZones(component: Component): string[] {
  const words = String(component.getFirstPropertyValue('tzid')).split('/');
  return [component.getFirstPropertyValue('x-lic-location'), words.slice(-3).join('/'), words.slice(-2).join('/')]
    .filter((name): name is string => typeof name === 'string' && name.includes('/') && knownCalendarTimeZone(name) !== null);
}

/** How many days a series runs at most, or null when it has no end. */
function seriesDays(event: Component, from: number): number | null {
  const rule = event.getFirstPropertyValue('rrule');
  if (!(rule instanceof ICAL.Recur)) return null;
  if (rule.until) return Math.max(0, Math.ceil((asUtc(rule.until) - from) / DAY) + 1);
  const step = { DAILY: 1, WEEKLY: 7, MONTHLY: 31 }[rule.freq as string];
  return rule.count && step ? rule.count * rule.interval * step : null;
}

/** Write the times of one event as instants on the clock of `ownZone`, or all in UTC where that clock shows one of them twice. */
function rewriteAsInstants(properties: readonly Property[], rules: ZoneRules, ownZone: string): void {
  const instants = properties.map(property => (property.getValues() as Time[]).map(value => asUtc(value) - rules.offsetAt(value)));
  const onOwnClock = (ms: number): number => Date.parse(`${instantToWallClock(ms, ownZone)}:00Z`) + ms % 60_000;
  const clear = instants.flat().every(ms => wallClockToInstant(wallText(onOwnClock(ms)), ownZone) === ms - ms % 60_000);
  properties.forEach((property, index) => {
    const values = instants[index]!.map(ms => wallTime(clear ? onOwnClock(ms) : ms));
    if (clear) property.setParameter('tzid', ownZone);
    else { property.removeParameter('tzid'); values.forEach(value => { value.zone = ICAL.Timezone.utcTimezone; }); }
    if (property.isMultiValue) property.setValues(values); else property.setValue(values[0]);
  });
}

/**
 * Rewrite every time in the file's events whose zone has a name we cannot place
 * but rules we can read: to a named zone with the same clock, or, for a single
 * event no named zone fits, to the same instant in the user's own zone. What
 * stays unknown (no rules, a series that no named zone fits, or more zones than
 * `work` allows) is left as it is, to be refused by whoever reads the time.
 */
export function resolveCalendarZones(root: Component, ownZone: string, work: ZoneWork = emailWork()): void {
  validateTimeZone(ownZone);
  const components = new Map(root.getAllSubcomponents('vtimezone').map(component => [String(component.getFirstPropertyValue('tzid') ?? ''), component]));
  /** The rules of a zone only the file explains; null for one we cannot follow, or know by its name. */
  const rulesOf = new Map<string, ZoneRules | null>();
  const rulesFor = (tzid: string): ZoneRules | null => {
    let rules = rulesOf.get(tzid);
    if (rules === undefined) {
      const component = components.get(tzid);
      rules = component && knownCalendarTimeZone(tzid) === null ? readRules(component, [...hintedZones(component), ownZone], work) : null;
      rulesOf.set(tzid, rules);
    }
    return rules;
  };
  for (const event of root.getAllSubcomponents('vevent')) {
    const byRules = new Map<ZoneRules, Property[]>();
    for (const property of TIME_PROPERTIES.flatMap(name => event.getAllProperties(name))) {
      const tzid = property.getParameter('tzid');
      const rules = typeof tzid === 'string' ? rulesFor(tzid) : null;
      if (!rules) continue;
      const group = byRules.get(rules);
      if (group) group.push(property); else byRules.set(rules, [property]);
    }
    for (const [rules, properties] of byRules) {
      const times = properties.flatMap(property => property.getValues());
      if (!times.every((time): time is Time => time instanceof ICAL.Time && !time.isDate && time.year >= FIRST_YEAR && time.year <= LAST_YEAR)) continue;
      const walls = times.map(asUtc);
      const from = walls.reduce((earliest, wall) => Math.min(earliest, wall));
      const wide = zoneLike(rules, Date.UTC(new Date(from).getUTCFullYear(), 0, 1, 12), MATCH_DAYS, work);
      let zone = wide && agree(rules, wide, walls, work) ? wide : null;
      const series = event.hasProperty('rrule') || event.hasProperty('rdate');
      if (!zone && series) {
        const days = seriesDays(event, from);
        if (days !== null && days <= MATCH_DAYS) zone = zoneLike(rules, from, days, work);
      }
      if (zone) properties.forEach(property => { property.setParameter('tzid', zone); });
      else if (!series && times.length <= SINGLE_EVENT_TIMES) rewriteAsInstants(properties, rules, ownZone);
    }
  }
}
