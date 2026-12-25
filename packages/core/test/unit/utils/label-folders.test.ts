import { describe, expect, it, vi } from 'vitest';

import { isFiledUnderLabel, isLabelTag, isUnderLabel, labelFolderFinder, tagsOfLabel } from '../../../src/utils/label-folders';

// What breaks if this file fails: mail in the folder of a label is not under the
// label (or anywhere), a label comes off mail it cannot come off, or a sync takes
// labels off by itself. Which folders are a label's: the desktop's label-folders test.

const members = { name: 'Members', serverFolders: [{ id: 'f1', path: 'INBOX.Members' }] };
const own = { name: 'Akten', serverFolders: [{ id: 'f2', path: 'Akten' }] };

describe('the mail under a label', () => {
  // Breaks (WEBMAIL-LABEL-EMPTY-ON-INBOX-ROOT): the chip or the menu does not show the label of mail in its folder.
  it('has the label\'s name or the path of its folder', () => {
    expect(tagsOfLabel(members)).toEqual(['Members', 'INBOX.Members']);
    expect(tagsOfLabel(own)).toEqual(['Akten']);
    // A name with the character that parts the tags.
    expect(tagsOfLabel({ name: 'a|b' })).toEqual(['a_b']);
    expect(['|INBOX|Members|', '|INBOX.Members|', '|INBOX|Members 2|', '|INBOX.Members.2026|', '', null, undefined].map((tags) => isUnderLabel(tags, members)))
      .toEqual([true, true, false, false, false, false, false]);
  });

  // Breaks (LABEL-HIDES-MAIL): the label comes off mail that lies in its folder, and the mail is in no
  // list; or it cannot be taken off mail that only has the label.
  it('is filed there when it lies in the folder on the server', () => {
    expect(isFiledUnderLabel({ folderId: 'f2', tags: '|Akten|' }, own)).toBe(true);
    expect(isFiledUnderLabel({ folderId: 'inbox', tags: '|INBOX|Akten|' }, own)).toBe(false);
    // Filed elsewhere, and in the folder as well: only a tag that is not the label's own name says so.
    expect(isFiledUnderLabel({ folderId: 'inbox', tags: '|INBOX|INBOX.Members|' }, members)).toBe(true);
    expect(isFiledUnderLabel({ folderId: 'inbox', tags: '|INBOX|Members|' }, members)).toBe(false);
    expect(isFiledUnderLabel({}, members)).toBe(false);
    expect(isFiledUnderLabel({ folderId: 'inbox', tags: '|INBOX|Later|' }, { name: 'Later' })).toBe(false);
  });

  // Breaks: a label whose two names are both there on the server is listed twice, or finds only one folder.
  it('names each folder once', () => {
    const folders = ['INBOX', 'INBOX.a.b', 'INBOX.a/b'].map((path) => ({ path }));
    expect(labelFolderFinder(folders)('a/b')).toEqual([{ path: 'INBOX.a/b' }, { path: 'INBOX.a.b' }]);
    expect(labelFolderFinder(folders)('c')).toEqual([]);
  });
});

describe('whether a folder\'s tag is a label\'s', () => {
  const store = (...names: string[]) => ({ getLabels: vi.fn(async () => names.map((name) => ({ name }))) as never });
  // Breaks (WEBMAIL-LABEL-WIPED-BY-SYNC): a sync takes the label for the folder's and removes it.
  it('is so for a label of that very name only', async () => {
    expect(await isLabelTag(store('Akten', 'a|b'), 'Akten')).toBe(true);
    expect(await isLabelTag(store('a|b'), 'a_b')).toBe(true);
    expect(await isLabelTag(store('Akten'), 'INBOX.Akten')).toBe(false);
    expect(await isLabelTag(store(), 'Akten')).toBe(false);
    // A store without labels has none.
    expect(await isLabelTag({}, 'Akten')).toBe(false);
  });

  // Breaks: labels that cannot be read count as none, and the sync takes them all off.
  it('is taken for so when the labels cannot be read', async () => {
    expect(await isLabelTag({ getLabels: async () => { throw new Error('database is locked'); } }, 'Akten')).toBe(true);
  });
});
