import { describe, expect, it } from 'vitest';

import { conversationFoldersOf, LISTING_EXCLUDED_FOLDERS, listingExcludedPaths } from '../../../src/utils/conversation-membership';
import { categoryNames, isAppTag, isReservedLabelName, labelNameProblem, labelPath, renamedLabelName } from '../../../src/utils/label-name';

// What a label may be called. A label is a tag beside the mail's flags,
// folders and categories. What breaks if this file goes red: a label "Trash"
// hides the mail it is put on, a label "read" marks it read, or a label named
// like a folder loses its mail with that folder's next sync.

const FOLDERS = [{ path: 'INBOX', name: 'Inbox' }, { path: 'Projects/Atlas', name: 'Atlas' }, { path: '[Gmail]/Papierkorb' }];

describe('labelNameProblem', () => {
  it.each(['read', 'Read', 'STARRED', 'Trash', 'Inbox', 'spam', 'Junk', 'Drafts', 'Sent', 'Archive', 'important', 'Snoozed', 'was_snoozed', 'bulk', 'deleted', 'a|b'])(
    'refuses "%s": the app uses it itself', (name) => {
      expect(labelNameProblem(name, [])).toBe(`"${name}" cannot be a label name. Choose another name.`);
      expect(isReservedLabelName(name)).toBe(true);
    });

  // Breaks: a label "Deleted Items", on an account that has no such folder,
  // takes its mail out of every list, the search and the label's own view.
  it.each([...LISTING_EXCLUDED_FOLDERS, 'sent items', 'JUNK EMAIL', '[gmail]/trash', 'Deleted Messages', 'Bulk Mail', 'Bin', 'Sent Mail', 'Draft', '[Gmail]/Bin', 'INBOX/Trash'])(
    'refuses "%s": lists take its mail for deleted, junk, sent or a draft', (name) => {
      expect(labelNameProblem(name, [])).toBe(`"${name}" cannot be a label name. Choose another name.`);
    });

  // Breaks (LT-053): on a server that announces no folder roles, the label "Papierkorb" made in webmail
  // becomes the account's Trash: the real one is a plain folder, and deleted mail goes to the label.
  it.each(['Papierkorb', 'Corbeille', 'Gesendet', 'Gesendete Elemente', 'Entwürfe', 'ENTWÜRFE', 'Archiv', 'Papelera', 'Корзина', 'Pourriel', 'INBOX/Papierkorb'])(
    'refuses "%s": a server folder of that name is taken for one the app uses', (name) => {
      expect(labelNameProblem(name, [])).toBe(`"${name}" cannot be a label name. Choose another name.`);
    });

  it.each(['projects/atlas', 'Atlas', 'ATLAS', '[gmail]/papierkorb', 'Finance'])('refuses "%s": a folder or a category has it, in any case', (name) => {
    expect(labelNameProblem(name, FOLDERS, ['finance'])).toBe(`"${name}" is already a folder or category. Choose another label name.`);
  });

  // Breaks (LT-129): a label and a category tab have one name and different mail.
  it('knows a category by its tag and by the name on its tab', () => {
    const categories = categoryNames([{ slug: 'needs_response', name: 'Needs Response' }, { slug: 'old' }, { slug: 'bare', name: null }]);
    expect(categories).toEqual(['needs_response', 'Needs Response', 'old', 'bare']);
    for (const name of ['Needs Response', 'needs response', 'NEEDS_RESPONSE', 'Old']) {
      expect(labelNameProblem(name, [], categories)).toBe(`"${name}" is already a folder or category. Choose another label name.`);
    }
    expect(labelNameProblem('Needs Response 2026', [], categories)).toBeUndefined();
  });

  // Breaks: ordinary names are refused because a reserved word is IN them.
  it.each(['Receipts', 'Work', 'Post', 'Archiv 2026', 'Kunden/Archiv', 'Clients', 'Read later', 'Sent to print', 'Clients/Inbox', 'Projects', 'Finance 2026', 'Kunden & Söhne', 'Clients/Sent', 'Trash day', 'Clients/Deleted Items'])('lets "%s" be a label', (name) => {
    expect(labelNameProblem(name, FOLDERS, ['finance'])).toBeUndefined();
    // And its mail stays in the lists, also when the label is a folder on the server.
    expect(listingExcludedPaths(conversationFoldersOf([{ path: name, name }]))).not.toContain(name);
  });

  // Breaks: renaming an old label "Trash" keeps the tag that hides its mail, or
  // renaming a label "read" marks the mail unread.
  it('knows the tags the app writes itself from names that only look like it', () => {
    expect(['read', 'starred', 'snoozed', 'trash'].map(isAppTag)).toEqual([true, true, true, true]);
    expect(['Read', 'Trash', 'Sent Items', 'bin', 'Clients', ''].map(isAppTag)).toEqual([false, false, false, false, false, false]);
  });
});

describe('labelPath', () => {
  // Breaks: "/" becomes a label nobody can see, or "A / B" and "A/B" are two
  // labels on one line of the sidebar.
  it.each([['Clients', 'Clients'], [' Clients / 2026 ', 'Clients/2026'], ['Clients/', 'Clients'], ['//', ''], ['', '']])('reads "%s" as "%s"', (name, path) => {
    expect(labelPath(name)).toBe(path);
  });
});

describe('renamedLabelName', () => {
  // Breaks: the labels under a renamed one stay under a name that is gone, or
  // a label that only starts the same is renamed too.
  it('renames the label and the ones under it, and no other', () => {
    const to = (name: string) => renamedLabelName(name, 'Clients', 'Customers');
    expect(to('Clients')).toBe('Customers');
    expect(to('Clients/2026/May')).toBe('Customers/2026/May');
    expect(to('Clients / 2026')).toBe('Customers/2026');
    for (const other of ['Clients B', 'clients', 'Old/Clients', 'Customers']) expect(to(other)).toBeNull();
  });
});
