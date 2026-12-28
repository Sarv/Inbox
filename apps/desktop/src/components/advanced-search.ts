// What the Advanced Search form holds and the search it writes. Pure, so that a
// search typed in the box and one built in the form are proven to be the same.
import type { FolderRecord } from '@sarvinbox/core';
import { differenceInCalendarDays, format, subDays } from 'date-fns';

import { findFolderByType, folderPathNames, isAiLabelFolder, type StandardFolderType } from '../config/folder-mapping';
import { searchDay, searchTerm, searchTokens, typedSize } from '../utils/search-query';

export interface AdvancedSearchParams {
  from: string;
  to: string;
  subject: string;
  hasWords: string;
  doesntHave: string;
  sizeOperator: 'greater' | 'less';
  sizeValue: string;
  sizeUnit: 'MB' | 'KB' | 'bytes';
  /** Days back from `dateValue`, one of DATE_PERIODS. */
  dateWithin: string;
  /** The last day of the period, YYYY-MM-DD. */
  dateValue: string;
  /** Empty for the range chosen beside the box, THIS_FOLDER, ALL_MAIL, or `in:` with the name to search in. */
  searchIn: string;
  hasAttachment: boolean;
}

export const THIS_FOLDER = 'range:folder';
export const ALL_MAIL = 'range:all';

export const EMPTY_SEARCH: AdvancedSearchParams = {
  from: '', to: '', subject: '', hasWords: '', doesntHave: '',
  sizeOperator: 'greater', sizeValue: '', sizeUnit: 'MB',
  dateWithin: '', dateValue: '', searchIn: '', hasAttachment: false,
};

export const DATE_PERIODS = [
  { value: '1', label: '1 day' }, { value: '3', label: '3 days' }, { value: '7', label: '1 week' }, { value: '14', label: '2 weeks' },
  { value: '30', label: '1 month' }, { value: '60', label: '2 months' }, { value: '180', label: '6 months' }, { value: '365', label: '1 year' },
] as const;

/** What the two date fields still need before they say a period, or null. */
export function missingDatePart({ dateWithin, dateValue }: Pick<AdvancedSearchParams, 'dateWithin' | 'dateValue'>): string | null {
  if (dateWithin && !searchDay(dateValue)) return 'Choose a date too: the period ends on that day.';
  if (dateValue && !dateWithin) return 'Choose a period too: how far before that date to search.';
  return null;
}

/** Why the size field is no size, or null. Searching without it would list mail of every size. */
export function sizeProblem({ sizeValue }: Pick<AdvancedSearchParams, 'sizeValue'>): string | null {
  const amount = sizeValue.trim();
  // The unit has a field of its own, so "10m" is no number either.
  return amount && typedSize(amount)?.amount !== amount ? 'Write the size as a number, such as 10 or 1.5.' : null;
}

const SIZE_UNITS = { MB: 'm', KB: 'k', bytes: '' } as const;

/** The search as it would be typed in the box. The range of the view (this folder, all mail) is no part of it. */
export function queryFromParams(params: AdvancedSearchParams): string {
  const parts: string[] = [];
  const add = (key: string, value: string) => { if (value.trim()) parts.push(searchTerm(key, value.trim())); };
  add('from', params.from);
  add('to', params.to);
  add('subject', params.subject);
  if (params.hasWords.trim()) parts.push(params.hasWords.trim());
  for (const word of params.doesntHave.split(/\s+/).filter(Boolean)) parts.push(`-${word}`);
  if (params.sizeValue.trim()) {
    parts.push(`${params.sizeOperator === 'greater' ? 'larger' : 'smaller'}:${params.sizeValue.trim()}${SIZE_UNITS[params.sizeUnit]}`);
  }
  const lastDay = searchDay(params.dateValue);
  if (params.dateWithin && lastDay) {
    parts.push(`after:${format(subDays(lastDay, Number(params.dateWithin)), 'yyyy-MM-dd')}`, `before:${params.dateValue}`);
  }
  if (params.searchIn.startsWith('in:')) parts.push(searchTerm('in', params.searchIn.slice(3)));
  if (params.hasAttachment) parts.push('has:attachment');
  // Nothing but "all mail" lists all mail.
  if (parts.length === 0 && params.searchIn === ALL_MAIL) return 'in:all';
  return parts.join(' ');
}

