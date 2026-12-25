import { endOfDay, isValid, max, min, parse, startOfDay, sub } from 'date-fns';

/**
 * What a typed search means, read here and never sent to an AI provider: the
 * words, and the filters written as `from:raj` or `after:2026-12-01`. Which
 * folder or label a name after `in:` / `label:` is, and who `me` is, is for
 * main to say (`electron/services/search-place.ts`).
 */
export interface SearchQuery {
  from?: string;
  to?: string;
  subject?: string;
  hasAttachments?: boolean;
  isUnread?: boolean;
  isFlagged?: boolean;
  dateFrom?: number;  // Unix seconds, included
  dateTo?: number;    // Unix seconds, included
  textQuery?: string; // Free text search
  labels?: string[];  // Names after in: and label:, resolved in main
  /**
   * `tag:` operator — arbitrary tag names that must ALL be present.
   *
   * Distinct from `labels`, which may name a FOLDER. This is how a tag an
   * extension applied (`vip`, `receipt`, `subscription`) becomes findable even
   * when a folder has the same name.
   */
  tags?: string[];
  folderId?: string;  // The folder that is open
  range?: 'folder' | 'all'; // What the user chose beside the search box
  aiCategory?: string; // Restrict search to AI category (reminders, needs_response, waiting_reply, meeting, invoice)
  listed?: boolean; // The page of a category tab, not a search: without snoozed mail
  noCategory?: boolean; // Only mail with NO AI category (unlabelled)
  doesntHave?: string; // Exclude emails containing these words
  sizeMin?: number;    // Minimum size in bytes
  sizeMax?: number;    // Maximum size in bytes
  cc?: string;         // CC address filter
}

/** One piece of a typed search: a word, or `key:value` with the value's quotes taken off. */
export interface SearchToken {
  raw: string;
  /** The word before the colon, in lower case; null for a plain word. */
  key: string | null;
  value: string;
}

