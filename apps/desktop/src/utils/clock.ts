/**
 * How this computer writes a time of day, 1:30 PM or 13:30, for every text of
 * the app: lists, reader, calendar, reminders and the send-later menus.
 *
 * Neither process can tell by itself. The window's Intl follows the language
 * of the interface (English (India) becomes en-GB, which writes 13:30 on a
 * computer that shows 1:30 PM), and main's Intl is always en-US. Main reads the
 * computer's own setting once at the start (services/system-clock.ts) and hands
 * it to the window as a start argument. The words around the time stay English,
 * as the rest of the app is.
 */
export interface SystemClock {
  hourCycle: 'h12' | 'h23';
  /** The kind of English dates are written in, which decides their order: "25 Dec" or "Dec 25". */
  language?: string;
}

let current: SystemClock = { hourCycle: 'h12' };
const formatters = new Map<string, Intl.DateTimeFormat>();

const ARGUMENT = '--sarv-clock=';

/** The clock as an argument the window is started with. */
export const clockArgument = ({ hourCycle, language = '' }: SystemClock): string => `${ARGUMENT}${hourCycle},${language}`;

/** The clock main started this window with, or null. */
export function clockFromArguments(args: readonly string[]): SystemClock | null {
  const [hourCycle, language] = args.find((arg) => arg.startsWith(ARGUMENT))?.slice(ARGUMENT.length).split(',') ?? [];
  if (hourCycle !== 'h12' && hourCycle !== 'h23') return null;
  return { hourCycle, ...(language && /^en(-[A-Za-z0-9]+)*$/.test(language) ? { language } : {}) };
}

/** Set once at the start of each process. Nothing known leaves the clock of twelve hours. */
export function setSystemClock(clock: SystemClock | null | undefined): void {
  if (!clock) return;
  current = clock;
  formatters.clear();
}

/** The time of day in a date-fns pattern: `format(date, `MMM d, ${clockPattern()}`)`. */
export const clockPattern = (): string => (current.hourCycle === 'h12' ? 'h:mm a' : 'HH:mm');

const CLOCK = { hour: 'numeric', minute: '2-digit' } as const;

function formatterFor(options: Intl.DateTimeFormatOptions): Intl.DateTimeFormat {
  const key = JSON.stringify(options);
  let value = formatters.get(key);
  if (!value) {
    const dated = options.weekday ?? options.day ?? options.month ?? options.year;
    value = new Intl.DateTimeFormat(dated ? current.language : 'en-US', options.hour ? { ...options, hourCycle: current.hourCycle, hour: current.hourCycle === 'h12' ? 'numeric' : '2-digit' } : options);
    if (formatters.size >= 200) formatters.clear();
    formatters.set(key, value);
  }
  return value;
}

/** AM and PM are written one way, whichever English the date around them is in, and after a plain space, as `format` does. */
const joined = (parts: Array<{ type: string; value: string }>): string =>
  parts.map(({ type, value }) => (type === 'dayPeriod' ? value.toUpperCase() : value)).join('').replace(/\u202f/g, ' ');

/** A date, a time or both. The clock is the computer's whatever `options` say. */
export const formatDateTime = (ms: number, options: Intl.DateTimeFormatOptions): string =>
  joined(formatterFor(options).formatToParts(ms));

/** A time of day, 1:30 PM or 13:30. */
export const clockTime = (ms: number, timeZone?: string): string => formatDateTime(ms, { ...CLOCK, timeZone });

/** A day and its time: "25 Dec 2026, 1:30 PM". */
export const dateAndTime = (ms: number): string =>
  formatDateTime(ms, { day: 'numeric', month: 'short', year: 'numeric', ...CLOCK });

/** A span of two dates or times, with what they share written once; by default two times of day, "1:30 – 2:30 PM". */
export function dateRange(startMs: number, endMs: number, options: Intl.DateTimeFormatOptions = CLOCK): string {
  // In every runtime we ship, but not in this project's older Intl type library.
  const formatter = formatterFor(options) as Intl.DateTimeFormat & { formatRangeToParts(start: number, end: number): Array<{ type: string; value: string }> };
  return joined(formatter.formatRangeToParts(startMs, endMs));
}
