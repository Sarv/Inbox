import { describe, expect, it } from 'vitest';

import { groupFolders } from '../../../../../src/components/settings/folder-groups';

/**
 * Settings → Folders, in groups. What breaks if this file goes red: thirty
 * folders in one flat list again, or a folder the user made is called an "AI
 * category folder" because of its name.
 */
const f = (path: string, specialUse: string | null = null) => ({ id: path, path, name: path.split(/[./]/).pop()!, specialUse });
const labels = (folders: ReturnType<typeof f>[], host = 'imap.example.org', categories: { slug: string; name: string; system: boolean }[] = []) =>
  Object.fromEntries(groupFolders(folders, host, categories).map((group) => [group.title, group.folders.map((row) => row.label)]));

const CATEGORIES = [{ slug: 'promotions', name: 'Promotions', system: true }, { slug: 'spam', name: 'Spam', system: true }];

describe('groupFolders', () => {
  // Breaks: the Inbox is somewhere between "Holidays" and "Kids".
  it('puts the mailbox’s own folders first, in the order people know, then the user’s by name', () => {
    expect(labels([f('Kids'), f('Trash', '\\Trash'), f('Sent', '\\Sent'), f('Holidays'), f('INBOX', '\\Inbox'), f('Drafts', '\\Drafts')])).toEqual({
      'Mail folders': ['Inbox', 'Drafts', 'Sent', 'Trash'],
      'Your folders': ['Holidays', 'Kids'],
    });
  });

  // Breaks: a heading with nothing under it.
  it('leaves empty groups out', () => {
    expect(labels([])).toEqual({});
    expect(Object.keys(labels([f('INBOX', '\\Inbox')]))).toEqual(['Mail folders']);
  });

  // Breaks: the folders this app makes for its categories stand among the user's own.
  it('knows the category folders the app makes on any server', () => {
    expect(labels([f('Sarv Inbox/Promotions'), f('Work')])).toEqual({ 'Your folders': ['Work'], 'AI category folders': ['Sarv Inbox/Promotions'] });
  });

  // Breaks: the user's own folder "Promotions" on another provider is said to be the AI's.
  it('takes a bare category name for a category on Sarv’s server only', () => {
    const folders = [f('Promotions')];
    expect(Object.keys(labels(folders, 'imap.sarv.com', CATEGORIES))).toEqual(['AI category folders']);
    expect(Object.keys(labels(folders, 'imap.example.org', CATEGORIES))).toEqual(['Your folders']);
    expect(Object.keys(labels(folders, 'imap.sarv.com', []))).toEqual(['Your folders']);
  });

  // Breaks: the Spam folder leaves the mail folders because a category is called Spam too.
  it('keeps the Spam folder a mail folder', () => {
    expect(labels([f('Spam', '\\Junk')], 'imap.sarv.com', CATEGORIES)).toEqual({ 'Mail folders': ['Spam'] });
  });

  // Breaks: two rows read "Sent" and the user cannot tell which one they change.
  it('tells two folders with one name apart by their path', () => {
    const shown = labels([f('Sent', '\\Sent'), f('Sent Items', '\\Sent'), f('A/2025'), f('B/2025')]);
    expect(shown['Your folders']).toEqual(['A/2025', 'B/2025']);
    expect(new Set(shown['Mail folders']).size).toBe(2);
    expect(shown['Mail folders']!.join()).toContain('(Sent Items)');
  });
});
