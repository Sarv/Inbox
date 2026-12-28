import type { FolderRecord } from '@sarvinbox/core';
import { describe, expect, it } from 'vitest';

import { ALL_MAIL, EMPTY_SEARCH, missingDatePart, paramsFromQuery, queryFromParams, searchPlaceOptions, THIS_FOLDER } from '../../../../src/components/advanced-search';
import { parseSearchText } from '../../../../src/utils/search-query';

/**
 * The Advanced Search form writes a search and reads one back. What breaks if
 * this file fails: a field of the form does nothing, or opening the form on a
 * typed search quietly drops part of it.
 */

const write = (over: Partial<typeof EMPTY_SEARCH>) => queryFromParams({ ...EMPTY_SEARCH, ...over });
const folder = (path: string, over: Partial<FolderRecord> = {}) => ({ id: path, path, name: path.split('/').pop()!, specialUse: null, ...over }) as FolderRecord;

describe('queryFromParams', () => {
  // Breaks: a period starts and ends a day early for everybody east of London
  // (the days went through UTC), or its last day is left out.
  it('writes the period as whole days on this computer', () => {
    const query = write({ dateWithin: '7', dateValue: '2026-12-10' });
    expect(query).toBe('after:2026-12-03 before:2026-12-10');
    const { dateFrom, dateTo } = parseSearchText(query);
    expect(new Date(dateFrom! * 1000).toString()).toContain('Dec 03 2026 00:00:00');
    expect(new Date(dateTo! * 1000).toString()).toContain('Dec 10 2026 23:59:59');
    // A period over the end of a month and a leap day.
    expect(write({ dateWithin: '3', dateValue: '2028-03-02' })).toBe('after:2028-02-28 before:2028-03-02');
  });

  // Breaks: a name or a folder with a space is cut in two, or a folder is sent
  // under a made-up name (spaces as dashes) that no mailbox has.
  it('writes every field so that the search box reads it back', () => {
    const query = write({
      from: ' John Smith ', to: 'raj@x.example', subject: 'annual report', hasWords: 'budget tag:vip', doesntHave: ' draft  old ',
      sizeOperator: 'less', sizeValue: '5', sizeUnit: 'KB', searchIn: 'in:Clients/Project X', hasAttachment: true,
    });
    expect(query).toBe('from:"John Smith" to:raj@x.example subject:"annual report" budget tag:vip -draft -old smaller:5k in:"Clients/Project X" has:attachment');
    expect(parseSearchText(query)).toEqual({
      from: 'John Smith', to: 'raj@x.example', subject: 'annual report', textQuery: 'budget', tags: ['vip'], doesntHave: 'draft old',
      sizeMax: 5120, labels: ['Clients/Project X'], hasAttachments: true,
    });
    expect(write({ sizeValue: '10', sizeUnit: 'MB' })).toBe('larger:10m');
    expect(write({ sizeValue: '10', sizeUnit: 'bytes' })).toBe('larger:10');
    // Breaks: "greater than 1.5 MB" looks for the text "larger:1.5m".
    expect(write({ sizeValue: '1.5', sizeUnit: 'MB' })).toBe('larger:1.5m');
  });

  // Breaks: All mail with an empty form closes the form and does nothing.
  it('lists all mail when all mail is the only thing asked for', () => {
    expect(write({ searchIn: ALL_MAIL })).toBe('in:all');
    expect(write({ searchIn: ALL_MAIL, from: 'raj' })).toBe('from:raj');
    expect(write({ searchIn: THIS_FOLDER })).toBe('');
  });
});

describe('missingDatePart', () => {
  // Breaks: a period without a date is dropped and the search lists mail of
  // every date without a word (mail-list-13).
  it('says which half of the period is missing', () => {
    expect(missingDatePart({ dateWithin: '7', dateValue: '' })).toContain('Choose a date');
    expect(missingDatePart({ dateWithin: '', dateValue: '2026-12-10' })).toContain('Choose a period');
    expect(missingDatePart({ dateWithin: '7', dateValue: '2026-12-10' })).toBeNull();
    expect(missingDatePart({ dateWithin: '', dateValue: '' })).toBeNull();
  });
});