const TOKEN = /[^\s":]+:"[^"]*"(?!\S)|\S+/g;

/** Split a typed search on spaces, keeping `subject:"annual report"` whole. */
export function searchTokens(query: string): SearchToken[] {
  return (query.match(TOKEN) ?? []).map((raw) => {
    const colon = raw.indexOf(':');
    if (colon < 1) return { raw, key: null, value: raw };
    const value = raw.slice(colon + 1);
    const quoted = value.length > 1 && value.startsWith('"') && value.endsWith('"');
    return { raw, key: raw.slice(0, colon).toLowerCase(), value: quoted ? value.slice(1, -1).trim() : value };
  });
}

/** `key:value` as it has to be typed: a value with a space needs quotes. */
export const searchTerm = (key: string, value: string): string =>
  /\s/.test(value) ? `${key}:"${value.replace(/"/g, '')}"` : `${key}:${value}`;

/** The start of a typed day, on this computer's clock: 2026-12-01 or 2026/12/1. Null when it is no date. */
export function searchDay(value: string): Date | null {
  if (!/^\d{4}[-/]\d{1,2}[-/]\d{1,2}$/.test(value)) return null;
  const day = parse(value.replace(/\//g, '-'), 'yyyy-M-d', new Date());
  return isValid(day) ? day : null;
}

const AGE_UNITS = { d: 'days', w: 'weeks', m: 'months', y: 'years' } as const;

/** The day an age such as 7d, 2w, 6m or 1y points back to, or null when it is no age. */
function dayAgo(value: string, now: Date): Date | null {
  const age = /^(\d+)([dwmy])$/i.exec(value);
  if (!age) return null;
  const day = sub(now, { [AGE_UNITS[age[2].toLowerCase() as keyof typeof AGE_UNITS]]: Number(age[1]) });
  return isValid(day) ? day : null;
}

const seconds = (date: Date): number => Math.floor(date.getTime() / 1000);
const fromSeconds = (value: number): Date => new Date(value * 1000);

/** Whole days, both ends included; a second bound can only narrow the first. */
const since = (query: SearchQuery, day: Date | null): SearchQuery | null => day
  && { dateFrom: seconds(max([startOfDay(day), ...(query.dateFrom === undefined ? [] : [fromSeconds(query.dateFrom)])])) };
const until = (query: SearchQuery, day: Date | null): SearchQuery | null => day
  && { dateTo: seconds(min([endOfDay(day), ...(query.dateTo === undefined ? [] : [fromSeconds(query.dateTo)])])) };

const UNIT_BYTES = { '': 1, k: 1024, m: 1024 * 1024 } as const;

/** A typed size, whole or not: 10m, 1.5mb, 500k or 2048 (bytes). Null when it is no size. */
export function typedSize(value: string): { amount: string; unit: keyof typeof UNIT_BYTES; bytes: number } | null {
  const [, amount, letter] = /^(\d+(?:\.\d*)?|\.\d+)([km]?)b?$/i.exec(value) ?? [];
  if (amount === undefined) return null;
  const unit = letter.toLowerCase() as keyof typeof UNIT_BYTES;
  return { amount, unit, bytes: Math.round(Number(amount) * UNIT_BYTES[unit]) };
}

/** Words that name a state of the mail, after `is:` and, as people also type it, after `in:` and `label:`. */
const STATES = new Map<string, SearchQuery>([
  ['unread', { isUnread: true }],
  ['read', { isUnread: false }],
  ['starred', { isFlagged: true }],
  ['flagged', { isFlagged: true }],
]);
const IS_WORDS = new Map<string, SearchQuery>([
  ...STATES,
  ['important', { tags: ['important'] }],
  ['unlabelled', { noCategory: true }],
  ['unlabeled', { noCategory: true }],
  ['uncategorized', { noCategory: true }],
]);
const HAS_WORDS = new Map<string, SearchQuery>([
  ['attachment', { hasAttachments: true }],
  ['attachments', { hasAttachments: true }],
  ['no-label', { noCategory: true }],
]);

const place = (query: SearchQuery, value: string): SearchQuery => STATES.get(value.toLowerCase()) ?? { labels: [...(query.labels ?? []), value] };
const size = (field: 'sizeMin' | 'sizeMax', value: string): SearchQuery | null => {
  const typed = typedSize(value);
  return typed && { [field]: typed.bytes };
};

/** What a `key:` adds to the query, or nothing when its value means nothing to it: then it is text. */
type Operator = (query: SearchQuery, value: string, now: Date) => SearchQuery | null | undefined;

const OPERATORS = new Map<string, Operator>(Object.entries<Operator>({
  from: (_query, value) => ({ from: value }),
  to: (_query, value) => ({ to: value }),
  cc: (_query, value) => ({ cc: value }),
  subject: (_query, value) => ({ subject: value }),
  // The value keeps its case: a tag is matched as it is stored.
  tag: (query, value) => ({ tags: [...(query.tags ?? []), value] }),
  in: place,
  label: place,
  is: (query, value) => {
    const state = IS_WORDS.get(value.toLowerCase());
    return state?.tags ? { tags: [...(query.tags ?? []), ...state.tags] } : state;
  },
  has: (_query, value) => HAS_WORDS.get(value.toLowerCase()),
  larger: (_query, value) => size('sizeMin', value),
  smaller: (_query, value) => size('sizeMax', value),
  after: (query, value) => since(query, searchDay(value)),
  before: (query, value) => until(query, searchDay(value)),
  newer_than: (query, value, now) => since(query, dayAgo(value, now)),
  older_than: (query, value, now) => until(query, dayAgo(value, now)),
}));

/**
 * Read a typed search. Anything that is no filter is text to look for, with its
 * colon: "Re: invoice", "10:30" and a link are words, not questions for an AI.
 */
export function parseSearchText(text: string, now: Date = new Date()): SearchQuery {
  let query: SearchQuery = {};
  const words: string[] = [];
  const without: string[] = [];
  for (const { raw, key, value } of searchTokens(text)) {
    const operator = key === null ? undefined : OPERATORS.get(key);
    // A filter still being typed (`from:`) looks for nothing yet.
    if (operator && !value) continue;
    const filter = operator?.(query, value, now);
    if (filter) query = { ...query, ...filter };
    else if (raw.length > 1 && raw.startsWith('-')) without.push(raw.slice(1));
    else words.push(raw);
  }
  if (without.length > 0) query.doesntHave = without.join(' ');
  if (words.length > 0) query.textQuery = words.join(' ');
  return Object.keys(query).length > 0 ? query : { textQuery: text.trim() };
}

/** The typed search without the `in:` and `label:` words that named these places. */
export function withoutPlaces(text: string, names: readonly string[]): string {
  return searchTokens(text)
    .filter(({ key, value }) => !((key === 'in' || key === 'label') && names.includes(value)))
    .map(({ raw }) => raw)
    .join(' ');
}