/**
 * The form filled in from a typed search. What the form has no field for
 * (`tag:`, `is:unread`, a second folder) stays, as typed, among the words.
 */
export function paramsFromQuery(query: string): AdvancedSearchParams {
  const params: AdvancedSearchParams = { ...EMPTY_SEARCH };
  const words: string[] = [];
  const without: string[] = [];
  const dates: { after?: string; before?: string } = {};
  for (const { raw, key, value } of searchTokens(query)) {
    const sizeOperator = key === 'larger' ? 'greater' : 'less';
    const size = key === 'larger' || key === 'smaller' ? typedSize(value) : null;
    // Of two values for one field the last counts, as it does in the box.
    if ((key === 'from' || key === 'to' || key === 'subject') && value) params[key] = value;
    else if (raw.toLowerCase() === 'has:attachment') params.hasAttachment = true;
    else if ((key === 'in' || key === 'label') && value && !params.searchIn) {
      params.searchIn = value.toLowerCase() === 'all' ? ALL_MAIL : `in:${value}`;
    } else if (size && (!params.sizeValue || params.sizeOperator === sizeOperator)) {
      params.sizeOperator = sizeOperator;
      params.sizeValue = size.amount;
      params.sizeUnit = ({ m: 'MB', k: 'KB', '': 'bytes' } as const)[size.unit];
    } else if ((key === 'after' || key === 'before') && !dates[key]) dates[key] = value;
    else if (raw.length > 1 && raw.startsWith('-')) without.push(raw.slice(1));
    else words.push(raw);
  }

  const first = searchDay(dates.after ?? '');
  const last = searchDay(dates.before ?? '');
  const days = first && last ? String(differenceInCalendarDays(last, first)) : '';
  if (last && DATE_PERIODS.some((period) => period.value === days)) {
    params.dateWithin = days;
    params.dateValue = format(last, 'yyyy-MM-dd');
  } else {
    // A period the form cannot show is still part of the search.
    for (const key of ['after', 'before'] as const) if (dates[key]) words.push(`${key}:${dates[key]}`);
  }
  params.hasWords = words.join(' ');
  params.doesntHave = without.join(' ');
  return params;
}

export interface SearchPlaceOption {
  value: string;
  label: string;
}

const ROLES: ReadonlyArray<{ role: StandardFolderType; name: string; label: string }> = [
  { role: 'inbox', name: 'inbox', label: 'Inbox' }, { role: 'sent', name: 'sent', label: 'Sent' }, { role: 'drafts', name: 'drafts', label: 'Drafts' },
  { role: 'trash', name: 'trash', label: 'Trash' }, { role: 'spam', name: 'spam', label: 'Spam' },
];

/**
 * The folders the form offers besides this folder and all mail. The five every
 * mailbox has go by their role, which main finds under any server's name; the
 * rest by their full path, so that two folders with one name stay apart.
 * `chosen` is added when it is none of these: it was typed in the box.
 */
export function searchPlaceOptions(folders: FolderRecord[], chosen: string): SearchPlaceOption[] {
  const names = folderPathNames(folders);
  const roles = new Set(ROLES.map(({ role }) => findFolderByType(folders, role)?.path));
  const options: SearchPlaceOption[] = [
    ...ROLES.map(({ name, label }) => ({ value: `in:${name}`, label })),
    { value: 'in:starred', label: 'Starred' },
    { value: 'in:unread', label: 'Unread' },
    { value: 'in:read', label: 'Read' },
    ...folders
      .filter((folder) => !roles.has(folder.path) && !isAiLabelFolder(folder.path))
      .map((folder) => ({ value: `in:${folder.path}`, label: names.get(folder.id) ?? folder.path })),
  ];
  const known = !chosen.startsWith('in:') || options.some(({ value }) => value === chosen);
  return known ? options : [...options, { value: chosen, label: chosen.slice(3) }];
}