describe('paramsFromQuery', () => {
  // Breaks: opening the form on a search and pressing Search again changes it.
  it.each([
    'from:"John Smith" to:raj subject:"annual report" budget -draft larger:10m after:2026-12-03 before:2026-12-10 in:"Clients/Project X" has:attachment',
    'invoice tag:vip is:unread in:sent',
    'after:2026-12-01',
    'before:2026-12-01 after:2026-11-28 older_than:2w',
    'after:2026-12-01 before:2026-12-06',
    'after:nonsense before:2026-12-01',
    'larger:10m larger:20m from:raj from:asha',
    'larger:10m smaller:20m',
    'larger:1.5m budget',
    'smaller:0.5k',
    'from: budget',
    'label:Work in:sent',
    'in:all invoice',
    'smaller:900 cc:raj Re: 10:30',
    '',
  ])('keeps all of: %s', (query) => {
    const params = paramsFromQuery(query);
    const again = parseSearchText(`${queryFromParams(params)} ${params.searchIn === ALL_MAIL ? 'in:all' : ''}`);
    const now = parseSearchText(query);
    expect({ ...again, labels: again.labels?.sort() }).toEqual({ ...now, labels: now.labels?.sort() });
  });

  // Breaks: the date fields stay empty for a search the form itself wrote.
  it('shows a period it can show in the date fields, and any other as words', () => {
    expect(paramsFromQuery('after:2026-12-03 before:2026-12-10')).toMatchObject({ dateWithin: '7', dateValue: '2026-12-10', hasWords: '' });
    expect(paramsFromQuery('after:2026/12/3 before:2026/12/10')).toMatchObject({ dateWithin: '7', dateValue: '2026-12-10' });
    expect(paramsFromQuery('after:2026-12-01 before:2026-12-06')).toMatchObject({ dateWithin: '', dateValue: '', hasWords: 'after:2026-12-01 before:2026-12-06' });
  });

  // Breaks: the form opens on another folder than the one being searched.
  it('names the folder the search names, and otherwise leaves the range in use', () => {
    expect(paramsFromQuery('in:Sent').searchIn).toBe('in:Sent');
    expect(paramsFromQuery('in:all').searchIn).toBe(ALL_MAIL);
    expect(paramsFromQuery('invoice')).toEqual({ ...EMPTY_SEARCH, hasWords: 'invoice' });
    expect(paramsFromQuery('')).toEqual(EMPTY_SEARCH);
  });
});

describe('searchPlaceOptions', () => {
  const folders = [
    folder('INBOX', { specialUse: '\\Inbox' }), folder('[Gmail]/Sent Mail', { specialUse: '\\Sent' }),
    folder('Clients/Invoices'), folder('Archive/Invoices'), folder('Sarv Inbox/Finance'),
  ];

  // Breaks: Sent is offered twice on Gmail, two folders with one name are the
  // same choice, or the copies of AI categories fill the menu.
  it('offers each folder once, by its full path', () => {
    const options = searchPlaceOptions(folders, THIS_FOLDER);
    expect(options.map(({ value }) => value)).toEqual([
      'in:inbox', 'in:sent', 'in:drafts', 'in:trash', 'in:spam', 'in:starred', 'in:unread', 'in:read', 'in:Clients/Invoices', 'in:Archive/Invoices',
    ]);
  });

  // Breaks: the menu reads "Sent, Sent" or "Invoices, Invoices", and the user
  // cannot tell which folder is searched.
  it('gives no two folders the same name', () => {
    const names = searchPlaceOptions([...folders, folder('Sent Items')], THIS_FOLDER).map(({ label }) => label);
    expect(names.slice(-3)).toEqual(['Clients/Invoices', 'Archive/Invoices', 'Sent Items']);
    expect(new Set(names).size).toBe(names.length);
  });

  // Breaks: the menu shows its first entry although the search names another place.
  it('adds the place that was typed when it offers no such thing', () => {
    expect(searchPlaceOptions(folders, 'in:tax-2026').at(-1)).toEqual({ value: 'in:tax-2026', label: 'tax-2026' });
    expect(searchPlaceOptions(folders, 'in:sent')).toHaveLength(10);
  });
});
